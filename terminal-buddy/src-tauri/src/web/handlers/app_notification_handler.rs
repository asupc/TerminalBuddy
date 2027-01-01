//! App 服务端任务通知：完成 / 失败事件实时推送，待决策事件支持快照补发与回答。
use axum::extract::{
    ws::{Message, WebSocket, WebSocketUpgrade},
    Path, Query, State,
};
use axum::response::IntoResponse;
use axum::Json;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::broadcast;

use crate::models::{TerminalAccessError, TerminalAction, TerminalActor};
use crate::runtime::Manager;
use crate::services::{
    app_notification_service::{AppNotificationEvent, AppNotificationService},
    ClaudeHookService, SettingsService,
};
use crate::web::{
    auth::{verify_token, ClaimsFromRequest},
    error::ApiError,
    server::AppState,
    ws::WsConnectionSlot,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerDecisionRequest {
    #[serde(default)]
    pub answers: HashMap<String, String>,
}

/// 事件可见性（服务端 fail closed）：编排事件必须同时满足
/// 1) 服务端记录的 owner 与连接登录账号一致；2) 项目路径存在且在已登记项目范围内；
/// 3) 缺少内部可见性字段一律拒绝。旧终端/定时任务事件保持原授权语义。
fn event_visible_for_viewer(
    event: &AppNotificationEvent,
    viewer_owner: &str,
    terminal_allowed: impl Fn(&str) -> bool,
) -> bool {
    event_visible_with_scope(event, viewer_owner, terminal_allowed, |project| {
        crate::web::handlers::ensure_project_scope(project).is_ok()
    })
}

fn event_visible_with_scope(
    event: &AppNotificationEvent,
    viewer_owner: &str,
    terminal_allowed: impl Fn(&str) -> bool,
    project_allowed: impl Fn(&str) -> bool,
) -> bool {
    if event.owner.is_some() || event.kind.starts_with("orchestration_") {
        let Some(owner) = event.owner.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        if viewer_owner.trim().is_empty() || owner != viewer_owner.trim() {
            return false;
        }
        let Some(project) = event.project_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        return project_allowed(project);
    }
    if event.kind.starts_with("scheduled_") {
        return true;
    }
    if event.terminal_id.trim().is_empty() {
        return false;
    }
    terminal_allowed(&event.terminal_id)
}

fn is_event_visible_to_web(app: &crate::runtime::AppHandle, event: &AppNotificationEvent, viewer_owner: &str) -> bool {
    event_visible_for_viewer(event, viewer_owner, |terminal_id| {
        app.state::<crate::commands::TerminalService>()
            .authorize(terminal_id, TerminalActor::Web, TerminalAction::View)
            .is_ok()
    })
}

fn pending_decisions_for_web(app: &crate::runtime::AppHandle, viewer_owner: &str) -> Vec<AppNotificationEvent> {
    AppNotificationService::pending_decisions()
        .into_iter()
        .filter(|event| is_event_visible_to_web(app, event, viewer_owner))
        .collect()
}

/// App 重连后主动拉取仍未处理的决策，作为 WebSocket 快照之外的补偿入口。
pub async fn list(
    State(state): State<AppState>,
    claims: ClaimsFromRequest,
) -> Json<Vec<AppNotificationEvent>> {
    Json(pending_decisions_for_web(&state.app_handle, &claims.0.sub))
}

/// 回答 Claude 终端决策。答案按原始问题文本索引，全部回答后回填 CLI。
pub async fn answer(
    State(state): State<AppState>,
    _claims: ClaimsFromRequest,
    Path(decision_id): Path<String>,
    Json(input): Json<AnswerDecisionRequest>,
) -> Result<Json<Value>, ApiError> {
    let decision = ClaudeHookService::list_pending_decisions()
        .into_iter()
        .find(|d| d.decision_id == decision_id)
        .ok_or_else(|| ApiError::NotFound("决策已失效或不存在".to_string()))?;
    state
        .app_handle
        .state::<crate::commands::TerminalService>()
        .authorize(&decision.terminal_id, TerminalActor::Web, TerminalAction::Input)
        .map_err(|error| match error {
            TerminalAccessError::NotFound => ApiError::NotFound(error.to_string()),
            TerminalAccessError::Denied { .. } => ApiError::Forbidden(error.to_string()),
        })?;
    ClaudeHookService::answer_all(&decision_id, input.answers).map_err(|error| {
        if error.contains("失效") || error.contains("不存在") {
            ApiError::NotFound(error)
        } else {
            ApiError::BadRequest(error)
        }
    })?;
    Ok(Json(json!({ "success": true })))
}

/// 慢客户端或失效连接不能长期占用发送任务；超时后由外层回收。
async fn send_frame(
    sender: &mut SplitSink<WebSocket, Message>,
    message: Message,
) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(15), sender.send(message)).await,
        Ok(Ok(()))
    )
}

/// 账号级通知连接：先发当前待决策快照，再持续推送完成 / 失败 / 决策事件。
pub async fn socket(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<impl IntoResponse, ApiError> {
    let token = params
        .get("token")
        .cloned()
        .ok_or_else(|| ApiError::Unauthorized("请先登录".into()))?;
    let claims = verify_token(&token, &state.jwt_secret)
        .map_err(|_| ApiError::Unauthorized("登录已过期，请重新登录".into()))?;
    let viewer_owner = claims.sub;
    let slot = WsConnectionSlot::acquire().ok_or_else(|| ApiError::TooManyRequests {
        message: "连接数已达上限，请稍后重试".to_string(),
        retry_after_secs: 5,
    })?;
    let jwt_secret = state.jwt_secret.clone();
    let app_handle = state.app_handle.clone();
    Ok(ws
        .max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .on_upgrade(move |socket| async move {
            let _slot = slot;
            let (mut sender, mut receiver) = socket.split();
            let mut events = AppNotificationService::subscribe();
            let snapshot = pending_decisions_for_web(&app_handle, &viewer_owner);
            if !send_frame(
                &mut sender,
                Message::Text(json!({"type":"snapshot","decisions":snapshot}).to_string().into()),
            )
            .await
            {
                return;
            }
            let mut heartbeat = tokio::time::interval(Duration::from_secs(10));
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = heartbeat.tick() => {
                        if verify_token(&token, &jwt_secret).is_err()
                            || !SettingsService::get_settings().web_api_enabled
                        {
                            break;
                        }
                        // 文本心跳同时用于客户端判断接收链路仍存活；Ping 负责传输层保活。
                        if !send_frame(&mut sender, Message::Text(json!({"type":"heartbeat"}).to_string().into())).await
                            || !send_frame(&mut sender, Message::Ping(Vec::new().into())).await
                        {
                            break;
                        }
                    }
                    message = receiver.next() => match message {
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        _ => {},
                    },
                    event = events.recv() => match event {
                        Ok(event) => {
                            if !is_event_visible_to_web(&app_handle, &event, &viewer_owner) {
                                continue;
                            }
                            if !send_frame(&mut sender, Message::Text(
                                json!({"type":"event","event":event}).to_string().into(),
                            )).await {
                                break;
                            }
                        }
                        // 慢客户端落后时用最新待决策快照重新对齐，不中断连接。
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let snapshot = pending_decisions_for_web(&app_handle, &viewer_owner);
                            if !send_frame(&mut sender, Message::Text(
                                json!({"type":"snapshot","decisions":snapshot}).to_string().into(),
                            )).await {
                                break;
                            }
                        }
                        Err(_) => break,
                    },
                }
            }
        }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::PathService;
    use crate::services::app_notification_service::AppNotificationEvent;

    fn orchestration_event(owner: Option<&str>, project_path: Option<&str>) -> AppNotificationEvent {
        AppNotificationEvent {
            id: "orch:test:1".into(),
            kind: "orchestration_inbox".into(),
            terminal_id: String::new(),
            terminal_name: String::new(),
            provider: None,
            title: "编排待处理".into(),
            summary: "仅同账号同项目可见".into(),
            decision_id: None,
            questions: Vec::new(),
            expires_at: None,
            task_id: None,
            run_id: None,
            session_id: Some("child-session".into()),
            orchestration_id: Some("orch-test".into()),
            attempt_id: Some("att-test".into()),
            focus: Some("gate".into()),
            parent_session_id: Some("parent-session".into()),
            child_session_id: Some("child-session".into()),
            logical_task_id: Some("task-test".into()),
            gate_id: Some("gate-test".into()),
            delivery_id: None,
            receipt_id: Some("rcpt-test".into()),
            owner: owner.map(str::to_string),
            project_path: project_path.map(str::to_string),
            occurred_at: 1,
        }
    }

    fn with_fake_project<T>(f: impl FnOnce(&std::path::Path, &std::path::Path, &std::path::Path) -> T) -> T {
        let root = std::env::temp_dir().join(format!("tb-notify-filter-{}", uuid::Uuid::new_v4()));
        let data = root.join("data");
        let registered = root.join("fake-project-registered");
        let unregistered = root.join("fake-project-unregistered");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&registered).unwrap();
        std::fs::create_dir_all(&unregistered).unwrap();
        std::fs::write(
            data.join("projects.json"),
            json!([{ "name": "假项目", "path": PathService::normalize_child_process_path_str(&registered.to_string_lossy()) }]).to_string(),
        ).unwrap();
        PathService::set_test_data_dir(Some(data));
        let result = f(&registered, &unregistered, &root);
        PathService::set_test_data_dir(None);
        let _ = std::fs::remove_dir_all(&root);
        result
    }

    #[test]
    fn orchestration_notifications_fail_closed_by_owner_and_project_scope() {
        with_fake_project(|registered, unregistered, _| {
            let allowed = |project: &str| project == PathService::normalize_child_process_path_str(&registered.to_string_lossy());
            let registered_path = PathService::normalize_child_process_path_str(&registered.to_string_lossy());
            let unregistered_path = PathService::normalize_child_process_path_str(&unregistered.to_string_lossy());
            let panic_terminal = |_: &str| panic!("编排事件不得回落到终端授权判断");
            let ok_scope = |project: &str| {
                if project == registered_path { Ok(()) } else { Err(()) }
            };
            // 使用真实 ensure_project_scope 语义：仅 fake 已登记项目路径可放行。
            let real_scope = |project: &str| {
                let _ = allowed(project);
                crate::web::handlers::ensure_project_scope(project).is_ok()
            };
            let _ = ok_scope;

            let same_owner = orchestration_event(Some("fake-alice"), Some(&registered_path));
            assert!(event_visible_for_viewer(&same_owner, "fake-alice", panic_terminal), "同账号同已登记项目应可见");
            assert!(event_visible_with_scope(&same_owner, "fake-alice", panic_terminal, real_scope));
            assert!(!event_visible_for_viewer(&same_owner, "fake-bob", panic_terminal), "不同账号必须收不到他人编排事件/摘要");
            assert!(!event_visible_with_scope(&same_owner, "fake-bob", panic_terminal, real_scope));

            // 同账号但项目未登记/越权范围：不可见。
            let unregistered_ev = orchestration_event(Some("fake-alice"), Some(&unregistered_path));
            assert!(!event_visible_for_viewer(&unregistered_ev, "fake-alice", panic_terminal), "未登记项目范围必须拒绝");
            assert!(!event_visible_with_scope(&unregistered_ev, "fake-alice", panic_terminal, real_scope));

            // 缺少 owner / project_path 的编排事件一律 fail closed。
            let no_owner = orchestration_event(None, Some(&registered_path));
            assert!(!event_visible_for_viewer(&no_owner, "fake-alice", panic_terminal));
            let no_project = orchestration_event(Some("fake-alice"), None);
            assert!(!event_visible_for_viewer(&no_project, "fake-alice", panic_terminal));
            let empty_owner = orchestration_event(Some("  "), Some(&registered_path));
            assert!(!event_visible_for_viewer(&empty_owner, "fake-alice", panic_terminal));
            // 即使非 orchestration_ 前缀，只要带内部 owner 字段也按编排边界判断（未知事件 fail closed）。
            let mut disguised = orchestration_event(None, Some(&registered_path));
            disguised.kind = "completed".into();
            assert!(!event_visible_for_viewer(&disguised, "fake-alice", panic_terminal));

            // 内部过滤字段不序列化给客户端。
            let serialized = serde_json::to_value(&same_owner).unwrap();
            assert!(serialized.get("owner").is_none() && serialized.get("projectPath").is_none(), "{serialized}");
            assert_eq!(serialized["parentSessionId"], "parent-session");
            assert_eq!(serialized["childSessionId"], "child-session");
            assert_eq!(serialized["logicalTaskId"], "task-test");
            assert_eq!(serialized["gateId"], "gate-test");
            assert_eq!(serialized["receiptId"], "rcpt-test");
        });
    }

    #[test]
    fn legacy_terminal_events_keep_terminal_authorization_and_reject_empty_terminal() {
        let mut completed = orchestration_event(None, None);
        completed.kind = "completed".into();
        completed.orchestration_id = None;
        completed.terminal_id = "terminal-1".into();
        assert!(event_visible_for_viewer(&completed, "fake-alice", |id| id == "terminal-1"));
        assert!(!event_visible_for_viewer(&completed, "fake-alice", |_| false));
        completed.terminal_id.clear();
        assert!(!event_visible_for_viewer(&completed, "fake-alice", |_| true), "空终端 ID 的非定时事件 fail closed");
        let mut scheduled = orchestration_event(None, None);
        scheduled.kind = "scheduled_completed".into();
        scheduled.orchestration_id = None;
        scheduled.task_id = Some("scheduled-1".into());
        assert!(event_visible_for_viewer(&scheduled, "fake-alice", |_| false), "旧定时任务事件保持原语义");
    }
}
