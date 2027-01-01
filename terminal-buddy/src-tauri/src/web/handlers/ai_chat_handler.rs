//! 原生 AI 消息 API。复用现有 JWT 和项目范围，任务启动后立即返回。
use axum::{extract::{Path, Query, State, ws::{Message, WebSocketUpgrade}}, http::{header, HeaderMap, HeaderValue, StatusCode}, response::IntoResponse, Json};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, time::Duration};
use crate::{models::{ai_chat::*, session_history::{SessionHistoryItem, SessionHistoryScanResult}}, services::{ai_chat_service as service, SettingsService}, web::{auth::{ClaimsFromRequest, verify_token}, error::ApiError, server::AppState}};

/// AI 会话 WS 单帧上限：用户消息与审批回包都远小于此值。此前的
/// `usize::MAX` 等于取消防护，恶意客户端可用超长帧耗尽内存。
const AI_WS_MAX_MESSAGE_SIZE: usize = 4 * 1024 * 1024;

fn service_error(error: String) -> ApiError {
    if error == "AI 会话不存在" || error.starts_with("AI 会话不存在") { ApiError::NotFound(error) }
    else if error.contains("正在") { ApiError::Conflict(error) }
    else { ApiError::BadRequest(error) }
}
async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<Json<T>, ApiError> {
    tokio::task::spawn_blocking(job).await.map_err(|e| ApiError::Internal(e.to_string()))?.map(Json).map_err(service_error)
}
/// 以最具体的已登记项目决定可用 Agent，避免子项目禁用后仍继承父目录的权限。
pub(super) fn ensure_agent_project(path: &str, agent: &str) -> Result<String, ApiError> {
    let real = super::canonical_path(path)?;
    let scope_key = super::normalize_scope_key(&real.to_string_lossy());
    if scope_key.is_empty() {
        return Err(ApiError::Forbidden("路径不能为空".to_string()));
    }
    let project_path = crate::services::PathService::normalize_child_process_path_str(&real.to_string_lossy());
    let projects = crate::commands::profile::get_projects().map_err(ApiError::Internal)?;
    let project = projects.iter().filter_map(|project| {
        super::canonical_path(&project.path)
            .ok()
            .map(|p| (super::normalize_scope_key(&p.to_string_lossy()), project))
    }).filter(|(key, _)| !key.is_empty() && (scope_key == *key || scope_key.starts_with(&format!("{key}/"))))
        .max_by_key(|(key, _)| key.len());
    let Some((_, project)) = project else {
        return Err(ApiError::Forbidden(
            "该路径不在已登记的项目目录内，请先在项目管理中登记目录".to_string(),
        ));
    };
    if !std::path::Path::new(&project_path).is_dir() { return Err(ApiError::BadRequest("项目目录不可访问".into())); }
    let enabled = match agent {
        "claude" => project.enabled_agents.claude,
        "codex" => project.enabled_agents.codex,
        "antigravity" => project.enabled_agents.antigravity,
        _ => false,
    };
    if !enabled { return Err(ApiError::Forbidden("该项目未启用所选 Agent，请先在服务端配置并刷新工作台".into())); }
    Ok(project_path)
}
pub async fn catalog(_claims: ClaimsFromRequest) -> Result<Json<AiCatalog>, ApiError> {
    blocking(crate::services::ai_catalog_service::catalog).await
}
fn sessions_etag(sessions: &[AiSession], compact: bool) -> String {
    let mut keys: Vec<(&str, u64, bool)> = sessions
        .iter()
        .map(|s| (s.id.as_str(), s.revision, s.desktop_open))
        .collect();
    keys.sort_unstable_by_key(|(id, _, _)| *id);
    let mut hash: u64 = 0xcbf29ce484222325;
    let mix = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= u64::from(b);
            *h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(&mut hash, if compact { b"1" } else { b"0" });
    for (id, rev, desktop_open) in keys {
        mix(&mut hash, id.as_bytes());
        mix(&mut hash, &rev.to_le_bytes());
        mix(&mut hash, &[u8::from(desktop_open)]);
    }
    format!("\"{:016x}\"", hash)
}

pub async fn list(
    claims: ClaimsFromRequest,
    Query(query): Query<SessionQuery>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, ApiError> {
    let compact = query.compact;
    let sessions = tokio::task::spawn_blocking(move || {
        let mut items = service::list(&claims.0.sub)?;
        if compact {
            for item in &mut items {
                item.trim_notification_payload();
            }
        }
        Ok::<_, String>(items)
    })
    .await
    .map_err(|e| ApiError::Internal(e.to_string()))?
    .map_err(service_error)?;
    let etag = sessions_etag(&sessions, compact);
    let etag_val = HeaderValue::from_str(&etag).unwrap_or_else(|_| HeaderValue::from_static("\"0\""));
    if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag_val)]).into_response());
    }
    Ok((StatusCode::OK, [(header::ETAG, etag_val)], Json(sessions)).into_response())
}
pub async fn create(claims: ClaimsFromRequest, Json(mut input): Json<CreateAiSession>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        // 恢复历史会话时以历史会话所在项目为准，请求携带的项目路径仅用于初始选择。
        if input.resume_session_id.as_deref().is_some_and(|id| !id.trim().is_empty()) {
            let page = service::replay_page(&input.provider, input.resume_session_id.as_deref().unwrap_or(""), 0, 1).map_err(service_error)?;
            input.project_path = page.project_dir;
        }
        input.project_path = ensure_agent_project(&input.project_path, &input.provider)?;
        service::create(&claims.0.sub, input).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub project_dir: Option<String>,
    #[serde(default)]
    pub include_archived: bool,
}

/// App 端按项目 + Agent 浏览 CLI 历史会话（与 PC 端共享同一 SQLite 索引）。
pub async fn history(_claims: ClaimsFromRequest, Query(q): Query<HistoryQuery>) -> Result<Json<Vec<SessionHistoryItem>>, ApiError> {
    blocking(move || service::list_history(&q.agent, q.include_archived, q.project_dir.as_deref())).await
}

/// 展开历史列表前的增量索引：本批同步返回，剩余由后台补齐（与 PC 端历史面板一致）。
pub async fn history_rescan(State(state): State<AppState>, _claims: ClaimsFromRequest, Query(q): Query<HistoryQuery>) -> Result<Json<SessionHistoryScanResult>, ApiError> {
    let app = state.app_handle.clone();
    blocking(move || service::rescan_history(&app, &q.agent)).await
}
pub async fn resume_codex_history(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<ResumeCodexHistory>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        uuid::Uuid::parse_str(&id).map_err(|_| ApiError::BadRequest("Codex 历史会话标识无效".into()))?;
        let history = crate::services::codex_history_service::get_replay(&id, 0, usize::MAX).map_err(service_error)?;
        let project_path = ensure_agent_project(&history.project_dir, "codex")?;
        service::resume_codex_history(&claims.0.sub, &id, project_path, input, history).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
/// 新手机显式选择精简确认；未携带参数的旧客户端仍收到完整会话。
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionQuery {
    compact: bool,
    after_revision: Option<u64>,
}

// 无更新返回 null；旧客户端不带版本号时仍直接收到完整会话。
pub async fn get(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<SessionQuery>) -> Result<Json<Option<AiSession>>, ApiError> {
    blocking(move || service::get_if_changed(&id, &claims.0.sub, query.after_revision)).await
}
pub async fn send(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<SessionQuery>, Json(input): Json<SendAiMessage>) -> Result<Json<SendAiMessageResult>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        ensure_agent_project(&session.project_path, &session.provider)?;
        if let Some(ref target) = input.target_handoff {
            ensure_agent_project(&session.project_path, &target.agent)?;
        }
        for sel in &input.agent_selections {
            ensure_agent_project(&session.project_path, &sel.agent)?;
        }
        service::send_result(&id, &claims.0.sub, input, query.compact).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
/// 排队插话确认不必再次复制与下载整段正文。
pub async fn flush(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<SessionQuery>, Json(input): Json<FlushAiQueue>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::flush(&id, &claims.0.sub, input.request_id.as_deref()).map_err(service_error)?;
        let snapshot = if query.compact { service::metadata(&id, &claims.0.sub) } else { service::get(&id, &claims.0.sub) };
        snapshot.map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn flush_all(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<SessionQuery>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::flush_all_response(&id, &claims.0.sub, query.compact).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn update_pending_input(
    claims: ClaimsFromRequest, Path((id, request_id)): Path<(String, String)>, Json(input): Json<UpdateAiPendingInput>,
) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::update_pending_input(&id, &claims.0.sub, &request_id, input.text).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn delete_pending_input(
    claims: ClaimsFromRequest, Path((id, request_id)): Path<(String, String)>, Query(query): Query<SessionQuery>,
) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::delete_pending_input_response(&id, &claims.0.sub, &request_id, query.compact)
            .map(Json)
            .map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn stop(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<SessionQuery>) -> Result<Json<Option<AiSession>>, ApiError> {
    blocking(move || {
        service::stop(&id, &claims.0.sub)?;
        if query.compact { service::metadata(&id, &claims.0.sub).map(Some) } else { Ok(None) }
    }).await
}
/// 强制结束保持旧客户端全文响应，新手机只取终止状态。
pub async fn force_stop(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<SessionQuery>) -> Result<Json<AiSession>, ApiError> {
    blocking(move || service::force_stop_response(&id, &claims.0.sub, query.compact)).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAiModel {
    pub provider_id: String,
    pub model: String,
}

/// 空闲时切换供应商与模型：常驻进程退出或热切，下一条消息以新配置续接。
pub async fn switch_model(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<SwitchAiModel>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        ensure_agent_project(&session.project_path, &session.provider)?;
        service::switch_model(&id, &claims.0.sub, &input.provider_id, &input.model).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
/// Android / Web 直接调用的跨引擎交接（与桌面 `ai_session_handoff` 行为一致）。
pub async fn handoff(claims: ClaimsFromRequest, Path(id): Path<String>, Json(target): Json<TurnHandoffTarget>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        ensure_agent_project(&session.project_path, &target.agent)?;
        service::handoff_provider(&id, &claims.0.sub, &target.agent, target.provider_id.as_deref().unwrap_or(""), target.model.as_deref().unwrap_or(""))
            .map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
/// Worktree 子会话相对基线分支的 Diff。
pub async fn worktree_diff(claims: ClaimsFromRequest, Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::worktree_diff_detail(&id, &claims.0.sub).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
/// 将 Worktree 子会话分支一键合并回主仓库基线分支。
pub async fn worktree_merge(claims: ClaimsFromRequest, Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::merge_worktree_into_origin(&id, &claims.0.sub)
            .map(|message| json!({ "message": message })).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub(super) fn dispatch_options(id: &str, owner: &str, provider_id: &str, model: &str) -> Result<Vec<AiConfigOption>, ApiError> {
    let session = service::metadata(id, owner).map_err(service_error)?;
    ensure_agent_project(&session.project_path, "antigravity")?;
    service::dispatch_config_options(id, owner, provider_id, model).map_err(service_error)
}

pub async fn dispatch_config_options(claims: ClaimsFromRequest, Path(id): Path<String>, Query(query): Query<HashMap<String, String>>) -> Result<Json<Vec<AiConfigOption>>, ApiError> {
    let provider_id = query.get("providerId").cloned().unwrap_or_default();
    let model = query.get("model").cloned().unwrap_or_default();
    tokio::task::spawn_blocking(move || dispatch_options(&id, &claims.0.sub, &provider_id, &model))
        .await.map_err(|e| ApiError::Internal(e.to_string()))?.map(Json)
}

/// ACP 会话动态配置热切换（模型、模式、推理强度等）。
pub async fn set_config_option(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<SetAiConfigOption>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::set_config_option(&id, &claims.0.sub, &input.config_id, &input.value)
            .map(Json)
            .map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn set_plan_mode(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<SetAiPlanMode>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::set_plan_mode(&id, &claims.0.sub, input.enabled)
            .map(Json)
            .map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn run_command(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<AiSessionCommand>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::run_command(&id, &claims.0.sub, &input.command).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn rewind(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<RewindAiSession>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::rewind(&id, &claims.0.sub, &input.message_id, input.revert_files).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn fork(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<ForkAiSession>) -> Result<Json<AiSession>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::fork(&id, &claims.0.sub, &input.up_to_message_id).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn answer(claims: ClaimsFromRequest, Path(id): Path<String>, Json(input): Json<AnswerAiApproval>) -> Result<Json<()>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        super::ensure_project_scope(&session.project_path)?;
        service::answer(&id, &claims.0.sub, input).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
pub async fn delete(claims: ClaimsFromRequest, Path(id): Path<String>) -> Result<Json<()>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let session = service::metadata(&id, &claims.0.sub).map_err(service_error)?;
        if session.worktree.is_some() {
            super::ensure_project_scope(&session.project_path)?;
        }
        service::delete(&id, &claims.0.sub).map(Json).map_err(service_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
const AI_WS_SEND_TIMEOUT: Duration = Duration::from_secs(30);
const AI_WS_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(60);

pub async fn socket(ws: WebSocketUpgrade, State(state): State<AppState>, Path(id): Path<String>, Query(params): Query<HashMap<String, String>>) -> Result<impl IntoResponse, ApiError> {
    let token = params.get("token").cloned().ok_or_else(|| ApiError::Unauthorized("请先登录".into()))?;
    let claims = verify_token(&token, &state.jwt_secret).map_err(|_| ApiError::Unauthorized("登录已过期，请重新登录".into()))?;
    let owner = claims.sub;
    let slot = crate::web::ws::WsConnectionSlot::acquire().ok_or_else(|| ApiError::TooManyRequests {
        message: "连接数已达上限，请稍后重试".to_string(),
        retry_after_secs: 5,
    })?;
    let after_revision: Option<u64> = params.get("afterRevision").and_then(|v| v.parse().ok());
    let send_text_heartbeat = params.get("heartbeat").is_some_and(|v| v == "1" || v == "true");
    let normalized_id = uuid::Uuid::parse_str(&id).map(|u| u.to_string()).unwrap_or(id);
    // 先订阅变化通道再取初始快照，消除快照与订阅窗口之间的丢帧竞态。
    let mut session_changes = service::subscribe_session_changes(&normalized_id);
    let initial = { let id = normalized_id.clone(); let owner = owner.clone(); blocking(move || service::get(&id, &owner)).await?.0 };
    let id = initial.id.clone();
    Ok(ws.max_message_size(AI_WS_MAX_MESSAGE_SIZE).max_frame_size(AI_WS_MAX_MESSAGE_SIZE).on_upgrade(move |socket| async move {
        let _slot = slot;
        let (mut sender, mut receiver) = socket.split();
        let send_updates = async {
            let mut revision = initial.revision;
            let mut previous: HashMap<String, service::MessageFingerprint> = initial
                .messages
                .iter()
                .map(|m| (m.id.clone(), service::message_fingerprint(m)))
                .collect();
            // 客户端重连携带已缓存版本号且服务端无新变更时，跳过整段历史重传。
            let first = if after_revision.is_some_and(|rev| rev >= initial.revision) {
                json!({"type":"unchanged","revision":initial.revision}).to_string()
            } else {
                json!({"type":"session","session":initial}).to_string()
            };
            if !matches!(tokio::time::timeout(AI_WS_SEND_TIMEOUT, sender.send(Message::Text(first.into()))).await, Ok(Ok(()))) { return; }
            // 服务端每次真实更新会唤醒这里，避免每 300ms 克隆完整会话做无变化轮询。
            // 10 秒检查兼顾应用层心跳与事件丢失兜底，避免客户端误判超时触发 HTTP 补拉。
            let mut fallback = tokio::time::interval(Duration::from_secs(if send_text_heartbeat { 10 } else { 20 }));
            fallback.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut heartbeat = tokio::time::Instant::now();
            loop {
                tokio::select! {
                    changed = session_changes.changed() => {
                        if changed.is_err() { break; }
                    }
                    _ = fallback.tick() => {}
                }
                if heartbeat.elapsed() >= Duration::from_secs(10) {
                    if !matches!(tokio::time::timeout(AI_WS_SEND_TIMEOUT, sender.send(Message::Ping(Vec::new().into()))).await, Ok(Ok(()))) { break; }
                    if send_text_heartbeat {
                        if !matches!(tokio::time::timeout(AI_WS_SEND_TIMEOUT, sender.send(Message::Text(r#"{"type":"heartbeat"}"#.into()))).await, Ok(Ok(()))) { break; }
                    }
                    heartbeat = tokio::time::Instant::now();
                }
                // 读取 revision 与完整快照放在同一个阻塞任务中，避免“读到新版本、随后读取旧快照”
                // 导致版本号前进却漏掉这次内容更新的竞态。无变化时只读取 revision，不克隆正文。
                let current = { let id = id.clone(); let owner = owner.clone(); tokio::task::spawn_blocking(move || {
                    let latest = service::revision(&id, &owner)?;
                    if latest <= revision { return Ok(None); }
                    service::get(&id, &owner).map(Some)
                }).await };
                let session = match current {
                    Ok(Ok(Some(session))) => session,
                    Ok(Ok(None)) => continue,
                    _ => break,
                };
                revision = session.revision;
                // 首帧完整恢复，后续仅推送发生变化的消息，避免每段回复都重传全部历史。
                let (changed, removed) = service::message_delta(&session.messages, &mut previous);
                let mut metadata = session; metadata.messages.clear();
                // 实时帧只带子代理摘要预览，完整快照仍由首帧 / GET 提供。
                metadata.trim_realtime_payload();
                let body = json!({"type":"update","session":metadata,"messages":changed,"removedMessageIds":removed}).to_string();
                if !matches!(tokio::time::timeout(AI_WS_SEND_TIMEOUT, sender.send(Message::Text(body.into()))).await, Ok(Ok(()))) { break; }
            }
        };
        // 独立读取、心跳存活超时与复核鉴权，防止半开移动连接长期占用全局 WsConnectionSlot。
        let watch_connection = async {
            let mut interval = tokio::time::interval(Duration::from_secs(10));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_activity = tokio::time::Instant::now();
            loop {
                tokio::select! {
                    message = receiver.next() => match message {
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        Some(Ok(_)) => { last_activity = tokio::time::Instant::now(); },
                    },
                    _ = interval.tick() => {
                        if last_activity.elapsed() > AI_WS_HEARTBEAT_TIMEOUT { break; }
                        if verify_token(&token, &state.jwt_secret).is_err() || !SettingsService::get_settings().web_api_enabled { break; }
                    }
                }
            }
        };
        tokio::select! {
            _ = send_updates => {},
            _ = watch_connection => {},
        }
    }))
}

// 通知连接只承载短摘要，发送卡住或客户端不再响应心跳时及时回收。
// 与不设固定时限的对话正文流分开，避免大量失效后台连接长期驻留服务端。
const NOTIFICATION_SEND_TIMEOUT: Duration = Duration::from_secs(15);
const NOTIFICATION_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(45);

async fn send_notification_frame(
    sender: &mut futures_util::stream::SplitSink<axum::extract::ws::WebSocket, Message>,
    message: Message,
) -> bool {
    matches!(tokio::time::timeout(NOTIFICATION_SEND_TIMEOUT, sender.send(message)).await, Ok(Ok(())))
}

/// 账号级通知连接独立于对话页面，持续发现空闲会话、跨端新任务与待处理决策。
pub async fn notifications_socket(ws: WebSocketUpgrade, State(state): State<AppState>, Query(params): Query<HashMap<String, String>>) -> Result<impl IntoResponse, ApiError> {
    let token = params.get("token").cloned().ok_or_else(|| ApiError::Unauthorized("请先登录".into()))?;
    let claims = verify_token(&token, &state.jwt_secret).map_err(|_| ApiError::Unauthorized("登录已过期，请重新登录".into()))?;
    let owner = claims.sub;
    let slot = crate::web::ws::WsConnectionSlot::acquire().ok_or_else(|| ApiError::TooManyRequests {
        message: "连接数已达上限，请稍后重试".to_string(),
        retry_after_secs: 5,
    })?;
    let delta_mode = params.get("delta").is_some_and(|v| v == "1" || v == "true");
    // 先订阅列表变更通道再拉取首帧快照，避免快照与订阅之间的窗口期变更丢失。
    let mut list_changes = service::subscribe_list_changes(&owner);
    let _ = list_changes.borrow_and_update();
    let initial = {
        let owner = owner.clone();
        blocking(move || {
            let mut items = service::list(&owner)?;
            for item in &mut items {
                item.trim_notification_payload();
            }
            Ok(items)
        })
        .await?
        .0
    };
    Ok(ws.max_message_size(AI_WS_MAX_MESSAGE_SIZE).max_frame_size(AI_WS_MAX_MESSAGE_SIZE).on_upgrade(move |socket| async move {
        let _slot = slot;
        let (mut sender, mut receiver) = socket.split();
        let send_updates = async {
            let mut previous: HashMap<String, (u64, bool)> =
                initial.iter().map(|s| (s.id.clone(), (s.revision, s.desktop_open))).collect();
            let mut cached_sessions = initial;
            if !send_notification_frame(&mut sender, Message::Text(json!({"type":"sessions","sessions":&cached_sessions}).to_string().into())).await { return; }
            // 新客户端（delta=1）每 10 秒仅发 20 字节心跳，空闲期零扫描磁盘；
            // 旧客户端仍需 sessions 帧续命（35 秒超时），放宽到 25 秒并复用缓存元数据。
            let heartbeat_interval = Duration::from_secs(if delta_mode { 10 } else { 25 });
            let mut heartbeat_timer = tokio::time::interval_at(tokio::time::Instant::now() + heartbeat_interval, heartbeat_interval);
            heartbeat_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_scan = tokio::time::Instant::now();
            let min_scan_gap = Duration::from_millis(800);
            loop {
                let mut changed_event = false;
                let mut heartbeat_due = false;
                tokio::select! {
                    res = list_changes.changed() => {
                        if res.is_err() { break; }
                        changed_event = true;
                    }
                    _ = heartbeat_timer.tick() => {
                        heartbeat_due = true;
                    }
                }
                if heartbeat_due && !send_notification_frame(&mut sender, Message::Ping(Vec::new().into())).await { break; }
                if changed_event {
                    let elapsed = last_scan.elapsed();
                    if elapsed < min_scan_gap {
                        tokio::time::sleep(min_scan_gap - elapsed).await;
                    }
                    let _ = list_changes.borrow_and_update();
                    last_scan = tokio::time::Instant::now();
                    let current = {
                        let owner = owner.clone();
                        tokio::task::spawn_blocking(move || {
                            let mut items = service::list(&owner)?;
                            for item in &mut items {
                                item.trim_notification_payload();
                            }
                            Ok::<_, String>(items)
                        })
                        .await
                    };
                    let Ok(Ok(sessions)) = current else { break; };
                    // 桌面端开关会话标签也会改变「已打开」列表，必须纳入版本比较。
                    let versions: HashMap<String, (u64, bool)> =
                        sessions.iter().map(|s| (s.id.clone(), (s.revision, s.desktop_open))).collect();
                    if versions != previous {
                        let payload = if delta_mode {
                            let changed: Vec<&AiSession> = sessions
                                .iter()
                                .filter(|s| previous.get(&s.id) != Some(&(s.revision, s.desktop_open)))
                                .collect();
                            let removed_ids: Vec<&String> = previous
                                .keys()
                                .filter(|id| !versions.contains_key(*id))
                                .collect();
                            json!({"type":"delta","sessions":changed,"removedIds":removed_ids}).to_string()
                        } else {
                            json!({"type":"sessions","sessions":&sessions}).to_string()
                        };
                        if !send_notification_frame(&mut sender, Message::Text(payload.into())).await { break; }
                        previous = versions;
                        cached_sessions = sessions;
                    }
                } else if heartbeat_due {
                    let payload = if delta_mode {
                        r#"{"type":"heartbeat"}"#.to_string()
                    } else {
                        json!({"type":"sessions","sessions":&cached_sessions}).to_string()
                    };
                    if !send_notification_frame(&mut sender, Message::Text(payload.into())).await { break; }
                }
            }
        };
        let watch_connection = async {
            let mut interval = tokio::time::interval(Duration::from_secs(10));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let deadline = tokio::time::sleep(NOTIFICATION_HEARTBEAT_TIMEOUT);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    _ = &mut deadline => break,
                    message = receiver.next() => match message {
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        Some(Ok(_)) => deadline.as_mut().reset(tokio::time::Instant::now() + NOTIFICATION_HEARTBEAT_TIMEOUT),
                    },
                    _ = interval.tick() => {
                        if verify_token(&token, &state.jwt_secret).is_err() || !SettingsService::get_settings().web_api_enabled { break; }
                    }
                }
            }
        };
        tokio::select! { _ = send_updates => {}, _ = watch_connection => {} }
    }))
}

// ---------- 多 Agent 持久编排 REST（与 Tauri 命令共享服务实现，按 owner 与项目范围校验） ----------

fn orch_http_error(error: crate::services::orchestration_service::OrchError) -> ApiError {
    use crate::web::error::ApiError;
    match error.code.as_str() {
        "orchestration_unavailable" | "orchestration_not_found" | "gate_not_found" | "task_not_found" | "attempt_not_found" | "worktree_not_found" => {
            ApiError::NotFound(error.message)
        }
        "gate_already_decided" | "gate_stale_revision" | "gate_superseded" | "plan_revision_conflict" | "stale_attempt"
        | "attempt_still_active" | "attempt_status_unknown" | "task_not_ready" | "task_not_retryable"
        | "task_not_cancellable" | "gate_not_ready" | "delivery_stale" | "target_selection_locked" => {
            ApiError::Conflict(error.message)
        }
        _ => ApiError::BadRequest(format!("{}:{}", error.code, error.message)),
    }
}

/// 浏览器收件箱按已登记项目范围过滤（桌面端本地不受此限）。
pub(super) fn filter_inbox_by_scope(
    owner: &str,
    mut snapshot: crate::models::orchestration::InboxSnapshot,
) -> Result<crate::models::orchestration::InboxSnapshot, ApiError> {
    snapshot.items.retain(|item| super::ensure_project_scope(&item.project_path).is_ok());
    let allowed_ids: std::collections::HashSet<String> = snapshot.items.iter()
        .filter_map(|item| item.orchestration_id.clone()).collect();
    snapshot.receipts.retain(|receipt| {
        if allowed_ids.contains(&receipt.orchestration_id) { return true; }
        crate::services::orchestration_service::orchestration_project_path(owner, &receipt.orchestration_id)
            .is_some_and(|path| super::ensure_project_scope(&path).is_ok())
    });
    Ok(snapshot)
}

pub async fn orchestration_get(
    claims: ClaimsFromRequest,
    Path(id): Path<String>,
) -> Result<Json<crate::models::orchestration::Orchestration>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let orch = crate::services::orchestration_service::get_orchestration(&claims.0.sub, &id).map_err(orch_http_error)?;
        super::ensure_project_scope(&orch.project_path)?;
        Ok(Json(orch))
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}

pub async fn orchestration_gate_answer(
    claims: ClaimsFromRequest,
    Path((id, gate_id)): Path<(String, String)>,
    Json(input): Json<crate::models::orchestration::GateAnswerRequest>,
) -> Result<Json<crate::models::orchestration::GateAnswerResult>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let owner = claims.0.sub;
        let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_http_error)?;
        super::ensure_project_scope(&orch.project_path)?;
        let mut input = input;
        if input.client.as_deref().unwrap_or("").trim().is_empty() {
            input.client = Some("web".into());
        }
        crate::services::orchestration_service::answer_gate(&owner, &id, &gate_id, input)
            .map(Json).map_err(orch_http_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}

pub async fn orchestration_task_retry(
    claims: ClaimsFromRequest,
    Path((id, task_id)): Path<(String, String)>,
    Json(input): Json<crate::models::orchestration::TaskRetryRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let owner = claims.0.sub;
        let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_http_error)?;
        super::ensure_project_scope(&orch.project_path)?;
        let mut input = input;
        if input.client.as_deref().unwrap_or("").trim().is_empty() {
            input.client = Some("web".into());
        }
        let outcome = crate::services::orchestration_service::retry_task(&owner, &id, &task_id, input).map_err(orch_http_error)?;
        Ok(Json(json!({
            "orchestration": outcome.orchestration,
            "attempt": outcome.attempt,
            "taskId": outcome.task_id,
            "taskKey": outcome.task_key,
            "deduplicated": outcome.deduplicated,
        })))
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}

pub async fn orchestration_task_cancel(
    claims: ClaimsFromRequest,
    Path((id, task_id)): Path<(String, String)>,
    Json(input): Json<crate::models::orchestration::TaskCancelRequest>,
) -> Result<Json<crate::models::orchestration::Orchestration>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let owner = claims.0.sub;
        let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_http_error)?;
        super::ensure_project_scope(&orch.project_path)?;
        let mut input = input;
        if input.client.as_deref().unwrap_or("").trim().is_empty() {
            input.client = Some("web".into());
        }
        crate::services::orchestration_service::cancel_task(&owner, &id, &task_id, input)
            .map(Json).map_err(orch_http_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}

pub async fn orchestration_inbox(
    claims: ClaimsFromRequest,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<crate::models::orchestration::InboxSnapshot>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let owner = claims.0.sub;
        let project = params.get("projectPath").map(String::as_str);
        let status = params.get("status").map(String::as_str);
        let snapshot = crate::services::orchestration_service::inbox_snapshot(&owner, project, status).map_err(orch_http_error)?;
        filter_inbox_by_scope(&owner, snapshot).map(Json)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}

pub async fn orchestration_worktree_cleanup(
    claims: ClaimsFromRequest,
    Path((id, worktree_id)): Path<(String, String)>,
) -> Result<Json<crate::models::orchestration::WorktreeCleanupResult>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let owner = claims.0.sub;
        let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_http_error)?;
        super::ensure_project_scope(&orch.project_path)?;
        crate::services::orchestration_service::cleanup_worktree(&owner, &id, &worktree_id)
            .map(Json).map_err(orch_http_error)
    }).await.map_err(|e| ApiError::Internal(e.to_string()))?
}
