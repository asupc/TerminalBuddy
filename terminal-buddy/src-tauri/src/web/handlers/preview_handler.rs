//! 远程文件 / HTML / 本地开发服务器端口内置预览服务。
//!
//! 安全模型：
//! - 创建挂载（`POST /api/preview/mounts`、`POST /api/preview/ports`）严格校验主站 JWT。
//! - 挂载成功后签发 256-bit 随机 `mount_id`（默认 2 小时 TTL，只读或仅限 `127.0.0.1:{port}`）。
//! - 预览资源加载（`/api/preview/fs/{mount_id}/...` 与 `/api/preview/port/{mount_id}/...`）
//!   使用 `mount_id` 能力凭证访问，不携带主站 JWT，配合前端 `iframe sandbox` 彻底隔离主站会话凭据。

use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message as AxumWsMessage, WebSocket, WebSocketUpgrade},
        Path, Request, State,
    },
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Component, PathBuf},
    sync::{OnceLock, RwLock},
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::web::{auth::ClaimsFromRequest, error::ApiError, server::AppState};

const MOUNT_TTL: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_MOUNTS: usize = 256;
const MAX_PROXY_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_HTML_REWRITE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
enum PreviewMount {
    Fs {
        root_dir: PathBuf,
        created_at: Instant,
        expires_at: Instant,
    },
    Port {
        port: u16,
        created_at: Instant,
        expires_at: Instant,
    },
}

impl PreviewMount {
    fn expires_at(&self) -> Instant {
        match self {
            PreviewMount::Fs { expires_at, .. } | PreviewMount::Port { expires_at, .. } => *expires_at,
        }
    }

    fn created_at(&self) -> Instant {
        match self {
            PreviewMount::Fs { created_at, .. } | PreviewMount::Port { created_at, .. } => *created_at,
        }
    }
}

fn mount_registry() -> &'static RwLock<HashMap<String, PreviewMount>> {
    static REGISTRY: OnceLock<RwLock<HashMap<String, PreviewMount>>> = OnceLock::new();
    REGISTRY.get_or_init(|| RwLock::new(HashMap::new()))
}

fn proxy_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("构建本地预览代理 HTTP 客户端失败")
    })
}

fn generate_mount_id() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn insert_mount(mount: PreviewMount) -> Result<String, ApiError> {
    let mut map = mount_registry()
        .write()
        .map_err(|_| ApiError::Internal("预览挂载注册表不可用".to_string()))?;
    let now = Instant::now();
    map.retain(|_, value| value.expires_at() > now);
    if map.len() >= MAX_MOUNTS {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, value)| value.created_at())
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        }
    }
    let id = generate_mount_id();
    map.insert(id.clone(), mount);
    Ok(id)
}

fn lookup_mount(mount_id: &str) -> Result<PreviewMount, ApiError> {
    if mount_id.is_empty() || !mount_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::NotFound("预览挂载不存在或已过期".to_string()));
    }
    let map = mount_registry()
        .read()
        .map_err(|_| ApiError::Internal("预览挂载注册表不可用".to_string()))?;
    let mount = map
        .get(mount_id)
        .cloned()
        .ok_or_else(|| ApiError::NotFound("预览挂载不存在或已过期".to_string()))?;
    if mount.expires_at() <= Instant::now() {
        return Err(ApiError::NotFound("预览挂载已过期，请刷新重试".to_string()));
    }
    Ok(mount)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFsMountRequest {
    pub path: String,
    pub root_dir: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFsMountResponse {
    pub mount_id: String,
    pub preview_url: String,
    pub entry_path: String,
    pub root_dir: String,
    pub file_name: String,
    pub mime_type: String,
    pub expires_in_sec: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePortMountRequest {
    pub port: u16,
    pub path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePortMountResponse {
    pub mount_id: String,
    pub preview_url: String,
    pub port: u16,
    pub expires_in_sec: u64,
}

fn encode_uri_path(rel: &str) -> String {
    rel.split('/')
        .filter(|seg| !seg.is_empty())
        .map(|seg| {
            let mut out = String::with_capacity(seg.len());
            for byte in seg.as_bytes() {
                if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~') {
                    out.push(*byte as char);
                } else {
                    out.push_str(&format!("%{:02X}", byte));
                }
            }
            out
        })
        .collect::<Vec<_>>()
        .join("/")
}

pub fn mime_for_path(path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "ogg" => "video/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "xml" => "application/xml; charset=utf-8",
        "wasm" => "application/wasm",
        "txt" | "md" | "markdown" | "log" | "csv" | "yaml" | "yml" | "toml" => {
            "text/plain; charset=utf-8"
        }
        _ => "application/octet-stream",
    }
}

/// 创建静态文件 / HTML 目录只读预览挂载。
pub async fn create_fs_mount(
    State(_state): State<AppState>,
    _claims: ClaimsFromRequest,
    Json(req): Json<CreateFsMountRequest>,
) -> Result<Json<CreateFsMountResponse>, ApiError> {
    let raw_path = req.path.trim().to_string();
    if raw_path.is_empty() {
        return Err(ApiError::BadRequest("文件路径不能为空".to_string()));
    }
    let req_root_dir = req.root_dir.clone();
    let (canonical_root, canonical_entry) = tokio::task::spawn_blocking(move || {
        let target = std::fs::canonicalize(&raw_path)
            .map_err(|_| ApiError::NotFound(format!("文件或目录不存在：{}", raw_path)))?;

        if target.is_dir() {
            let index = target.join("index.html");
            let entry = if index.is_file() {
                std::fs::canonicalize(&index).unwrap_or(index)
            } else {
                return Err(ApiError::BadRequest("目录中未找到 index.html".to_string()));
            };
            Ok((target, entry))
        } else if target.is_file() {
            let default_root = target
                .parent()
                .map(PathBuf::from)
                .ok_or_else(|| ApiError::BadRequest("无法确定文件所在目录".to_string()))?;
            let chosen_root = match req_root_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(dir) => match std::fs::canonicalize(dir) {
                    Ok(root) if root.is_dir() && target.starts_with(&root) => root,
                    _ => default_root,
                },
                None => default_root,
            };
            Ok((chosen_root, target))
        } else {
            Err(ApiError::BadRequest("仅支持预览普通文件或目录".to_string()))
        }
    })
    .await
    .map_err(|e| ApiError::Internal(e.to_string()))??;

    let rel_path = canonical_entry
        .strip_prefix(&canonical_root)
        .map_err(|_| ApiError::Forbidden("目标文件不在挂载根目录内".to_string()))?
        .to_string_lossy()
        .replace('\\', "/");

    let file_name = canonical_entry
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("preview")
        .to_string();
    let mime_type = mime_for_path(&canonical_entry).to_string();

    let now = Instant::now();
    let mount_id = insert_mount(PreviewMount::Fs {
        root_dir: canonical_root.clone(),
        created_at: now,
        expires_at: now + MOUNT_TTL,
    })?;

    let encoded_rel = encode_uri_path(&rel_path);
    let preview_url = format!("/api/preview/fs/{}/{}", mount_id, encoded_rel);

    Ok(Json(CreateFsMountResponse {
        mount_id,
        preview_url,
        entry_path: rel_path,
        root_dir: canonical_root.to_string_lossy().to_string(),
        file_name,
        mime_type,
        expires_in_sec: MOUNT_TTL.as_secs(),
    }))
}

/// 创建远程服务器 `127.0.0.1:{port}` 本地开发服务预览代理挂载。
pub async fn create_port_mount(
    State(_state): State<AppState>,
    _claims: ClaimsFromRequest,
    Json(req): Json<CreatePortMountRequest>,
) -> Result<Json<CreatePortMountResponse>, ApiError> {
    if req.port < 1024 {
        return Err(ApiError::BadRequest("端口号必须在 1024 到 65535 之间".to_string()));
    }
    let web_api_port = crate::services::SettingsService::get_settings().web_api_port;
    let hook_port = crate::services::ClaudeHookService::server_port();
    if req.port == web_api_port || (hook_port != 0 && req.port == hook_port) {
        return Err(ApiError::Forbidden("禁止代理 TerminalBuddy 内部服务端口".to_string()));
    }
    let now = Instant::now();
    let mount_id = insert_mount(PreviewMount::Port {
        port: req.port,
        created_at: now,
        expires_at: now + MOUNT_TTL,
    })?;
    let clean_path = req
        .path
        .as_deref()
        .unwrap_or("/")
        .trim()
        .trim_start_matches('/');
    let preview_url = if clean_path.is_empty() {
        format!("/api/preview/port/{}/", mount_id)
    } else {
        format!("/api/preview/port/{}/{}", mount_id, clean_path)
    };
    Ok(Json(CreatePortMountResponse {
        mount_id,
        preview_url,
        port: req.port,
        expires_in_sec: MOUNT_TTL.as_secs(),
    }))
}

fn resolve_safe_mount_file(root_dir: &std::path::Path, rel_path: &str) -> Result<PathBuf, ApiError> {
    if rel_path.contains('\0') || rel_path.contains('\\') {
        return Err(ApiError::Forbidden("非法预览路径".to_string()));
    }
    let rel = PathBuf::from(rel_path.trim_start_matches('/'));
    for comp in rel.components() {
        if matches!(comp, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err(ApiError::Forbidden("禁止访问挂载目录以外的路径".to_string()));
        }
    }
    let candidate = if rel.as_os_str().is_empty() {
        root_dir.join("index.html")
    } else {
        let joined = root_dir.join(&rel);
        if joined.is_dir() {
            joined.join("index.html")
        } else {
            joined
        }
    };
    let canonical_root = std::fs::canonicalize(root_dir)
        .map_err(|_| ApiError::NotFound("挂载目录已失效".to_string()))?;
    let canonical_file = std::fs::canonicalize(&candidate)
        .map_err(|_| ApiError::NotFound("预览文件不存在".to_string()))?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err(ApiError::Forbidden("禁止通过符号链接越界访问文件".to_string()));
    }
    if !canonical_file.is_file() {
        return Err(ApiError::BadRequest("仅支持预览普通文件".to_string()));
    }
    Ok(canonical_file)
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let raw = header_val.trim().strip_prefix("bytes=")?;
    let first = raw.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if start > end {
        return None;
    }
    Some((start, end))
}

async fn serve_fs_inner(mount_id: &str, rel_path: &str, headers: &HeaderMap) -> Result<Response, ApiError> {
    let root_dir = match lookup_mount(mount_id)? {
        PreviewMount::Fs { root_dir, .. } => root_dir,
        PreviewMount::Port { .. } => {
            return Err(ApiError::BadRequest("挂载类型不匹配".to_string()));
        }
    };
    let rel_owned = rel_path.to_string();
    let file_path = tokio::task::spawn_blocking(move || resolve_safe_mount_file(&root_dir, &rel_owned))
        .await
        .map_err(|e| ApiError::Internal(e.to_string()))??;
    let mut file = tokio::fs::File::open(&file_path)
        .await
        .map_err(|e| ApiError::NotFound(format!("读取预览文件失败：{}", e)))?;
    let meta = file
        .metadata()
        .await
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    let total_len = meta.len();
    let mime = mime_for_path(&file_path);
    let needs_sandbox_csp = mime.starts_with("text/html")
        || mime.starts_with("image/svg+xml")
        || mime.starts_with("application/xhtml+xml")
        || mime.starts_with("application/xml");

    if let Some(range_header) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some((start, end)) = parse_byte_range(range_header, total_len) {
            let chunk_len = end - start + 1;
            file.seek(std::io::SeekFrom::Start(start))
                .await
                .map_err(|e| ApiError::Internal(e.to_string()))?;
            let limited = file.take(chunk_len);
            let mut resp = Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .body(Body::from_stream(tokio_util::io::ReaderStream::new(limited)))
                .map_err(|e| ApiError::Internal(e.to_string()))?;
            let h = resp.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
            h.insert(header::CONTENT_LENGTH, HeaderValue::from(chunk_len));
            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if let Ok(cr) = HeaderValue::from_str(&format!("bytes {}-{}/{}", start, end, total_len)) {
                h.insert(header::CONTENT_RANGE, cr);
            }
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            h.insert(
                HeaderName::from_static("x-content-type-options"),
                HeaderValue::from_static("nosniff"),
            );
            if needs_sandbox_csp {
                h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
            }
            return Ok(resp);
        }
    }

    let mut resp = Response::new(Body::from_stream(tokio_util::io::ReaderStream::new(file)));
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(total_len));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    if needs_sandbox_csp {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    }
    Ok(resp)
}

pub async fn serve_fs_root(
    Path(mount_id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_fs_inner(&mount_id, "", &headers).await
}

pub async fn serve_fs(
    Path((mount_id, rel_path)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_fs_inner(&mount_id, &rel_path, &headers).await
}

/// 将被代理本地 HTML 中的根相对路径（如 `src="/src/main.tsx"`、`href="/assets/a.css"`）
/// 重写为 `/api/preview/port/{mount_id}/...`，使 Vite / Next / Flask 等常见本地开发服务
/// 在子路径下无需改动源码即可正常加载静态资源。
pub fn rewrite_port_proxy_html(html: &str, prefix: &str) -> String {
    let base = prefix.trim_end_matches('/');
    let mut out = html.to_string();
    for (needle, replacement) in [
        ("src=\"/", format!("src=\"{}/", base)),
        ("src='/", format!("src='{}/", base)),
        ("href=\"/", format!("href=\"{}/", base)),
        ("href='/", format!("href='{}/", base)),
        ("action=\"/", format!("action=\"{}/", base)),
        ("from \"/", format!("from \"{}/", base)),
        ("from '/", format!("from '{}/", base)),
        ("import(\"/", format!("import(\"{}/", base)),
        ("import('/", format!("import('{}/", base)),
    ] {
        // 先保护已带前缀或协议相对（//）的路径，再做替换。
        let double_slash = format!("{}/", needle);
        let already_prefixed = format!("{}{}/", needle, base.trim_start_matches('/'));
        let mut rebuilt = String::with_capacity(out.len());
        let mut rest = out.as_str();
        while let Some(idx) = rest.find(needle) {
            rebuilt.push_str(&rest[..idx]);
            let after = &rest[idx..];
            if after.starts_with(&double_slash) || after.starts_with(&already_prefixed) {
                rebuilt.push_str(needle);
                rest = &after[needle.len()..];
            } else {
                rebuilt.push_str(&replacement);
                rest = &after[needle.len()..];
            }
        }
        rebuilt.push_str(rest);
        out = rebuilt;
    }
    out
}

async fn forward_port_ws(
    socket: WebSocket,
    port: u16,
    rel_path: String,
    query: Option<String>,
    expires_at: Instant,
    slot: crate::web::ws::WsConnectionSlot,
) {
    let _slot = slot;
    let path_part = rel_path.trim_start_matches('/');
    let url = match query.filter(|q| !q.is_empty()) {
        Some(q) => format!("ws://127.0.0.1:{}/{}?{}", port, path_part, q),
        None => format!("ws://127.0.0.1:{}/{}", port, path_part),
    };
    let remote = match tokio_tungstenite::connect_async(&url).await {
        Ok((ws, _)) => ws,
        Err(_) => {
            let mut socket = socket;
            let _ = socket.close().await;
            return;
        }
    };
    let (mut local_tx, mut local_rx) = socket.split();
    let (mut remote_tx, mut remote_rx) = remote.split();
    let expiry = tokio::time::sleep_until(tokio::time::Instant::from_std(expires_at));
    tokio::pin!(expiry);
    loop {
        tokio::select! {
            _ = &mut expiry => {
                let _ = local_tx.send(AxumWsMessage::Close(None)).await;
                let _ = remote_tx.send(tokio_tungstenite::tungstenite::Message::Close(None)).await;
                break;
            }
            msg = local_rx.next() => {
                match msg {
                    Some(Ok(AxumWsMessage::Text(text))) => {
                        if remote_tx.send(tokio_tungstenite::tungstenite::Message::Text(text.to_string().into())).await.is_err() { break; }
                    }
                    Some(Ok(AxumWsMessage::Binary(bytes))) => {
                        if remote_tx.send(tokio_tungstenite::tungstenite::Message::Binary(bytes)).await.is_err() { break; }
                    }
                    Some(Ok(AxumWsMessage::Ping(bytes))) => {
                        if remote_tx.send(tokio_tungstenite::tungstenite::Message::Ping(bytes)).await.is_err() { break; }
                    }
                    Some(Ok(AxumWsMessage::Pong(bytes))) => {
                        if remote_tx.send(tokio_tungstenite::tungstenite::Message::Pong(bytes)).await.is_err() { break; }
                    }
                    Some(Ok(AxumWsMessage::Close(_))) | None | Some(Err(_)) => break,
                }
            }
            msg = remote_rx.next() => {
                match msg {
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
                        if local_tx.send(AxumWsMessage::Text(text.to_string().into())).await.is_err() { break; }
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(bytes))) => {
                        if local_tx.send(AxumWsMessage::Binary(Bytes::from(bytes))).await.is_err() { break; }
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(bytes))) => {
                        if local_tx.send(AxumWsMessage::Ping(Bytes::from(bytes))).await.is_err() { break; }
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Pong(bytes))) => {
                        if local_tx.send(AxumWsMessage::Pong(Bytes::from(bytes))).await.is_err() { break; }
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

async fn proxy_port_inner(
    mount_id: String,
    rel_path: String,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
    request: Request,
) -> Result<Response, ApiError> {
    let (port, expires_at) = match lookup_mount(&mount_id)? {
        PreviewMount::Port { port, expires_at, .. } => (port, expires_at),
        PreviewMount::Fs { .. } => {
            return Err(ApiError::BadRequest("挂载类型不匹配".to_string()));
        }
    };
    let query = request.uri().query().map(str::to_string);
    if let Ok(upgrade) = ws {
        let slot = crate::web::ws::WsConnectionSlot::acquire().ok_or_else(|| ApiError::TooManyRequests {
            message: "连接数已达上限，请稍后重试".to_string(),
            retry_after_secs: 5,
        })?;
        return Ok(upgrade
            .on_upgrade(move |socket| forward_port_ws(socket, port, rel_path, query, expires_at, slot))
            .into_response());
    }

    let path_part = rel_path.trim_start_matches('/');
    let upstream_url = match query.as_deref().filter(|q| !q.is_empty()) {
        Some(q) => format!("http://127.0.0.1:{}/{}?{}", port, path_part, q),
        None => format!("http://127.0.0.1:{}/{}", port, path_part),
    };

    let (parts, body) = request.into_parts();
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut outgoing = proxy_http_client().request(method, &upstream_url);

    for name in [
        header::ACCEPT,
        header::CONTENT_TYPE,
        header::RANGE,
        header::IF_NONE_MATCH,
        header::IF_MODIFIED_SINCE,
    ] {
        if let Some(value) = parts.headers.get(&name) {
            outgoing = outgoing.header(name, value);
        }
    }
    if parts.method != Method::GET && parts.method != Method::HEAD {
        let bytes = axum::body::to_bytes(body, MAX_PROXY_BODY_BYTES)
            .await
            .map_err(|e| ApiError::BadRequest(format!("读取代理请求体失败：{}", e)))?;
        if !bytes.is_empty() {
            outgoing = outgoing.body(bytes);
        }
    }

    let upstream = outgoing.send().await.map_err(|e| {
        ApiError::BadRequest(format!(
            "无法连接远程本机端口 127.0.0.1:{}（请确认服务已启动）：{}",
            port, e
        ))
    })?;

    let status = upstream.status();
    let upstream_headers = upstream.headers().clone();
    let content_type = upstream_headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let content_encoding = upstream_headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let proxy_prefix = format!("/api/preview/port/{}", mount_id);

    let mut builder = Response::builder().status(status);
    for (name, value) in upstream_headers.iter() {
        let lower = name.as_str().to_ascii_lowercase();
        // 剥离逐跳头与阻止 iframe 嵌入的响应头
        if matches!(
            lower.as_str(),
            "connection"
                | "keep-alive"
                | "transfer-encoding"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailers"
                | "upgrade"
                | "x-frame-options"
                | "content-security-policy"
                | "content-length"
        ) {
            continue;
        }
        if lower == "location" {
            if let Ok(loc) = value.to_str() {
                let rewritten = if loc.starts_with('/') && !loc.starts_with("//") && !loc.starts_with(&proxy_prefix) {
                    format!("{}{}", proxy_prefix, loc)
                } else {
                    loc.to_string()
                };
                if let Ok(hv) = HeaderValue::from_str(&rewritten) {
                    builder = builder.header(header::LOCATION, hv);
                    continue;
                }
            }
        }
        builder = builder.header(name, value);
    }
    builder = builder.header(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    let should_rewrite_html = content_type.contains("text/html")
        && content_encoding.is_empty()
        && upstream
            .content_length()
            .map_or(true, |len| len <= MAX_HTML_REWRITE_BYTES as u64);

    if should_rewrite_html {
        let mut stream = upstream.bytes_stream();
        let mut buffered = Vec::new();
        let mut overflow_chunk: Option<Bytes> = None;
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res
                .map_err(|e| ApiError::Internal(format!("读取上游 HTML 失败：{}", e)))?;
            if buffered.len().saturating_add(chunk.len()) > MAX_HTML_REWRITE_BYTES {
                overflow_chunk = Some(chunk);
                break;
            }
            buffered.extend_from_slice(&chunk);
        }
        if let Some(chunk) = overflow_chunk {
            let prefix = futures_util::stream::iter([Ok(Bytes::from(buffered)), Ok(chunk)]);
            let passthrough = prefix.chain(stream);
            if let Some(len) = upstream_headers.get(header::CONTENT_LENGTH) {
                builder = builder.header(header::CONTENT_LENGTH, len);
            }
            return builder
                .body(Body::from_stream(passthrough))
                .map_err(|e| ApiError::Internal(e.to_string()));
        }
        let text = String::from_utf8_lossy(&buffered);
        let rewritten = rewrite_port_proxy_html(&text, &proxy_prefix);
        let out_bytes = Bytes::from(rewritten.into_bytes());
        builder = builder.header(header::CONTENT_LENGTH, HeaderValue::from(out_bytes.len()));
        return builder
            .body(Body::from(out_bytes))
            .map_err(|e| ApiError::Internal(e.to_string()));
    }

    if let Some(len) = upstream_headers.get(header::CONTENT_LENGTH) {
        builder = builder.header(header::CONTENT_LENGTH, len);
    }
    builder
        .body(Body::from_stream(upstream.bytes_stream()))
        .map_err(|e| ApiError::Internal(e.to_string()))
}

pub async fn proxy_port_root(
    Path(mount_id): Path<String>,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
    request: Request,
) -> Result<Response, ApiError> {
    proxy_port_inner(mount_id, String::new(), ws, request).await
}

pub async fn proxy_port(
    Path((mount_id, rel_path)): Path<(String, String)>,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
    request: Request,
) -> Result<Response, ApiError> {
    proxy_port_inner(mount_id, rel_path, ws, request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_mapping_covers_web_and_media() {
        assert_eq!(mime_for_path(std::path::Path::new("a.html")), "text/html; charset=utf-8");
        assert_eq!(mime_for_path(std::path::Path::new("a.svg")), "image/svg+xml");
        assert_eq!(mime_for_path(std::path::Path::new("a.js")), "application/javascript; charset=utf-8");
        assert_eq!(mime_for_path(std::path::Path::new("a.pdf")), "application/pdf");
        assert_eq!(mime_for_path(std::path::Path::new("a.webp")), "image/webp");
    }

    #[test]
    fn safe_mount_file_blocks_traversal() {
        let root = std::env::temp_dir().join(format!("tb-preview-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("index.html"), b"<h1>ok</h1>").unwrap();
        assert!(resolve_safe_mount_file(&root, "index.html").is_ok());
        assert!(resolve_safe_mount_file(&root, "").is_ok());
        assert!(resolve_safe_mount_file(&root, "../etc/passwd").is_err());
        assert!(resolve_safe_mount_file(&root, "sub/../../etc/passwd").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn byte_range_parsing_handles_standard_cases() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_byte_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_byte_range("bytes=1000-1200", 1000), None);
    }

    #[test]
    fn html_rewrite_prefixes_root_paths_without_breaking_protocol_relative() {
        let html = r#"<link href="/assets/a.css"><script src="/src/main.tsx"></script><img src="//cdn.example.com/a.png">"#;
        let out = rewrite_port_proxy_html(html, "/api/preview/port/abc123");
        assert!(out.contains(r#"href="/api/preview/port/abc123/assets/a.css""#));
        assert!(out.contains(r#"src="/api/preview/port/abc123/src/main.tsx""#));
        assert!(out.contains(r#"src="//cdn.example.com/a.png""#));
    }
}
