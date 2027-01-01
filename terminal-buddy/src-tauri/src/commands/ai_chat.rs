//! 原生 AI 会话的 Tauri 命令层（桌面端，固定使用 `web_api_username` 作为 owner）。
//! 浏览器（dist-web）调用同组能力但以登录账号为 owner，见
//! `web/handlers/desktop_dispatch.rs` 的显式分支。
//!
//! 参数用逐字段形式（不用 `args: Struct`）：Tauri 命令的参数名即前端 invoke 的
//! 键（camelCase ↔ snake_case 自动转换），浏览器分发侧也按同一组扁平键反序列化。
use super::claude_task;
use crate::models::ai_chat::*;
use crate::services::{ai_catalog_service, ai_chat_service as service, codex_history_service};

/// 桌面端原生会话的归属标识。与 Web API 账号一致，保证桌面与手机看到同一批会话。
pub fn desktop_owner() -> String {
    let name = crate::services::SettingsService::get_settings().web_api_username;
    if name.trim().is_empty() { "admin".to_string() } else { name }
}

/// 会话列表（仅元数据，不含正文）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_list() -> Result<Vec<AiSession>, String> {
    claude_task(|| service::list(&desktop_owner())).await
}

/// 桌面端上报当前打开着的原生会话标签（整体替换）。
/// 手机端「已打开」据此展示与桌面端一致的会话，而不是手机本地的打开记录。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_desktop_open_sessions(ids: Vec<String>) -> Result<(), String> {
    service::set_desktop_open(ids);
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_get(id: String) -> Result<AiSession, String> {
    claude_task(move || service::get(&id, &desktop_owner())).await
}

/// 新建会话，或经 `resumeSessionId` 从 CLI 历史恢复（Claude / Codex 共用）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_create(input: CreateAiSession) -> Result<AiSession, String> {
    claude_task(move || service::create(&desktop_owner(), input)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_send(id: String, input: SendAiMessage) -> Result<AiSession, String> {
    claude_task(move || service::send(&id, &desktop_owner(), input)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_stop(id: String) -> Result<(), String> {
    claude_task(move || service::stop(&id, &desktop_owner())).await
}

/// 强制结束原生会话：立即摘掉 CLI worker、清理审批与排队并落为终止状态。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_force_stop(id: String) -> Result<AiSession, String> {
    claude_task(move || service::force_stop(&id, &desktop_owner())).await
}

/// 空闲时切换供应商与模型（仅 Claude）；返回更新后的会话快照。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_switch_model(id: String, provider_id: String, model: String) -> Result<AiSession, String> {
    claude_task(move || service::switch_model(&id, &desktop_owner(), &provider_id, &model)).await
}

/// ACP 会话内动态切换配置项（模型、模式、推理强度等）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_set_config_option(id: String, config_id: String, value: String) -> Result<AiSession, String> {
    claude_task(move || service::set_config_option(&id, &desktop_owner(), &config_id, &value)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_probe_config_options(id: String, force: Option<bool>) -> Result<AiSession, String> {
    let force_refresh = force.unwrap_or(false);
    claude_task(move || service::probe_config_options(&id, &desktop_owner(), force_refresh)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_dispatch_config_options(id: String, provider_id: String, model: Option<String>) -> Result<Vec<AiConfigOption>, String> {
    claude_task(move || service::dispatch_config_options(&id, &desktop_owner(), &provider_id, model.as_deref().unwrap_or_default())).await
}

/// 后台预热原生会话 CLI 进程（不阻塞 UI 渲染）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_warmup(id: String) -> Result<(), String> {
    claude_task(move || service::warmup(&id, &desktop_owner())).await
}

/// 回收空闲会话的常驻 CLI 进程，保留会话记录以便下次打开续接。
/// 用于关闭最后一个引用该会话的原生标签页时释放预热的 `claude` 进程。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_release_process(id: String) -> Result<(), String> {
    claude_task(move || service::release_process(&id, &desktop_owner())).await
}

/// 切换 Plan 只读规划模式。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_set_plan_mode(id: String, enabled: bool) -> Result<AiSession, String> {
    claude_task(move || service::set_plan_mode(&id, &desktop_owner(), enabled)).await
}

/// 设置会话级执行权限模式（default / acceptEdits / bypassPermissions / None）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_set_permission_mode(id: String, mode: Option<String>) -> Result<AiSession, String> {
    claude_task(move || service::set_permission_mode(&id, &desktop_owner(), mode)).await
}

/// 会话中途跨引擎交接（Claude / Codex / Antigravity）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_handoff(
    id: String,
    target_agent: String,
    provider_id: String,
    model: String,
) -> Result<AiSession, String> {
    claude_task(move || service::handoff_provider(&id, &desktop_owner(), &target_agent, &provider_id, &model)).await
}

/// 读取会话独立 Worktree 相对基线分支的 Diff 摘要与全文。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_worktree_diff(id: String) -> Result<serde_json::Value, String> {
    claude_task(move || service::worktree_diff_detail(&id, &desktop_owner())).await
}

/// 将会话独立 Worktree 分支一键合并回基线分支并清理临时工作副本。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_worktree_merge(id: String) -> Result<String, String> {
    claude_task(move || service::merge_worktree_into_origin(&id, &desktop_owner())).await
}

/// 执行会话级快捷指令（compact / clear）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_command(id: String, command: String) -> Result<AiSession, String> {
    claude_task(move || service::run_command(&id, &desktop_owner(), &command)).await
}

/// 会话回溯到指定消息之前（可选恢复该轮前的 Git 文件快照）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_rewind(id: String, message_id: String, revert_files: Option<bool>) -> Result<AiSession, String> {
    claude_task(move || service::rewind(&id, &desktop_owner(), &message_id, revert_files.unwrap_or(false))).await
}

/// 从指定消息处分叉出一条新会话。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_fork(id: String, up_to_message_id: String) -> Result<AiSession, String> {
    claude_task(move || service::fork(&id, &desktop_owner(), &up_to_message_id)).await
}


#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_answer(id: String, input: AnswerAiApproval) -> Result<(), String> {
    claude_task(move || service::answer(&id, &desktop_owner(), input)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_delete(id: String) -> Result<(), String> {
    claude_task(move || service::delete(&id, &desktop_owner())).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_pending_update(id: String, request_id: String, text: String) -> Result<AiSession, String> {
    claude_task(move || service::update_pending_input(&id, &desktop_owner(), &request_id, text)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_pending_delete(id: String, request_id: String) -> Result<AiSession, String> {
    claude_task(move || service::delete_pending_input(&id, &desktop_owner(), &request_id)).await
}

/// 把指定排队消息立即插话到当前回合；未指定时取队首。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_flush(id: String, request_id: Option<String>) -> Result<(), String> {
    claude_task(move || service::flush(&id, &desktop_owner(), request_id.as_deref())).await
}

/// 将所有排队消息合并为一条立即发送。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_flush_all(id: String) -> Result<AiSession, String> {
    claude_task(move || service::flush_all(&id, &desktop_owner())).await
}

/// 供应商与模型目录（不含密钥）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_catalog() -> Result<AiCatalog, String> {
    claude_task(ai_catalog_service::catalog).await
}

/// CLI 历史会话列表（与手机、PC 历史面板共用同一 SQLite 索引）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_history(agent: String, include_archived: bool, project_dir: Option<String>) -> Result<Vec<crate::models::session_history::SessionHistoryItem>, String> {
    claude_task(move || service::list_history(&agent, include_archived, project_dir.as_deref())).await
}

/// 从 CLI 历史会话恢复为原生会话：Claude 走 `create` 的 `resumeSessionId` 分流，
/// Codex 走 `resume_codex_history`（保留原生 threadId）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_session_resume_history(agent: String, session_id: String, provider_id: Option<String>, model: Option<String>, reasoning_effort: Option<String>) -> Result<AiSession, String> {
    let owner = desktop_owner();
    claude_task(move || match agent.as_str() {
        "claude" => service::create(&owner, CreateAiSession {
            provider: "claude".into(), provider_id, project_path: String::new(), model,
            reasoning_effort,
            resume_session_id: Some(session_id),
            plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
        }),
        "codex" => {
            let history = codex_history_service::get_replay(&session_id, 0, usize::MAX)?;
            let project_dir = history.project_dir.clone();
            service::resume_codex_history(&owner, &session_id, project_dir,
                ResumeCodexHistory { provider_id, model, reasoning_effort }, history)
        }
        "antigravity" => service::create(&owner, CreateAiSession {
            provider: "antigravity".into(), provider_id, project_path: String::new(), model,
            reasoning_effort,
            resume_session_id: Some(session_id),
            plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
        }),
        _ => Err("未知 Agent，请选择 Claude、Codex 或 Antigravity".into()),
    }).await
}


// ---------- 多 Agent 持久编排 P0/P1 命令（桌面与浏览器分发共享同一服务实现） ----------

/// 读取编排聚合快照（冷加载自动对账；按 owner 校验）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_orchestration_get(id: String) -> Result<crate::models::orchestration::Orchestration, String> {
    let owner = desktop_owner();
    claude_task(move || crate::services::orchestration_service::get_orchestration(&owner, &id).map_err(|e| e.into_string())).await
}

/// 对阶段决策门作答（批准/拒绝/要求修改，携带 requestId 与 expectedRevision）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_orchestration_gate_answer(
    id: String,
    gate_id: String,
    input: crate::models::orchestration::GateAnswerRequest,
) -> Result<crate::models::orchestration::GateAnswerResult, String> {
    let owner = desktop_owner();
    claude_task(move || crate::services::orchestration_service::answer_gate(&owner, &id, &gate_id, input).map_err(|e| e.into_string())).await
}

/// 显式按逻辑任务重试（保留历史/原因/Worktree 关系与显式执行配置）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_orchestration_task_retry(
    id: String,
    task_id: String,
    input: crate::models::orchestration::TaskRetryRequest,
) -> Result<serde_json::Value, String> {
    let owner = desktop_owner();
    claude_task(move || {
        let outcome = crate::services::orchestration_service::retry_task(&owner, &id, &task_id, input).map_err(|e| e.into_string())?;
        Ok(serde_json::json!({
            "orchestration": outcome.orchestration,
            "attempt": outcome.attempt,
            "taskId": outcome.task_id,
            "taskKey": outcome.task_key,
            "deduplicated": outcome.deduplicated,
        }))
    }).await
}

/// 显式取消逻辑任务（停止当前尝试、作废决策门、后继保持锁定）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_orchestration_task_cancel(
    id: String,
    task_id: String,
    input: crate::models::orchestration::TaskCancelRequest,
) -> Result<crate::models::orchestration::Orchestration, String> {
    let owner = desktop_owner();
    claude_task(move || crate::services::orchestration_service::cancel_task(&owner, &id, &task_id, input).map_err(|e| e.into_string())).await
}

/// 统一收件箱投影（阶段门/任务阻塞/交付待审/业务提问/工具审批 + 持久回执）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_orchestration_inbox(
    project_path: Option<String>,
    status: Option<String>,
) -> Result<crate::models::orchestration::InboxSnapshot, String> {
    let owner = desktop_owner();
    claude_task(move || crate::services::orchestration_service::inbox_snapshot(&owner, project_path.as_deref(), status.as_deref()).map_err(|e| e.into_string())).await
}

/// 受保护的 Worktree 清理（活跃/脏/未合并拒绝并返回结构化原因，不执行 --force）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ai_orchestration_worktree_cleanup(
    id: String,
    worktree_id: String,
) -> Result<crate::models::orchestration::WorktreeCleanupResult, String> {
    let owner = desktop_owner();
    claude_task(move || crate::services::orchestration_service::cleanup_worktree(&owner, &id, &worktree_id).map_err(|e| e.into_string())).await
}
