use axum::extract::{ConnectInfo, DefaultBodyLimit, Request};
use axum::http::{HeaderValue, StatusCode};
use axum::routing::{delete, get, post, put};
use axum::Router;
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioTimer};
use hyper_util::server::conn::auto::Builder as HttpBuilder;
use hyper_util::server::graceful::GracefulShutdown;
use hyper_util::service::TowerToHyperService;
use std::net::SocketAddr;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::timeout::TimeoutLayer;

use axum::response::IntoResponse;

use crate::web::auth::HasJwtSecret;
use crate::web::handlers;
use crate::web::rate_limit::LoginThrottle;
use crate::web::ws;

/// 请求 body 上限（2MB，与 axum 默认一致，此处显式声明作为安全合同）。
/// 登录 JSON 和命令历史同步都远小于这个值。
const MAX_REQUEST_BODY_BYTES: usize = 2 * 1024 * 1024;
/// 文件上传按流落盘，单次请求允许最多 1GB（包含 multipart 开销）。
const MAX_UPLOAD_BODY_BYTES: usize = 1024 * 1024 * 1024;
/// 单个 HTTP 请求（从收完 body 到响应头就绪）的最长处理时间。
/// WebSocket 升级请求的 handler 立即返回，升级后的长连接不再经过 HTTP 层，
/// 因此不受此限制影响。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 连接上等待请求头（含 keep-alive 请求间隙）的最长空闲时间。
/// 注意：只有给 hyper 配置了 Timer 该超时才生效，axum::serve 没配，
/// 这正是这里手写 accept 循环的原因。
const IDLE_HEADER_TIMEOUT: Duration = Duration::from_secs(30);
/// 端口被占用时的绑定重试窗口：同端口的「先停旧服务再起新服务」之间，旧监听
/// socket 的释放与新 bind 存在调度间隙，偶发 AddrInUse；短暂重试即可避开，
/// 真被其他程序占用时到点仍按原样报错。
const BIND_RETRY_WINDOW: Duration = Duration::from_secs(2);
/// 关停时等待在飞连接排空的上限。正常请求毫秒级排空；卡死的客户端（如上传
/// 中途断连）可能遥遥无期，到点放弃等待，剩余连接随各自 task 在后台自然结束。
const GRACEFUL_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub struct AppState {
    pub jwt_secret: String,
    pub app_handle: crate::runtime::AppHandle,
    /// 登录限流器：按 IP 的失败计数 + 指数退避封禁 + bcrypt 并发闸门。
    pub login_throttle: std::sync::Arc<LoginThrottle>,
}

impl HasJwtSecret for AppState {
    fn jwt_secret(&self) -> &str {
        &self.jwt_secret
    }
}


/// 对超过 1KB 的 JSON 响应自动启用 Gzip 压缩（仅当客户端声明支持 Accept-Encoding: gzip），
/// 跳过 WebSocket 升级、已压缩响应与非 JSON 内容，可将 REST 流量降低 80%-90%。
async fn gzip_json_middleware(
    req: Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::body::Body;
    use axum::http::header;
    use flate2::{write::GzEncoder, Compression};
    use std::io::Write;

    let accepts_gzip = req
        .headers()
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"));
    let resp = next.run(req).await;
    if !accepts_gzip {
        return resp;
    }
    let status = resp.status();
    if status == StatusCode::SWITCHING_PROTOCOLS
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED
        || resp.headers().contains_key(header::CONTENT_ENCODING)
    {
        return resp;
    }
    let is_json = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("application/json"));
    if !is_json {
        return resp;
    }
    let (mut parts, body) = resp.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if bytes.len() < 1024 {
        return axum::response::Response::from_parts(parts, Body::from(bytes));
    }
    let mut encoder = GzEncoder::new(Vec::with_capacity(bytes.len() / 4), Compression::fast());
    if encoder.write_all(&bytes).is_err() {
        return axum::response::Response::from_parts(parts, Body::from(bytes));
    }
    let Ok(compressed) = encoder.finish() else {
        return axum::response::Response::from_parts(parts, Body::from(bytes));
    };
    if compressed.len() >= bytes.len() {
        return axum::response::Response::from_parts(parts, Body::from(bytes));
    }
    parts.headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    parts.headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    if let Ok(len) = HeaderValue::from_str(&compressed.len().to_string()) {
        parts.headers.insert(header::CONTENT_LENGTH, len);
    } else {
        parts.headers.remove(header::CONTENT_LENGTH);
    }
    axum::response::Response::from_parts(parts, Body::from(compressed))
}

pub fn build_router(state: AppState) -> Router {
    // AI 会话的长文本和历史记录不设正文大小、请求处理时长或实时连接配额。
    let ai_router = Router::new()
        .route("/api/ai/catalog", get(handlers::ai_chat_handler::catalog))
        // CLI 历史会话（按项目 + Agent 浏览，与 PC 端共享同一索引）
        .route("/api/ai/history", get(handlers::ai_chat_handler::history))
        .route("/api/ai/history/rescan", post(handlers::ai_chat_handler::history_rescan))
        .route("/api/ai/codex-history/{id}/resume", post(handlers::ai_chat_handler::resume_codex_history))
        .route("/api/ai/orchestrations/inbox", get(handlers::ai_chat_handler::orchestration_inbox))
        .route("/api/ai/orchestrations/{id}", get(handlers::ai_chat_handler::orchestration_get))
        .route("/api/ai/orchestrations/{id}/gates/{gate_id}/answer", post(handlers::ai_chat_handler::orchestration_gate_answer))
        .route("/api/ai/orchestrations/{id}/tasks/{task_id}/retry", post(handlers::ai_chat_handler::orchestration_task_retry))
        .route("/api/ai/orchestrations/{id}/tasks/{task_id}/cancel", post(handlers::ai_chat_handler::orchestration_task_cancel))
        .route("/api/ai/orchestrations/{id}/worktrees/{worktree_id}/cleanup", post(handlers::ai_chat_handler::orchestration_worktree_cleanup))
        .route("/api/ai/sessions", get(handlers::ai_chat_handler::list).post(handlers::ai_chat_handler::create))
        .route("/api/ai/sessions/{id}", get(handlers::ai_chat_handler::get).delete(handlers::ai_chat_handler::delete))
        .route("/api/ai/sessions/{id}/messages", post(handlers::ai_chat_handler::send))
        .route("/api/ai/sessions/{id}/flush", post(handlers::ai_chat_handler::flush))
        .route("/api/ai/sessions/{id}/flush-all", post(handlers::ai_chat_handler::flush_all))
        .route("/api/ai/sessions/{id}/pending/{request_id}", axum::routing::patch(handlers::ai_chat_handler::update_pending_input)
            .delete(handlers::ai_chat_handler::delete_pending_input))
        .route("/api/ai/sessions/{id}/stop", post(handlers::ai_chat_handler::stop))
        .route("/api/ai/sessions/{id}/force-stop", post(handlers::ai_chat_handler::force_stop))
        .route("/api/ai/sessions/{id}/model", post(handlers::ai_chat_handler::switch_model))
        .route("/api/ai/sessions/{id}/handoff", post(handlers::ai_chat_handler::handoff))
        .route("/api/ai/sessions/{id}/worktree-diff", post(handlers::ai_chat_handler::worktree_diff))
        .route("/api/ai/sessions/{id}/worktree-merge", post(handlers::ai_chat_handler::worktree_merge))
        .route("/api/ai/sessions/{id}/dispatch-options", get(handlers::ai_chat_handler::dispatch_config_options))
        .route("/api/ai/sessions/{id}/config", post(handlers::ai_chat_handler::set_config_option))
        .route("/api/ai/sessions/{id}/plan-mode", post(handlers::ai_chat_handler::set_plan_mode))
        .route("/api/ai/sessions/{id}/command", post(handlers::ai_chat_handler::run_command))
        .route("/api/ai/sessions/{id}/rewind", post(handlers::ai_chat_handler::rewind))
        .route("/api/ai/sessions/{id}/fork", post(handlers::ai_chat_handler::fork))
        .route("/api/ai/sessions/{id}/approvals", post(handlers::ai_chat_handler::answer))
        .route("/ws/ai", get(handlers::ai_chat_handler::notifications_socket))
        .route("/ws/ai/{id}", get(handlers::ai_chat_handler::socket))
        .layer(axum::middleware::from_fn(gzip_json_middleware))
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024));
    // 浏览器文件下载：大文件 / 大目录 ZIP 的响应头准备可能超过普通 API 的
    // 30 秒请求超时，且流式响应体不应受该超时约束；与 AI 路由一样在超时层之后合并。
    let download_router = Router::new()
        .route("/api/desktop/download", get(handlers::desktop_handler::download))
        .layer(DefaultBodyLimit::disable());
    // 远程文件 / HTML / 本地端口内置预览：支持大体积媒体流、Range 与 WebSocket 代理，
    // 在普通 API 超时层之外合并。
    let preview_router = Router::new()
        .route("/api/preview/mounts", post(handlers::preview_handler::create_fs_mount))
        .route("/api/preview/ports", post(handlers::preview_handler::create_port_mount))
        .route("/api/preview/fs/{mount_id}", get(handlers::preview_handler::serve_fs_root))
        .route("/api/preview/fs/{mount_id}/{*rel_path}", get(handlers::preview_handler::serve_fs))
        .route("/api/preview/port/{mount_id}", axum::routing::any(handlers::preview_handler::proxy_port_root))
        .route("/api/preview/port/{mount_id}/{*rel_path}", axum::routing::any(handlers::preview_handler::proxy_port))
        .layer(DefaultBodyLimit::disable());
    // 上传耗时包含接收请求体，独立合并以免慢速链路上的大文件被 30 秒超时截断。
    let upload_router = Router::new()
        .route("/api/desktop/upload", post(handlers::desktop_handler::upload))
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BODY_BYTES));
    let router = Router::new()
        // 认证
        .route("/api/auth/login", post(handlers::auth_handler::login))
        .route("/api/auth/status", get(handlers::auth_handler::status))
        .route("/api/runtime", get(handlers::desktop_handler::runtime_info))
        .route("/api/container/environment", get(handlers::container_environment::status))
        .route("/api/container/environment/{tool}", get(handlers::container_environment::tool_status))
        .route("/api/container/environment/{tool}/install", post(handlers::container_environment::install))
        .route("/api/container/environment/{tool}/update", post(handlers::container_environment::update))
        .route("/api/container/claude/providers", get(handlers::claude_provider_handler::list).post(handlers::claude_provider_handler::create))
        .route("/api/container/claude/providers/import-current", post(handlers::claude_provider_handler::import_current))
        .route("/api/container/claude/providers/deactivate", post(handlers::claude_provider_handler::deactivate))
        .route("/api/container/claude/providers/{id}", axum::routing::put(handlers::claude_provider_handler::update).delete(handlers::claude_provider_handler::remove))
        .route("/api/container/claude/providers/{id}/activate", post(handlers::claude_provider_handler::activate))
        // 原生对话允许随消息附带图片（base64），桌面端浏览器走统一 invoke 通道，
        // 因此把该路由的 body 上限从普通 API 的 2MB 放宽到 32MB。
        .route("/api/desktop/invoke/{command}", post(handlers::desktop_handler::invoke)
            .layer(DefaultBodyLimit::max(32 * 1024 * 1024)))
        .route("/api/desktop/batch", post(handlers::desktop_handler::batch))
        .route("/api/desktop/jobs/{id}", get(handlers::desktop_handler::job))
        .route("/api/desktop/file", get(handlers::desktop_handler::file))
        .route("/ws/events", get(handlers::desktop_handler::events))
        // App 服务端任务通知：终端完成 / 失败实时推送，决策支持快照与回答。
        .route("/api/notifications/decisions", get(handlers::app_notification_handler::list))
        .route(
            "/api/notifications/decisions/{id}/answer",
            post(handlers::app_notification_handler::answer),
        )
        .route("/ws/notifications", get(handlers::app_notification_handler::socket))
        .route("/api/health", get(|| async { "正常" }))
        // 连接（profile）只读列表 —— 手机端不管理 profile，照搬电脑端已配置的导航
        .route("/api/profiles", get(handlers::profile_handler::list))
        // 项目只读列表 —— Web 端「启动项目」用（目录 + 自定义启动命令）
        .route("/api/projects", get(handlers::profile_handler::list_projects))
        // 目录选择器独立发现浏览入口，仅列出目录。
        .route("/api/fs/roots", get(handlers::fs_handler::roots))
        .route("/api/fs/directories", get(handlers::fs_handler::directories))
        // 项目文件树（只读浏览，白名单=已登记项目目录）
        .route("/api/fs/list", get(handlers::fs_handler::list))
        // Git：状态 / 分支为同步查询；切换 / 提交 / 拉取 / 推送为后台任务 + 轮询
        .route("/api/git/status", get(handlers::git_handler::status))
        .route("/api/git/branches", get(handlers::git_handler::branches))
        .route("/api/git/operation", get(handlers::git_handler::operation))
        .route("/api/git/checkout", post(handlers::git_handler::checkout))
        .route("/api/git/commit", post(handlers::git_handler::commit))
        .route("/api/git/pull", post(handlers::git_handler::pull))
        .route("/api/git/push", post(handlers::git_handler::push))
        // 命令历史（与 PC 端共享 ClientData/command_history.json）
        .route(
            "/api/command-history",
            get(handlers::history_handler::list).put(handlers::history_handler::replace),
        )
        // 终端会话：列表 / 新建 / 关闭
        .route(
            "/api/terminals",
            get(handlers::terminal_handler::list).post(handlers::terminal_handler::start),
        )
        .route("/api/terminals/{id}", delete(handlers::terminal_handler::close))
        // 终端 Agent 会话接力：列表 / 消息页 / 回复 / 镜像 WS（Android 专用，
        // React 网页版走 desktop_dispatch 的命令分支）
        .route("/api/terminal-agents", get(handlers::terminal_agent_handler::list))
        .route(
            "/api/terminal-agents/{id}/messages",
            get(handlers::terminal_agent_handler::messages),
        )
        .route(
            "/api/terminal-agents/{id}/reply",
            post(handlers::terminal_agent_handler::reply),
        )
        .route("/ws/terminal-agents/{id}", get(handlers::terminal_agent_handler::socket))
        // Claude 历史会话（与 PC 端共享 SQLite 索引与 ~/.claude/projects 转录）
        .route(
            "/api/claude-history",
            get(handlers::claude_history_handler::list),
        )
        .route(
            "/api/claude-history/search",
            get(handlers::claude_history_handler::search),
        )
        .route(
            "/api/claude-history/rescan",
            post(handlers::claude_history_handler::rescan),
        )
        .route(
            "/api/claude-history/delete-batch",
            post(handlers::claude_history_handler::delete_batch),
        )
        .route(
            "/api/claude-history/{id}/replay",
            get(handlers::claude_history_handler::replay),
        )
        .route(
            "/api/claude-history/{id}/rename",
            post(handlers::claude_history_handler::rename),
        )
        .route(
            "/api/claude-history/{id}/flags",
            post(handlers::claude_history_handler::set_flags),
        )
        .route(
            "/api/claude-history/{id}/export",
            get(handlers::claude_history_handler::export),
        )
        .route(
            "/api/claude-history/{id}",
            delete(handlers::claude_history_handler::delete),
        )
        // Claude 默认配置文件（与 PC 端共享 ~/.claude/settings.json）
        .route(
            "/api/claude/settings",
            get(handlers::claude_settings_handler::read)
                .put(handlers::claude_settings_handler::write),
        )
        .route(
            "/api/claude/settings/backups",
            get(handlers::claude_settings_handler::list_backups),
        )
        .route(
            "/api/claude/settings/backups/{id}/restore",
            post(handlers::claude_settings_handler::restore_backup),
        )
        // 大模型供应商（与 PC 端共享 llm_providers.json）
        .route(
            "/api/llm-providers",
            get(handlers::llm_provider_handler::list).post(handlers::llm_provider_handler::create),
        )
        .route(
            "/api/llm-providers/fetch-models",
            post(handlers::llm_provider_handler::fetch_models),
        )
        .route(
            "/api/llm-providers/launch-targets",
            get(handlers::llm_provider_handler::launch_targets),
        )
        .route(
            "/api/llm-providers/order",
            put(handlers::llm_provider_handler::update_order),
        )
        .route(
            "/api/llm-providers/{id}",
            put(handlers::llm_provider_handler::update)
                .delete(handlers::llm_provider_handler::remove),
        )
        .route(
            "/api/llm-providers/{id}/set-default",
            post(handlers::llm_provider_handler::set_default),
        )
        .route(
            "/api/llm-providers/clear-default",
            post(handlers::llm_provider_handler::clear_default),
        )
        // 会话列表实时同步（meta WS，App 级单连接）
        .route("/ws/meta", get(ws::meta_ws_handler))
        // 终端 I/O（per-terminal WS）
        .route("/ws/terminal/{id}", get(ws::terminal_ws_handler));

    // 桌面版继续由桌面设置管理密码，仅独立服务端提供首次初始化入口。
    #[cfg(not(feature = "desktop"))]
    let router = router.route("/api/auth/setup", post(handlers::auth_handler::setup_admin));

    // 桌面版 debug：完整界面一般走 vite dev server，直连场景回退到构建产物目录
    // （优先使用 dist-web，若未单独构建则回退 dist）。
    #[cfg(all(debug_assertions, feature = "desktop"))]
    let router = {
        use tower_http::services::{ServeDir, ServeFile};
        let dist = std::env::var("TERMINAL_BUDDY_WEB_DIST").unwrap_or_else(|_| {
            let web_dist = format!("{}/../dist-web", env!("CARGO_MANIFEST_DIR"));
            if std::path::Path::new(&web_dist).join("index.html").is_file() {
                web_dist
            } else {
                format!("{}/../dist", env!("CARGO_MANIFEST_DIR"))
            }
        });
        router.fallback_service(
            ServeDir::new(&dist).not_found_service(ServeFile::new(std::path::Path::new(&dist).join("index.html"))),
        )
    };

    // 独立服务端（Docker）：/ 服务完整界面（dist-web），未知路径回退 index.html
    // （SPA 路由）。手机浏览器同样使用完整界面，不再分流独立手机 SPA。
    #[cfg(not(feature = "desktop"))]
    let router = {
        use tower_http::services::{ServeDir, ServeFile};
        let dist = std::env::var("TERMINAL_BUDDY_WEB_DIST").unwrap_or_else(|_| format!("{}/../dist-web", env!("CARGO_MANIFEST_DIR")));
        router.fallback_service(
            ServeDir::new(&dist).not_found_service(ServeFile::new(
                std::path::Path::new(&dist).join("index.html"),
            )),
        )
    };

    #[cfg(all(not(debug_assertions), feature = "desktop"))]
    let router = router.fallback(serve_embedded_file);

    // CORS 只为浏览器跨域放行服务。认证走 JWT（非 cookie），CSRF 无忧，但也不必全放行：
    // - 生产：Web SPA 由本服务同源托管，浏览器不发跨域请求；不给任何 CORS 头，
    //   其他来源的站点无法读取 API 响应。
    // - 开发：前端一般走 vite :5173 的 /api、/ws 代理（服务器侧转发，不涉 CORS），
    //   这里额外放行本机 vite origin，覆盖前端改用直连地址调试的情况。
    let cors = if cfg!(debug_assertions) {
        CorsLayer::new().allow_origin(AllowOrigin::list([
            HeaderValue::from_static("http://localhost:5173"),
            HeaderValue::from_static("http://127.0.0.1:5173"),
        ]))
    } else {
        CorsLayer::new()
    };

    router
        // 普通 API 继续使用请求保护，AI 与文件传输路由在应用这些中间件后合并。
        .layer(axum::middleware::from_fn(gzip_json_middleware))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            REQUEST_TIMEOUT,
        ))
        .merge(ai_router)
        .merge(download_router)
        .merge(preview_router)
        .merge(upload_router)
        .with_state(state)
        .layer(axum::middleware::from_fn(compress_response))
        .layer(axum::middleware::from_fn(fresh_frontend_document))
        // CORS 放最外层让 408 等错误响应也带跨域头，便于开发期排查。
        .layer(cors)
}

/// 超过阈值且可压缩的响应体用 gzip 压缩（最小 512B，避免小响应反向变大）。
const GZIP_MIN_BYTES: usize = 512;
const GZIP_MAX_BYTES: usize = 32 * 1024 * 1024;
const GZIP_OFFLOAD_BYTES: usize = 64 * 1024;

fn accepts_gzip(headers: &axum::http::HeaderMap) -> bool {
    let Some(raw) = headers.get(axum::http::header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    raw.split(',').any(|part| {
        let mut segments = part.trim().split(';');
        let encoding = segments.next().map(str::trim).unwrap_or("");
        if !encoding.eq_ignore_ascii_case("gzip") {
            return false;
        }
        for param in segments {
            let mut kv = param.trim().splitn(2, '=');
            if kv.next().is_some_and(|k| k.trim().eq_ignore_ascii_case("q")) {
                if kv.next().and_then(|v| v.trim().parse::<f32>().ok()).is_some_and(|q| q <= 0.0) {
                    return false;
                }
            }
        }
        true
    })
}

fn is_compressible_content_type(content_type: &str) -> bool {
    let mime = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if mime == "text/event-stream" {
        return false;
    }
    mime == "application/json"
        || mime.ends_with("+json")
        || mime == "application/javascript"
        || mime == "text/javascript"
        || mime == "image/svg+xml"
        || mime.starts_with("text/")
}

fn gzip_bytes(input: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Write;
    let mut encoder = flate2::write::GzEncoder::new(Vec::with_capacity(input.len() / 3), flate2::Compression::fast());
    encoder.write_all(input)?;
    encoder.finish()
}

/// 为慢速远程网络压缩 JSON / 文本 / 前端脚本响应，跳过 WebSocket、Range、文件流与已压缩响应。
async fn compress_response(
    request: Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let path = request.uri().path();
    let skip_path = path.starts_with("/ws/")
        || path.starts_with("/api/desktop/download")
        || path.starts_with("/api/desktop/file")
        || path.starts_with("/api/desktop/upload")
        || path.starts_with("/api/preview/");
    let should_compress = !skip_path
        && !request.headers().contains_key(axum::http::header::RANGE)
        && !request.headers().contains_key(axum::http::header::UPGRADE)
        && accepts_gzip(request.headers());
    let response = next.run(request).await;
    if !should_compress {
        return response;
    }
    let status = response.status();
    if !status.is_success() || status == StatusCode::NO_CONTENT {
        return response;
    }
    if response.headers().contains_key(axum::http::header::CONTENT_ENCODING) {
        return response;
    }
    let Some(content_type) = response.headers().get(axum::http::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) else {
        return response;
    };
    if !is_compressible_content_type(content_type) {
        return response;
    }
    if let Some(len) = response
        .headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
    {
        if len < GZIP_MIN_BYTES || len > GZIP_MAX_BYTES {
            return response;
        }
    }
    // Axum Json 响应不写 Content-Length header，需通过 Body::size_hint 提前判断，防止 >32MB 被 to_bytes 截成 HTTP 200 空体。
    {
        use axum::body::HttpBody as _;
        let hint = response.body().size_hint();
        if hint.lower() > GZIP_MAX_BYTES as u64
            || hint.exact().is_some_and(|n| (n as usize) < GZIP_MIN_BYTES || (n as usize) > GZIP_MAX_BYTES)
        {
            return response;
        }
    }
    let (mut parts, body) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, GZIP_MAX_BYTES).await else {
        return axum::response::Response::from_parts(parts, axum::body::Body::empty());
    };
    if bytes.len() < GZIP_MIN_BYTES {
        return axum::response::Response::from_parts(parts, axum::body::Body::from(bytes));
    }
    let raw_len = bytes.len();
    let compressed = if raw_len > GZIP_OFFLOAD_BYTES {
        let owned = bytes.clone();
        match tokio::task::spawn_blocking(move || gzip_bytes(&owned)).await {
            Ok(Ok(data)) => data,
            _ => return axum::response::Response::from_parts(parts, axum::body::Body::from(bytes)),
        }
    } else {
        match gzip_bytes(&bytes) {
            Ok(data) => data,
            Err(_) => return axum::response::Response::from_parts(parts, axum::body::Body::from(bytes)),
        }
    };
    if compressed.len() >= raw_len {
        return axum::response::Response::from_parts(parts, axum::body::Body::from(bytes));
    }
    parts.headers.insert(axum::http::header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    parts.headers.insert(axum::http::header::CONTENT_LENGTH, HeaderValue::from(compressed.len()));
    parts.headers.append(axum::http::header::VARY, HeaderValue::from_static("accept-encoding"));
    // 强 ETag 对应未压缩字节序列，压缩后移除以免校验不一致。
    if parts.headers.get(axum::http::header::ETAG).and_then(|v| v.to_str().ok()).is_some_and(|etag| !etag.starts_with("W/")) {
        parts.headers.remove(axum::http::header::ETAG);
    }
    axum::response::Response::from_parts(parts, axum::body::Body::from(compressed))
}

/// 回滚会复用旧镜像内较早的首页 mtime，不能据此返回 304 并继续使用新版首页。
/// 首页和 SPA 路由始终返回当前入口，带内容哈希的 assets 保留原有缓存行为。
async fn fresh_frontend_document(
    mut request: Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let path = request.uri().path();
    if path == "/api" || path.starts_with("/api/")
        || path == "/ws" || path.starts_with("/ws/")
        || path.starts_with("/assets/")
    {
        return next.run(request).await;
    }

    // 兼容修复前已经缓存过入口的浏览器；仅加响应头无法纠正本次错误的 304。
    request.headers_mut().remove(axum::http::header::IF_MODIFIED_SINCE);
    request.headers_mut().remove(axum::http::header::IF_NONE_MATCH);
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(axum::http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.remove(axum::http::header::LAST_MODIFIED);
    headers.remove(axum::http::header::ETAG);
    response
}

/// 从 Tauri 内嵌的前端资源（dist/，Brotli 压缩）服务网页界面，避免与 rust-embed
/// 双份打包同一套前端代码。Tauri AssetResolver 会自动回退 index.html（SPA 路由）。
#[cfg(all(not(debug_assertions), feature = "desktop"))]
async fn serve_embedded_file(
    axum::extract::State(state): axum::extract::State<AppState>,
    req: axum::extract::Request,
) -> axum::response::Response {
    let path = req.uri().path().trim_start_matches('/');
    let lookup = if path.is_empty() { "index.html" } else { path };
    let Some(asset) = state.app_handle.asset_resolver().get(lookup.to_string()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let is_html = asset.mime_type.starts_with("text/html");
    let content_type = if is_html {
        "text/html; charset=utf-8".to_string()
    } else {
        let guessed = guess_content_type(lookup);
        if guessed != "application/octet-stream" {
            guessed.to_string()
        } else if !asset.mime_type.is_empty() {
            asset.mime_type
        } else {
            guessed.to_string()
        }
    };
    let mut response = (
        [(axum::http::header::CONTENT_TYPE, content_type)],
        asset.bytes,
    )
        .into_response();
    if path.starts_with("assets/") && !is_html {
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    response
}

#[cfg(all(not(debug_assertions), feature = "desktop"))]
fn guess_content_type(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript",
        Some("css") => "text/css",
        Some("json") => "application/json",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("ttf") => "font/ttf",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// 每连接的 service 适配层：把 hyper 交来的 `Request<Incoming>` 换成 axum 需要的
/// `Request<Body>`，并注入 `ConnectInfo` 扩展（登录限流按客户端 IP 判定）。
#[derive(Clone)]
struct ConnectInfoService<S> {
    inner: S,
    remote_addr: SocketAddr,
}

impl<S> tower::Service<Request<Incoming>> for ConnectInfoService<S>
where
    S: tower::Service<
        Request,
        Response = axum::response::Response,
        Error = std::convert::Infallible,
    >,
{
    type Response = axum::response::Response;
    type Error = std::convert::Infallible;
    type Future = S::Future;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: Request<Incoming>) -> Self::Future {
        let mut req = req.map(axum::body::Body::new);
        req.extensions_mut().insert(ConnectInfo(self.remote_addr));
        self.inner.call(req)
    }
}

pub async fn run_server(
    port: u16,
    jwt_secret: String,
    app_handle: crate::runtime::AppHandle,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let state = AppState {
        jwt_secret,
        app_handle,
        login_throttle: std::sync::Arc::new(LoginThrottle::new()),
    };
    let router = build_router(state);

    // 独立服务端同样清扫模型终端残留的临时 --settings 文件（桌面端在 setup 里
    // 已做过一次，本调用幂等，重复执行无害）。
    let _cleanup_task = tokio::task::spawn_blocking(|| {
        crate::services::llm_provider_service::cleanup_stale_temp_settings();
    });

    // 绑定 0.0.0.0：让同一局域网的手机端可访问（旧实现绑定 127.0.0.1 仅本机可达）
    #[cfg(feature = "desktop")]
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    #[cfg(not(feature = "desktop"))]
    let addr = SocketAddr::new(
        std::env::var("TERMINAL_BUDDY_LISTEN_ADDRESS").unwrap_or_else(|_| "0.0.0.0".to_string())
            .parse().map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?,
        port,
    );
    let listener = {
        let deadline = tokio::time::Instant::now() + BIND_RETRY_WINDOW;
        loop {
            match TcpListener::bind(addr).await {
                Ok(listener) => break listener,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse
                    && tokio::time::Instant::now() < deadline =>
                {
                    // 旧服务实例还在释放端口，稍候重试
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(e) => {
                    eprintln!("[WebAPI] 端口 {} 绑定失败: {}。", port, e);
                    return Err(e);
                }
            }
        }
    };

    println!("[WebAPI] 服务器启动成功，监听 http://{}。", addr);

    // 不用 axum::serve：它不给 hyper 配置 Timer，空闲连接的 header_read_timeout
    // 永远不会触发。自写 accept 循环，逐连接配 TokioTimer + 空闲超时，
    // 客户端建连后不发请求头的半开连接会在 30 秒后被断开。
    // GracefulShutdown 故意不实现 Clone 且 shutdown(self) 按值消费；但 watcher(&self)
    // 产出的是独立 'static 的 Watcher，连接 task 只需携带 Watcher——关停方独占本体，
    // 不与任何连接共享引用。旧实现用 Arc 共享本体再 Arc::into_inner 回收所有权，
    // 关停瞬间只要有存活连接（浏览器 keep-alive、在途请求）就回收失败 panic，
    // 而 release 的 panic=abort 会直接崩掉整个进程。
    let graceful = GracefulShutdown::new();

    loop {
        tokio::select! {
            conn = listener.accept() => {
                let (io, remote_addr) = match conn {
                    Ok(pair) => pair,
                    Err(e) => {
                        eprintln!("[WebAPI] 接受连接失败: {}。", e);
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                // 关停信号已到却恰好又 accept 到连接：直接丢弃，别再起新 task——
                // 信号发出之后才订阅的 Watcher 收不到这次关停，会拖住排空。
                if *shutdown_rx.borrow() {
                    break;
                }

                let service = TowerToHyperService::new(ConnectInfoService {
                    inner: router.clone(),
                    remote_addr,
                });
                let watcher = graceful.watcher();
                tokio::spawn(async move {
                    // Builder 按引用借用连接，必须在每个连接的 task 内构造（与 axum::serve 一致）
                    let mut builder = HttpBuilder::new(TokioExecutor::new());
                    // http2 的 CONNECT 协议是 WebSocket 升级所需（与 axum::serve 默认行为一致）
                    builder.http2().enable_connect_protocol();
                    // header_read_timeout 需要 timer 才生效
                    builder
                        .http1()
                        .timer(TokioTimer::new())
                        .header_read_timeout(IDLE_HEADER_TIMEOUT);
                    let conn = builder.serve_connection_with_upgrades(
                        hyper_util::rt::TokioIo::new(io),
                        service,
                    );
                    // 连接错误（客户端断开、空闲超时）不必上报，hyper 已记录
                    let _ = watcher.watch(conn).await;
                });
            }

            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }

    drop(listener);
    // 通知在飞连接排空并等待其结束。此刻可能仍有连接存活——这正是优雅关停要处理
    // 的常态，等待有上限；已升级的 WebSocket 长连接在升级完成时就已归还 Watcher，
    // 由终端关闭流程各自收尾。
    if tokio::time::timeout(GRACEFUL_DRAIN_TIMEOUT, graceful.shutdown())
        .await
        .is_err()
    {
        eprintln!(
            "[WebAPI] 等待在飞连接排空超过 {} 秒，剩余连接将在后台自行结束。",
            GRACEFUL_DRAIN_TIMEOUT.as_secs()
        );
    }
    println!("[WebAPI] 服务器已停止。");
    Ok(())
}

#[cfg(test)]
mod compression_tests {
    use super::*;
    use axum::{body::Body, http::{header, Request, StatusCode}, routing::get, Json, Router};
    use flate2::read::GzDecoder;
    use std::io::Read;
    use tower::ServiceExt;

    #[test]
    fn accepts_gzip_respects_quality_and_case() {
        let mut headers = axum::http::HeaderMap::new();
        assert!(!accepts_gzip(&headers));
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("br, GZip, deflate"));
        assert!(accepts_gzip(&headers));
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip;q=0, br;q=1"));
        assert!(!accepts_gzip(&headers));
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip;q=0.5"));
        assert!(accepts_gzip(&headers));
    }

    #[test]
    fn compressible_content_types_exclude_streams_and_binary() {
        assert!(is_compressible_content_type("application/json; charset=utf-8"));
        assert!(is_compressible_content_type("text/html; charset=utf-8"));
        assert!(is_compressible_content_type("application/javascript"));
        assert!(!is_compressible_content_type("text/event-stream"));
        assert!(!is_compressible_content_type("application/octet-stream"));
        assert!(!is_compressible_content_type("image/png"));
    }

    #[tokio::test]
    async fn compress_response_gzips_large_json_and_skips_small_or_range() {
        let big = serde_json::json!({ "items": vec!["terminal-buddy-remote-workspace-payload"; 120] });
        let big_for_route = big.clone();
        let app = Router::new()
            .route("/api/big", get(move || {
                let payload = big_for_route.clone();
                async move { Json(payload) }
            }))
            .route("/api/small", get(|| async { Json(serde_json::json!({ "ok": true })) }))
            .layer(axum::middleware::from_fn(compress_response));

        // 1. 大 JSON + Accept-Encoding: gzip -> 应压缩且解压后完全一致
        let resp = app.clone().oneshot(
            Request::builder()
                .uri("/api/big")
                .header(header::ACCEPT_ENCODING, "gzip, br")
                .body(Body::empty())
                .unwrap(),
        ).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get(header::CONTENT_ENCODING).and_then(|v| v.to_str().ok()), Some("gzip"));
        let compressed = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let expected_raw = serde_json::to_vec(&big).unwrap();
        assert!(compressed.len() < expected_raw.len() / 2);
        let mut decoder = GzDecoder::new(&compressed[..]);
        let mut decompressed = Vec::new();
        decoder.read_to_end(&mut decompressed).unwrap();
        assert_eq!(decompressed, expected_raw);

        // 2. 小 JSON (< 512B) -> 不压缩
        let small = app.clone().oneshot(
            Request::builder()
                .uri("/api/small")
                .header(header::ACCEPT_ENCODING, "gzip")
                .body(Body::empty())
                .unwrap(),
        ).await.unwrap();
        assert!(small.headers().get(header::CONTENT_ENCODING).is_none());

        // 3. 带 Range 头 -> 不压缩
        let ranged = app.oneshot(
            Request::builder()
                .uri("/api/big")
                .header(header::ACCEPT_ENCODING, "gzip")
                .header(header::RANGE, "bytes=0-100")
                .body(Body::empty())
                .unwrap(),
        ).await.unwrap();
        assert!(ranged.headers().get(header::CONTENT_ENCODING).is_none());
    }
}
