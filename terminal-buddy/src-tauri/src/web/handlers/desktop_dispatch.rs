// 显式白名单：仅向已认证的个人服务账号开放下列业务命令。
use super::{argument, data, result};
use crate::{runtime::{AppHandle, Manager}, web::error::ApiError};
use crate::services::codex_auth::{self, LoginOwner};
use serde::Serialize;
use serde_json::Value;

/// 原生 AI 会话命令的阻塞任务包装：命令层返回的 `String` 错误统一映射为 400。
async fn run<T: Serialize + Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<Value, ApiError> {
    let value = crate::runtime::async_runtime::spawn_blocking(job).await
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    data(value.map_err(ApiError::BadRequest)?)
}

async fn run_api<T: Serialize + Send + 'static>(job: impl FnOnce() -> Result<T, ApiError> + Send + 'static) -> Result<Value, ApiError> {
    let value = crate::runtime::async_runtime::spawn_blocking(job).await
        .map_err(|e| ApiError::Internal(e.to_string()))??;
    data(value)
}

/// 编排结构化错误 → HTTP：冲突/围栏/过期返回 409，不存在返回 404，其余 400。
fn orch_error(error: crate::services::orchestration_service::OrchError) -> ApiError {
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

pub async fn dispatch(command: &str, args: Value, app: AppHandle, owner: &str) -> Result<Value, ApiError> {
    match command {
        // 原生 AI 会话：owner 取登录账号，项目范围在创建与发送时把关。
        "ai_session_list" => {
            let owner = owner.to_string();
            run(move || crate::services::ai_chat_service::list(&owner)).await
        }
        "ai_session_get" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run(move || crate::services::ai_chat_service::get(&id, &owner)).await
        }
        "ai_session_create" => {
            let owner = owner.to_string();
            let mut input: crate::models::ai_chat::CreateAiSession = argument(&args, "input")?;
            run_api(move || {
                // 恢复历史时项目以历史会话所在目录为准，与 REST 创建路径一致。
                if input.resume_session_id.as_deref().is_some_and(|id| !id.trim().is_empty()) {
                    let page = crate::services::ai_chat_service::replay_page(&input.provider,
                        input.resume_session_id.as_deref().unwrap_or(""), 0, 1).map_err(ApiError::BadRequest)?;
                    input.project_path = page.project_dir;
                }
                input.project_path = super::super::ai_chat_handler::ensure_agent_project(&input.project_path, &input.provider)?;
                crate::services::ai_chat_service::create(&owner, input).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_send" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let input: crate::models::ai_chat::SendAiMessage = argument(&args, "input")?;
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &session.provider)?;
                if let Some(ref target) = input.target_handoff {
                    super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &target.agent)?;
                }
                for sel in &input.agent_selections {
                    super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &sel.agent)?;
                }
                crate::services::ai_chat_service::send(&id, &owner, input).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_stop" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run(move || crate::services::ai_chat_service::stop(&id, &owner)).await
        }
        "ai_session_force_stop" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run(move || crate::services::ai_chat_service::force_stop(&id, &owner)).await
        }
        "ai_session_switch_model" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let (provider_id, model) = (argument::<String>(&args, "providerId")?, argument::<String>(&args, "model")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &session.provider)?;
                crate::services::ai_chat_service::switch_model(&id, &owner, &provider_id, &model).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_set_config_option" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let (config_id, value) = (argument::<String>(&args, "configId")?, argument::<String>(&args, "value")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::set_config_option(&id, &owner, &config_id, &value).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_dispatch_config_options" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let provider_id = argument::<String>(&args, "providerId")?;
            let model = args.get("model").and_then(Value::as_str).unwrap_or_default().to_owned();
            run_api(move || super::super::ai_chat_handler::dispatch_options(&id, &owner, &provider_id, &model)).await
        }
        "ai_session_probe_config_options" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let force = args.get("force").and_then(serde_json::Value::as_bool).unwrap_or(false);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &session.provider)?;
                crate::services::ai_chat_service::probe_config_options(&id, &owner, force).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_warmup" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &session.provider)?;
                crate::services::ai_chat_service::warmup(&id, &owner).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_release_process" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run(move || crate::services::ai_chat_service::release_process(&id, &owner)).await
        }
        "ai_session_set_plan_mode" => {
            let (owner, id, enabled) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<bool>(&args, "enabled")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::set_plan_mode(&id, &owner, enabled).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_set_permission_mode" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let mode = args.get("mode").and_then(Value::as_str).map(str::to_string);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::set_permission_mode(&id, &owner, mode).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_handoff" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let target_agent = argument::<String>(&args, "targetAgent")?;
            let provider_id = argument::<String>(&args, "providerId")?;
            let model = argument::<String>(&args, "model")?;
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                super::super::ai_chat_handler::ensure_agent_project(&session.project_path, &target_agent)?;
                crate::services::ai_chat_service::handoff_provider(&id, &owner, &target_agent, &provider_id, &model).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_worktree_diff" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::worktree_diff_detail(&id, &owner).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_worktree_merge" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::merge_worktree_into_origin(&id, &owner).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_command" => {
            let (owner, id, command) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "command")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::run_command(&id, &owner, &command).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_rewind" => {
            let (owner, id, message_id) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "messageId")?);
            let revert_files = args.get("revertFiles").and_then(Value::as_bool).unwrap_or(false);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::rewind(&id, &owner, &message_id, revert_files).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_fork" => {
            let (owner, id, up_to_message_id) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "upToMessageId")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::fork(&id, &owner, &up_to_message_id).map_err(ApiError::BadRequest)
            }).await
        }
        // 多 Agent 持久编排：项目范围按编排所属项目校验，所有端共享同一服务实现。
        "ai_orchestration_get" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run_api(move || {
                let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_error)?;
                crate::web::handlers::ensure_project_scope(&orch.project_path)?;
                Ok(orch)
            }).await
        }
        "ai_orchestration_gate_answer" => {
            let (owner, id, gate_id) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "gateId")?);
            let input: crate::models::orchestration::GateAnswerRequest = argument(&args, "input")?;
            run_api(move || {
                let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_error)?;
                crate::web::handlers::ensure_project_scope(&orch.project_path)?;
                crate::services::orchestration_service::answer_gate(&owner, &id, &gate_id, input).map_err(orch_error)
            }).await
        }
        "ai_orchestration_task_retry" => {
            let (owner, id, task_id) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "taskId")?);
            let input: crate::models::orchestration::TaskRetryRequest = argument(&args, "input")?;
            run_api(move || {
                let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_error)?;
                crate::web::handlers::ensure_project_scope(&orch.project_path)?;
                let outcome = crate::services::orchestration_service::retry_task(&owner, &id, &task_id, input).map_err(orch_error)?;
                Ok(serde_json::json!({
                    "orchestration": outcome.orchestration,
                    "attempt": outcome.attempt,
                    "taskId": outcome.task_id,
                    "taskKey": outcome.task_key,
                    "deduplicated": outcome.deduplicated,
                }))
            }).await
        }
        "ai_orchestration_task_cancel" => {
            let (owner, id, task_id) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "taskId")?);
            let input: crate::models::orchestration::TaskCancelRequest = argument(&args, "input")?;
            run_api(move || {
                let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_error)?;
                crate::web::handlers::ensure_project_scope(&orch.project_path)?;
                crate::services::orchestration_service::cancel_task(&owner, &id, &task_id, input).map_err(orch_error)
            }).await
        }
        "ai_orchestration_inbox" => {
            let owner = owner.to_string();
            let project_path: Option<String> = serde_json::from_value(args.get("projectPath").cloned().unwrap_or(Value::Null)).unwrap_or(None);
            let status: Option<String> = serde_json::from_value(args.get("status").cloned().unwrap_or(Value::Null)).unwrap_or(None);
            run_api(move || {
                let snapshot = crate::services::orchestration_service::inbox_snapshot(&owner, project_path.as_deref(), status.as_deref()).map_err(orch_error)?;
                super::super::ai_chat_handler::filter_inbox_by_scope(&owner, snapshot)
            }).await
        }
        "ai_orchestration_worktree_cleanup" => {
            let (owner, id, worktree_id) = (owner.to_string(), argument::<String>(&args, "id")?, argument::<String>(&args, "worktreeId")?);
            run_api(move || {
                let orch = crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(orch_error)?;
                crate::web::handlers::ensure_project_scope(&orch.project_path)?;
                crate::services::orchestration_service::cleanup_worktree(&owner, &id, &worktree_id).map_err(orch_error)
            }).await
        }
        "ai_session_answer" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let input: crate::models::ai_chat::AnswerAiApproval = argument(&args, "input")?;
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::answer(&id, &owner, input).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_delete" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                if session.worktree.is_some() {
                    crate::web::handlers::ensure_project_scope(&session.project_path)?;
                }
                crate::services::ai_chat_service::delete(&id, &owner).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_pending_update" => {
            let (owner, id, request_id, text) = (owner.to_string(), argument::<String>(&args, "id")?,
                argument::<String>(&args, "requestId")?, argument::<String>(&args, "text")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::update_pending_input(&id, &owner, &request_id, text).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_pending_delete" => {
            let (owner, id, request_id) = (owner.to_string(), argument::<String>(&args, "id")?,
                argument::<String>(&args, "requestId")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::delete_pending_input(&id, &owner, &request_id).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_flush" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            let request_id: Option<String> = serde_json::from_value(args.get("requestId").cloned().unwrap_or(Value::Null)).unwrap_or(None);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::flush(&id, &owner, request_id.as_deref()).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_session_flush_all" => {
            let (owner, id) = (owner.to_string(), argument::<String>(&args, "id")?);
            run_api(move || {
                let session = crate::services::ai_chat_service::metadata(&id, &owner).map_err(ApiError::BadRequest)?;
                crate::web::handlers::ensure_project_scope(&session.project_path)?;
                crate::services::ai_chat_service::flush_all(&id, &owner).map_err(ApiError::BadRequest)
            }).await
        }
        "ai_catalog" => run(crate::services::ai_catalog_service::catalog).await,
        // 定时任务：桌面端与浏览器共用同一服务层，项目范围在保存时校验。
        "scheduled_task_list" => run(crate::services::scheduled_task_service::list).await,
        "scheduled_task_save" => {
            let input: crate::models::scheduled_task::ScheduledTaskInput = argument(&args, "input")?;
            let app = app.clone();
            run(move || crate::services::scheduled_task_service::save(&app, input)).await
        }
        "scheduled_task_delete" => {
            let (id, app2) = (argument::<String>(&args, "id")?, app.clone());
            run(move || crate::services::scheduled_task_service::delete(&app2, &id)).await
        }
        "scheduled_task_set_enabled" => {
            let (id, enabled, app2) = (argument::<String>(&args, "id")?, argument::<bool>(&args, "enabled")?, app.clone());
            run(move || crate::services::scheduled_task_service::set_enabled(&app2, &id, enabled)).await
        }
        "scheduled_task_run_now" => {
            let (id, app2) = (argument::<String>(&args, "id")?, app.clone());
            run(move || crate::services::scheduled_task_service::run_now(&app2, &id)).await
        }
        "scheduled_task_stop" => {
            let (id, app2) = (argument::<String>(&args, "id")?, app.clone());
            run(move || crate::services::scheduled_task_service::stop(&app2, &id)).await
        }
        "scheduled_task_runs" => {
            let id: String = argument(&args, "id")?;
            let limit = args.get("limit").and_then(Value::as_u64).map(|value| value as usize);
            run(move || crate::services::scheduled_task_service::runs(&id, limit)).await
        }
        "scheduled_task_options" => run(crate::services::scheduled_task_service::options).await,
        "scheduled_task_preview" => {
            let expression: String = argument(&args, "expression")?;
            let timezone: String = argument(&args, "timezone")?;
            let count = args.get("count").and_then(Value::as_u64).map(|value| value as usize);
            data(crate::services::scheduled_task_service::preview(&expression, &timezone, count.unwrap_or(5)))
        }
        "ai_session_history" => {
            let agent: String = argument(&args, "agent")?;
            let include_archived: bool = argument(&args, "includeArchived")?;
            let project_dir = args.get("projectDir").and_then(Value::as_str).map(str::to_string);
            run(move || crate::services::ai_chat_service::list_history(&agent, include_archived, project_dir.as_deref())).await
        }
        "ai_session_resume_history" => {
            let (owner, agent, session_id) = (owner.to_string(), argument::<String>(&args, "agent")?,
                argument::<String>(&args, "sessionId")?);
            let provider_id = args.get("providerId").and_then(Value::as_str).map(str::to_string);
            let model = args.get("model").and_then(Value::as_str).map(str::to_string);
            let reasoning_effort = args.get("reasoningEffort").and_then(Value::as_str).map(str::to_string);
            run_api(move || match agent.as_str() {
                "claude" => {
                    let page = crate::services::ai_chat_service::replay_page("claude", &session_id, 0, 1)
                        .map_err(ApiError::BadRequest)?;
                    let project_path = super::super::ai_chat_handler::ensure_agent_project(&page.project_dir, "claude")?;
                    crate::services::ai_chat_service::create(&owner, crate::models::ai_chat::CreateAiSession {
                        provider: "claude".into(), provider_id, project_path, model,
                        reasoning_effort,
                        resume_session_id: Some(session_id),
                        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
                    }).map_err(ApiError::BadRequest)
                }
                "codex" => {
                    let history = crate::services::codex_history_service::get_replay(&session_id, 0, usize::MAX)
                        .map_err(ApiError::BadRequest)?;
                    let project_dir = super::super::ai_chat_handler::ensure_agent_project(&history.project_dir, "codex")?;
                    crate::services::ai_chat_service::resume_codex_history(&owner, &session_id, project_dir,
                        crate::models::ai_chat::ResumeCodexHistory { provider_id, model, reasoning_effort }, history).map_err(ApiError::BadRequest)
                }
                "antigravity" => {
                    let page = crate::services::ai_chat_service::replay_page("antigravity", &session_id, 0, 1)
                        .map_err(ApiError::BadRequest)?;
                    let project_path = super::super::ai_chat_handler::ensure_agent_project(&page.project_dir, "antigravity")?;
                    crate::services::ai_chat_service::create(&owner, crate::models::ai_chat::CreateAiSession {
                        provider: "antigravity".into(), provider_id, project_path, model,
                        reasoning_effort: None,
                        resume_session_id: Some(session_id),
                        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
                    }).map_err(ApiError::BadRequest)
                }
                _ => Err(ApiError::BadRequest("未知 Agent，请选择 Claude、Codex 或 Antigravity".into())),
            }).await
        }
        "list_claude_assets" => result(crate::commands::claude_assets::list_claude_assets(argument(&args, "projectDir")?).await),
        "list_importable_claude_assets" => result(crate::commands::claude_assets::list_importable_claude_assets(argument(&args, "scope")?, argument(&args, "projectDir")?).await),
        "read_claude_settings" => result(crate::commands::claude_config::read_claude_settings().await),
        "write_claude_settings" => result(crate::commands::claude_config::write_claude_settings(argument(&args, "content")?).await),
        "list_claude_settings_backups" => result(crate::commands::claude_config::list_claude_settings_backups().await),
        "restore_claude_settings_backup" => result(crate::commands::claude_config::restore_claude_settings_backup(argument(&args, "id")?).await),
        "list_llm_providers" => result(crate::commands::llm_provider::list_llm_providers().await),
        "save_llm_provider" => result(crate::commands::llm_provider::save_llm_provider(argument(&args, "input")?).await),
        "delete_llm_provider" => result(crate::commands::llm_provider::delete_llm_provider(argument(&args, "id")?).await),
        "set_default_llm_provider" => result(crate::commands::llm_provider::set_default_llm_provider(argument(&args, "id")?).await),
        "clear_default_llm_provider" => result(crate::commands::llm_provider::clear_default_llm_provider().await),
        "update_llm_provider_order" => result(crate::commands::llm_provider::update_llm_provider_order(argument(&args, "ids")?).await),
        "fetch_llm_provider_models" => result(crate::commands::llm_provider::fetch_llm_provider_models(argument(&args, "baseUrl")?, argument(&args, "apiKey")?, argument(&args, "modelsUrl")?, argument(&args, "providerId")?).await),
        "list_claude_launch_targets" => result(crate::commands::llm_provider::list_claude_launch_targets().await),
        "get_codex_account_signed_in" => result(crate::commands::codex_provider::get_codex_account_signed_in().await),
        "start_codex_login" => {
            let owner = LoginOwner::Web(owner.to_owned());
            run(move || codex_auth::start(owner)).await
        }
        "get_codex_login_status" => result(codex_auth::status(&LoginOwner::Web(owner.to_owned()), &argument::<String>(&args, "id")?)),
        "cancel_codex_login" => result(codex_auth::cancel(&LoginOwner::Web(owner.to_owned()), &argument::<String>(&args, "id")?)),
        "get_codex_provider_state" => result(crate::commands::codex_provider::get_codex_provider_state().await),
        "save_codex_provider" => result(crate::commands::codex_provider::save_codex_provider(argument(&args, "input")?, argument(&args, "activate")?).await),
        "activate_codex_provider" => result(crate::commands::codex_provider::activate_codex_provider(argument(&args, "id")?).await),
        "clear_default_codex_provider" => result(crate::commands::codex_provider::clear_default_codex_provider().await),
        "delete_codex_provider" => result(crate::commands::codex_provider::delete_codex_provider(argument(&args, "id")?).await),
        "import_codex_provider" => result(crate::commands::codex_provider::import_codex_provider().await),
        "fetch_codex_provider_models" => result(crate::commands::codex_provider::fetch_codex_provider_models(argument(&args, "baseUrl")?, argument(&args, "apiKey")?, argument(&args, "providerId")?).await),
        "get_antigravity_account_state" => result(crate::commands::antigravity_account::get_antigravity_account_state().await),
        "save_antigravity_account_token" => result(crate::commands::antigravity_account::save_antigravity_account_token(argument(&args, "input")?).await),
        "import_local_antigravity_account" => result(crate::commands::antigravity_account::import_local_antigravity_account().await),
        "set_default_antigravity_account" => result(crate::commands::antigravity_account::set_default_antigravity_account(argument(&args, "id")?).await),
        "rename_antigravity_account" => result(crate::commands::antigravity_account::rename_antigravity_account(argument(&args, "id")?, argument(&args, "alias")?).await),
        "delete_antigravity_account" => result(crate::commands::antigravity_account::delete_antigravity_account(argument(&args, "id")?).await),
        "start_antigravity_oauth_login" => result(crate::commands::antigravity_account::start_antigravity_oauth_login().await),
        "complete_antigravity_oauth_login" => result(crate::commands::antigravity_account::complete_antigravity_oauth_login(argument(&args, "input")?).await),
        "cancel_antigravity_oauth_login" => result(crate::commands::antigravity_account::cancel_antigravity_oauth_login(argument(&args, "loginId")?).await),
        "get_antigravity_account_quota" => result(crate::commands::antigravity_account::get_antigravity_account_quota(argument(&args, "accountId")?, argument(&args, "forceRefresh")?).await),
        "claude_history_rescan" => result(crate::commands::claude_history::claude_history_rescan(app.clone()).await),
        "claude_history_list" => result(crate::commands::claude_history::claude_history_list(argument(&args, "includeArchived")?, argument(&args, "projectDir")?).await),
        "claude_history_search" => result(crate::commands::claude_history::claude_history_search(argument(&args, "query")?, argument(&args, "projectDir")?).await),
        "claude_history_get_replay" => result(crate::commands::claude_history::claude_history_get_replay(argument(&args, "sessionId")?, argument(&args, "offset")?, argument(&args, "limit")?).await),
        "claude_history_rename" => result(crate::commands::claude_history::claude_history_rename(argument(&args, "sessionId")?, argument(&args, "title")?).await),
        "claude_history_set_flags" => result(crate::commands::claude_history::claude_history_set_flags(argument(&args, "sessionId")?, argument(&args, "starred")?, argument(&args, "archived")?).await),
        "claude_history_delete" => result(crate::commands::claude_history::claude_history_delete(argument(&args, "sessionId")?).await),
        "claude_history_delete_many" => result(crate::commands::claude_history::claude_history_delete_many(argument(&args, "sessionIds")?).await),
        "claude_history_export" => result(crate::commands::claude_history::claude_history_export(argument(&args, "sessionId")?, argument(&args, "format")?, argument(&args, "destPath")?).await),
        "codex_history_rescan" => result(crate::commands::codex_history::codex_history_rescan(app.clone()).await),
        "codex_history_list" => result(crate::commands::codex_history::codex_history_list(argument(&args, "includeArchived")?, argument(&args, "projectDir")?).await),
        "codex_history_search" => result(crate::commands::codex_history::codex_history_search(argument(&args, "query")?, argument(&args, "projectDir")?).await),
        "codex_history_get_replay" => result(crate::commands::codex_history::codex_history_get_replay(argument(&args, "sessionId")?, argument(&args, "offset")?, argument(&args, "limit")?).await),
        "codex_history_rename" => result(crate::commands::codex_history::codex_history_rename(argument(&args, "sessionId")?, argument(&args, "title")?).await),
        "codex_history_set_flags" => result(crate::commands::codex_history::codex_history_set_flags(argument(&args, "sessionId")?, argument(&args, "starred")?, argument(&args, "archived")?).await),
        "codex_history_delete" => result(crate::commands::codex_history::codex_history_delete(argument(&args, "sessionId")?).await),
        "codex_history_delete_many" => result(crate::commands::codex_history::codex_history_delete_many(argument(&args, "sessionIds")?).await),
        "codex_history_export" => result(crate::commands::codex_history::codex_history_export(argument(&args, "sessionId")?, argument(&args, "format")?, argument(&args, "destPath")?).await),
        "antigravity_history_rescan" => result(crate::commands::antigravity_history::antigravity_history_rescan(app.clone()).await),
        "antigravity_history_list" => result(crate::commands::antigravity_history::antigravity_history_list(argument(&args, "includeArchived")?, argument(&args, "projectDir")?).await),
        "antigravity_history_search" => result(crate::commands::antigravity_history::antigravity_history_search(argument(&args, "query")?, argument(&args, "projectDir")?).await),
        "antigravity_history_get_replay" => result(crate::commands::antigravity_history::antigravity_history_get_replay(argument(&args, "sessionId")?, argument(&args, "offset")?, argument(&args, "limit")?).await),
        "antigravity_history_rename" => result(crate::commands::antigravity_history::antigravity_history_rename(argument(&args, "sessionId")?, argument(&args, "title")?).await),
        "antigravity_history_set_flags" => result(crate::commands::antigravity_history::antigravity_history_set_flags(argument(&args, "sessionId")?, argument(&args, "starred")?, argument(&args, "archived")?).await),
        "antigravity_history_delete" => result(crate::commands::antigravity_history::antigravity_history_delete(argument(&args, "sessionId")?).await),
        "antigravity_history_delete_many" => result(crate::commands::antigravity_history::antigravity_history_delete_many(argument(&args, "sessionIds")?).await),
        "antigravity_history_export" => result(crate::commands::antigravity_history::antigravity_history_export(argument(&args, "sessionId")?, argument(&args, "format")?, argument(&args, "destPath")?).await),
        "get_terminal_task_summaries" => result(crate::commands::claude_session::get_terminal_task_summaries(argument(&args, "terminalIds")?, app.state::<crate::commands::TerminalService>()).await),
        "save_show_task_summary" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_show_task_summary(argument(&args, "enabled")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_agent_commands" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_agent_commands(argument(&args, "claude")?, argument(&args, "codex")?, argument(&args, "antigravity")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_agent_download_source" => result(crate::commands::agent_cli::save_agent_download_source(argument(&args, "source")?).await),
        "get_claude_sessions_for_terminals" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::claude_session::get_claude_sessions_for_terminals(argument(&args, "terminalIds")?, app.state::<crate::commands::TerminalService>()))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_agent_sessions_for_terminals" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::claude_session::get_agent_sessions_for_terminals(argument(&args, "terminalIds")?, app.state::<crate::commands::TerminalService>()))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "terminal_agent_usage" => {
            let terminal_id: String = argument(&args, "terminalId")?;
            run(move || crate::services::agent_usage_service::usage(&terminal_id)).await
        }
        "usage_analytics_report" => {
            let range: String = args.get("range").and_then(Value::as_str).unwrap_or("7d").to_string();
            let platform: String = args.get("platform").and_then(Value::as_str).unwrap_or("all").to_string();
            let force: bool = args.get("forceRefresh").and_then(Value::as_bool).unwrap_or(false);
            run(move || crate::services::usage_analytics_service::report(&range, &platform, force)).await
        }
        "claim_web_session_restore" => data(crate::commands::session_restore::claim_web_session_restore()),
        "release_web_session_restore" => data(crate::commands::session_restore::release_web_session_restore()),
        "read_client_data" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::client_data::read_client_data(argument(&args, "key")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "write_client_data" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::client_data::write_client_data(argument(&args, "key")?, argument(&args, "content")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "list_directory" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::list_directory(argument(&args, "path")?, argument(&args, "exclusions")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "search_workspace_files" => {
            let project_path = argument::<String>(&args, "projectPath")?;
            let query = argument::<String>(&args, "query")?;
            let limit: Option<usize> = serde_json::from_value(args.get("limit").cloned().unwrap_or(Value::Null)).unwrap_or(None);
            run_api(move || {
                crate::web::handlers::ensure_project_scope(&project_path)?;
                crate::commands::fs::search_workspace_files(project_path, query, limit).map_err(ApiError::BadRequest)
            }).await
        }
        "delete_path" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::delete_path(argument(&args, "path")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "rename_path" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::rename_path(argument(&args, "path")?, argument(&args, "newName")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "read_file_content" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::read_file_content(argument(&args, "path")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "read_file_base64" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::read_file_base64(argument(&args, "path")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "write_file_content" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::write_file_content(argument(&args, "path")?, argument(&args, "content")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "write_file_bytes" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::write_file_bytes(argument(&args, "path")?, argument(&args, "base64Data")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_file_size" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::get_file_size(argument(&args, "path")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_file_meta" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::get_file_meta(argument(&args, "path")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_git_repository_status" => result(crate::commands::git::get_git_repository_status(argument(&args, "path")?).await),
        "git_list_branches" => result(crate::commands::git::git_list_branches(argument(&args, "path")?).await),
        "git_checkout_branch" => result(crate::commands::git::git_checkout_branch(argument(&args, "path")?, argument(&args, "branch")?).await),
        "git_pull" => result(crate::commands::git::git_pull(argument(&args, "path")?).await),
        "git_preview_push" => result(crate::commands::git::git_preview_push(argument(&args, "options")?).await),
        "git_push_with_options" => result(crate::commands::git::git_push_with_options(app.clone(), argument(&args, "options")?).await),
        "git_get_changed_files" => result(crate::commands::git::git_get_changed_files(argument(&args, "path")?).await),
        "git_get_history_files" => result(crate::commands::git::git_get_history_files(argument(&args, "path")?, argument(&args, "fromRevision")?, argument(&args, "toRevision")?).await),
        "git_get_history_file_diff" => result(crate::commands::git::git_get_history_file_diff(argument(&args, "path")?, argument(&args, "fromRevision")?, argument(&args, "toRevision")?, argument(&args, "filePath")?, argument(&args, "oldPath")?, argument(&args, "statusCode")?, argument(&args, "binary")?).await),
        "git_get_worktree_file_diff" => result(crate::commands::git::git_get_worktree_file_diff(argument(&args, "path")?, argument(&args, "filePath")?, argument(&args, "oldPath")?).await),
        "git_commit_paths" => result(crate::commands::git::git_commit_paths(argument(&args, "path")?, argument(&args, "message")?, argument(&args, "paths")?).await),
        "git_get_history" => result(crate::commands::git::git_get_history(argument(&args, "path")?, argument(&args, "limit")?, argument(&args, "skip")?).await),
        "git_fetch" => result(crate::commands::git::git_fetch(argument(&args, "path")?).await),
        "git_pull_with_options" => result(crate::commands::git::git_pull_with_options(argument(&args, "path")?, argument(&args, "rebase")?, argument(&args, "autostash")?, argument(&args, "prune")?).await),
        "git_create_branch" => result(crate::commands::git::git_create_branch(argument(&args, "path")?, argument(&args, "branch")?, argument(&args, "startPoint")?).await),
        "git_commit_paths_with_options" => result(crate::commands::git::git_commit_paths_with_options(argument(&args, "path")?, argument(&args, "message")?, argument(&args, "paths")?, argument(&args, "amend")?).await),
        "git_revert_paths" => result(crate::commands::git::git_revert_paths(argument(&args, "path")?, argument(&args, "paths")?).await),
        "git_reset" => result(crate::commands::git::git_reset(argument(&args, "path")?, argument(&args, "revision")?, argument(&args, "mode")?).await),
        "git_cherry_pick" => result(crate::commands::git::git_cherry_pick(argument(&args, "path")?, argument(&args, "revision")?).await),
        "git_revert_commit" => result(crate::commands::git::git_revert_commit(argument(&args, "path")?, argument(&args, "revision")?).await),
        "git_list_stashes" => result(crate::commands::git::git_list_stashes(argument(&args, "path")?).await),
        "git_stash_save" => result(crate::commands::git::git_stash_save(argument(&args, "path")?, argument(&args, "message")?, argument(&args, "includeUntracked")?).await),
        "git_stash_action" => result(crate::commands::git::git_stash_action(argument(&args, "path")?, argument(&args, "stashId")?, argument(&args, "action")?).await),
        "get_all_profiles" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::get_all_profiles())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_profile" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::get_profile(argument(&args, "id")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "create_profile" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::create_profile(argument(&args, "name")?, argument(&args, "group")?, argument(&args, "terminalType")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "update_profile" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::update_profile(argument(&args, "profile")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "delete_profile" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::delete_profile(argument(&args, "id")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "update_profile_last_used" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::update_profile_last_used(argument(&args, "id")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_projects" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::get_projects())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_projects" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::profile::save_projects(argument(&args, "projects")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "ensure_dir" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::fs::ensure_dir(argument(&args, "path")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_system_resources" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::system_monitor::get_system_resources())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_app_settings" => crate::runtime::async_runtime::spawn_blocking(move || data(crate::commands::settings::get_app_settings())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_close_behavior" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_close_behavior(argument(&args, "behavior")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_launch_window_mode" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_launch_window_mode(argument(&args, "mode")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_vscode_terminal_support" => crate::runtime::async_runtime::spawn_blocking(move || data(crate::commands::settings::get_vscode_terminal_support(app.clone()))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_terminal_loading_mode" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_terminal_loading_mode(argument(&args, "mode")?, app.clone()))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_data_path" => crate::runtime::async_runtime::spawn_blocking(move || data(crate::commands::settings::get_data_path())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_data_path_status" => crate::runtime::async_runtime::spawn_blocking(move || data(crate::commands::settings::get_data_path_status())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_enable_tab_navigation" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_enable_tab_navigation(argument(&args, "enabled")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_tab_sidebar_width" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_tab_sidebar_width(argument(&args, "width")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_config_nav_width" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_config_nav_width(argument(&args, "width")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_file_nav_width" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_file_nav_width(argument(&args, "width")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_single_instance" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_single_instance(argument(&args, "enabled")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_web_api_share_sessions" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_web_api_share_sessions(argument(&args, "enabled")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_native_chat_sessions" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_native_chat_sessions(argument(&args, "enabled")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_agent_auto_archive" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_agent_auto_archive(argument(&args, "enabled")?, argument(&args, "days")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "save_agent_idle_recycle" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_agent_idle_recycle(argument(&args, "enabled")?, argument(&args, "hours")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "run_agent_auto_archive" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::run_agent_auto_archive())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_web_api_status" => crate::runtime::async_runtime::spawn_blocking(move || data(crate::commands::settings::get_web_api_status())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "change_web_admin_password" => result(crate::commands::settings::change_web_admin_password(argument(&args, "oldPassword")?, argument(&args, "newPassword")?).await),
        "save_web_page_title" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::settings::save_web_page_title(argument(&args, "title")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "check_app_update" => data(crate::commands::update::check_app_update().await),
        "get_all_workspaces" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::workspace::get_all_workspaces())).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_workspace" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::workspace::get_workspace(argument(&args, "id")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "create_workspace" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::workspace::create_workspace(argument(&args, "name")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "update_workspace" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::workspace::update_workspace(argument(&args, "workspace")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "delete_workspace" => crate::runtime::async_runtime::spawn_blocking(move || result(crate::commands::workspace::delete_workspace(argument(&args, "id")?))).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "fetch_ark_usage" => data(crate::commands::ai_usage::fetch_ark_usage(argument(&args, "cookie")?).await),
        "fetch_deepseek_usage" => data(crate::commands::ai_usage::fetch_deepseek_usage(argument(&args, "apiKey")?).await),
        "fetch_minimax_usage" => data(crate::commands::ai_usage::fetch_minimax_usage(argument(&args, "apiKey")?).await),
        "fetch_qianfan_usage" => data(crate::commands::ai_usage::fetch_qianfan_usage(argument(&args, "cookie")?).await),
        "answer_claude_hook_decision" => crate::runtime::async_runtime::spawn_blocking({ let app = app.clone(); move || result(crate::web::handlers::claude_hook_handler::answer_decision_for_web(&app, &argument::<String>(&args, "decisionId")?, argument(&args, "answers")?)) }).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "continue_claude_hook_in_terminal" => crate::runtime::async_runtime::spawn_blocking({ let app = app.clone(); move || result(crate::web::handlers::claude_hook_handler::continue_decision_for_web(&app, &argument::<String>(&args, "decisionId")?)) }).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        "get_pending_claude_hook_decisions" => crate::runtime::async_runtime::spawn_blocking({ let app = app.clone(); move || data(crate::web::handlers::claude_hook_handler::pending_decisions_for_web(&app)) }).await.map_err(|e| ApiError::Internal(e.to_string()))?,
        // 终端 Agent 会话接力：浏览器以 Web 身份调用共享 use case（与桌面 Pc 入口
        // 分离，权限随身份判定）。禁止把 Pc 命令函数原样暴露给浏览器。
        "terminal_agent_list" => data(crate::services::terminal_agent_relay::sessions_for(&app, crate::models::TerminalActor::Web).await),
        "terminal_agent_messages" => {
            let request: crate::commands::terminal_agent::AgentMessagesArgs = serde_json::from_value(args.clone()).map_err(|e| ApiError::BadRequest(e.to_string()))?;
            crate::services::terminal_agent_relay::page_for(&app, crate::models::TerminalActor::Web, &request.terminal_id, request.after_seq, request.revision, request.limit)
                .await
                .map_err(ApiError::from)
                .and_then(data)
        }
        "terminal_agent_reply" => {
            let request: crate::commands::terminal_agent::AgentReplyArgs = serde_json::from_value(args.clone()).map_err(|e| ApiError::BadRequest(e.to_string()))?;
            crate::services::terminal_agent_relay::reply(&app, crate::models::TerminalActor::Web, &request.terminal_id, &request.text, &request.request_id)
                .await
                .map_err(ApiError::from)
                .and_then(data)
        }
        "terminal_agent_subscribe" => {
            let terminal_id: String = argument(&args, "terminalId")?;
            let (outcome, _receiver) = crate::services::terminal_agent_relay::subscribe(&app, crate::models::TerminalActor::Web, &terminal_id, false)
                .await
                .map_err(ApiError::from)?;
            data(outcome)
        }
        "terminal_agent_unsubscribe" => {
            let request: crate::commands::terminal_agent::AgentUnsubscribeArgs = serde_json::from_value(args.clone()).map_err(|e| ApiError::BadRequest(e.to_string()))?;
            crate::services::terminal_agent_relay::unsubscribe(&request.terminal_id, &request.subscription_id);
            Ok(Value::Null)
        }
        "terminal_agent_heartbeat" => {
            let request: crate::commands::terminal_agent::AgentHeartbeatArgs = serde_json::from_value(args.clone()).map_err(|e| ApiError::BadRequest(e.to_string()))?;
            data(crate::services::terminal_agent_relay::HeartbeatOutcome {
                alive: crate::services::terminal_agent_relay::heartbeat(crate::models::TerminalActor::Web, &request.subscriptions),
            })
        }
        _ => Err(ApiError::BadRequest(format!("网页端暂不支持此操作：{}", command))),
    }
}
