// 本文件通过 `include!("delegation.rs")` 并入 `ai_chat_service` 模块，共享内部 Cell/load/persist 等原语。
// 锁序铁律：绝不嵌套持有两个会话的锁；跨父子操作一律「锁 A 读快照 → 释放 A → 锁 B 更新落盘 → 释放 B → emit」。

const DELEGATION_TERMINAL_CHILD_STATUSES: [&str; 4] = ["idle", "error", "interrupted", "forceStopped"];

#[derive(Clone, Debug)]
pub struct DelegatedChildCreate {
    pub task: String,
    pub title: Option<String>,
    pub agent: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub role: String,
    pub wake_mode: String,
    pub permission_mode: Option<String>,
    pub use_worktree: bool,
    pub client_request_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct DelegatedChildSnapshot {
    pub status: String,
    pub summary: Option<String>,
    pub has_pending_approval: bool,
    pub result_acked: bool,
    pub wake_mode: String,
}

fn delegated_role_label(role: &str) -> &'static str {
    match role {
        "implementation" => "实施",
        "research" => "调研",
        "review" => "审核",
        "design" => "设计",
        "test" => "测试",
        _ => "通用",
    }
}

fn last_assistant_text(data: &AiSession) -> Option<String> {
    data.messages.iter().rev()
        .find(|m| m.role == "assistant" && m.subagent.is_none() && !m.text.trim().is_empty())
        .map(|m| m.text.trim().to_string())
}

fn current_tool_action(data: &AiSession) -> Option<String> {
    let tool = data.messages.iter().rev()
        .find(|m| m.role == "tool" && m.tool_running && !m.todo)?;
    Some(truncate_handoff_preview(&tool.text, 120))
}

fn truncate_handoff_preview(text: &str, max_chars: usize) -> String {
    let flat = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max_chars { flat } else { format!("{}…", flat.chars().take(max_chars).collect::<String>()) }
}

fn mapped_child_agent_status(child_status: &str) -> &'static str {
    match child_status {
        "idle" => "completed",
        "error" => "failed",
        "interrupted" | "forceStopped" | "stopped" => "stopped",
        _ => "running",
    }
}

fn normalized_child_status(child_status: &str) -> String {
    mapped_child_agent_status(child_status).to_string()
}

pub fn delegated_parent_id_of(id: &str, owner: &str) -> Result<Option<String>> {
    let cell = load(id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    Ok(data.delegated_from.as_ref().map(|o| o.parent_session_id.clone()))
}

/// 读取会话核心元数据（不含完整 messages 数组），供权限与谱系校验使用。
pub fn delegated_session_core(id: &str, owner: &str) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    Ok(data.metadata())
}

fn create_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn create_delegated_child(owner: &str, parent_id: &str, spec: DelegatedChildCreate) -> Result<(String, String, bool)> {
    let _create_guard = create_lock().lock().map_err(|_| "委托创建锁不可用")?;
    let parent_cell = load(parent_id, owner)?;
    let parent_meta = {
        let p = parent_cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        p.metadata()
    };

    if let Some(crid) = spec.client_request_id.as_deref() {
        if let Ok(sessions) = list(owner) {
            for existing in sessions {
                if let Some(origin) = existing.delegated_from.as_ref() {
                    if origin.parent_session_id == parent_id && origin.client_request_id.as_deref() == Some(crid) {
                        return Ok((origin.task_id.clone(), existing.id.clone(), true));
                    }
                }
            }
        }
    }

    let effort = if spec.agent == "antigravity" { None } else { spec.reasoning_effort.clone() };
    let child = create(owner, CreateAiSession {
        provider: spec.agent.clone(),
        provider_id: spec.provider_id.clone(),
        project_path: parent_meta.project_path.clone(),
        model: spec.model.clone(),
        reasoning_effort: effort,
        resume_session_id: None,
        plan_mode: parent_meta.plan_mode,
        use_worktree: spec.use_worktree,
        worktree_branch: None,
        permission_mode: spec.permission_mode.clone(),
    })?;
    let child_id = child.id.clone();
    let task_id = format!("deleg-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let role_label = delegated_role_label(&spec.role);
    let title = spec.title.clone().unwrap_or_else(|| {
        let short: String = spec.task.chars().take(22).collect();
        format!("{role_label} · {short}")
    });
    let worktree_isolated = child.worktree.is_some();

    {
        let child_cell = load(&child_id, owner)?;
        let mut cd = child_cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        cd.title = title.clone();
        cd.delegated_from = Some(AiDelegationOrigin {
            parent_session_id: parent_id.to_string(),
            parent_session_title: Some(parent_meta.title.clone()),
            task_id: task_id.clone(),
            role: spec.role.clone(),
            wake_mode: "async".into(),
            // 先挂起唤醒位，等子会话进入 running 后再打开，防止启动前 idle 被误判为已完成。
            result_acked: true,
            client_request_id: spec.client_request_id.clone(),
        });
        cd.hidden_in_list = true;
        touch(&mut cd);
        persist_data(&child_cell, &cd)?;
        drop(cd);
        emit_update(&child_cell);
    }

    let now = chrono::Utc::now().timestamp_millis();
    {
        let mut pd = parent_cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        pd.agents.retain(|a| a.task_id != task_id);
        pd.agents.push(AiAgent {
            task_id: task_id.clone(),
            tool_use_id: None,
            name: title,
            model: spec.model.clone(),
            description: Some(truncate_handoff_preview(&spec.task, 160)),
            status: "running".into(),
            task_type: Some("delegated_agent".into()),
            background: true,
            parent_task_id: None,
            depth: 1,
            started_at: now,
            ended_at: None,
            summary: None,
            duration_ms: None,
            tool_uses: Some(0),
            prompt: Some(spec.task.clone()),
            current_action: Some("正在启动子会话".into()),
            last_activity_at: Some(now),
            origin: Some("delegated".into()),
            provider: Some(spec.agent.clone()),
            child_session_id: Some(child_id.clone()),
            role: Some(spec.role.clone()),
            has_pending_approval: false,
            worktree_isolated,
        });
        touch(&mut pd);
        persist_data(&parent_cell, &pd)?;
        drop(pd);
        emit_update(&parent_cell);
    }

    send(&child_id, owner, SendAiMessage {
        text: spec.task,
        request_id: Uuid::new_v4().to_string(),
        steer: false,
        images: Vec::new(),
        target_handoff: None,
    })?;

    {
        let child_cell = load(&child_id, owner)?;
        let mut cd = child_cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if let Some(origin) = cd.delegated_from.as_mut() {
            origin.wake_mode = spec.wake_mode;
            origin.result_acked = false;
        }
        touch(&mut cd);
        persist_data(&child_cell, &cd)?;
        drop(cd);
        emit_update(&child_cell);
    }

    Ok((task_id, child_id, false))
}

pub fn find_delegated_child_by_task(parent_id: &str, task_id: &str, owner: &str) -> Result<Option<String>> {
    let cell = load(parent_id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    Ok(data.agents.iter().find(|a| a.origin.as_deref() == Some("delegated") && a.task_id == task_id)
        .and_then(|a| a.child_session_id.clone()))
}

pub fn delegated_child_snapshot(child_id: &str, owner: &str) -> Result<DelegatedChildSnapshot> {
    let cell = load(child_id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    let origin = data.delegated_from.as_ref();
    Ok(DelegatedChildSnapshot {
        status: normalized_child_status(&data.status),
        summary: last_assistant_text(&data).or_else(|| data.error.clone()),
        has_pending_approval: data.status == "approval" || !data.approvals.is_empty(),
        result_acked: origin.map(|o| o.result_acked).unwrap_or(true),
        wake_mode: origin.map(|o| o.wake_mode.clone()).unwrap_or_else(|| "async".into()),
    })
}

pub fn delegate_ack_result(child_id: &str, owner: &str, only_async: bool) -> Result<()> {
    let cell = load(child_id, owner)?;
    {
        let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        let mut changed = false;
        if let Some(origin) = data.delegated_from.as_mut() {
            if (!only_async || origin.wake_mode == "async") && !origin.result_acked {
                origin.result_acked = true;
                changed = true;
            }
        }
        if changed {
            touch(&mut data);
            persist_data(&cell, &data)?;
        }
    }
    emit_update(&cell);
    Ok(())
}

pub fn delegate_upgrade_wake_async(child_id: &str, owner: &str) -> Result<()> {
    let cell = load(child_id, owner)?;
    {
        let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        let terminal = DELEGATION_TERMINAL_CHILD_STATUSES.contains(&data.status.as_str());
        if let Some(origin) = data.delegated_from.as_mut() {
            if !origin.result_acked && (!terminal || origin.wake_mode != "async") {
                origin.wake_mode = "async".into();
                touch(&mut data);
                persist_data(&cell, &data)?;
            }
        }
    }
    emit_update(&cell);
    Ok(())
}

pub fn delegate_rearm_wake(child_id: &str, owner: &str) -> Result<()> {
    let cell = load(child_id, owner)?;
    {
        let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if let Some(origin) = data.delegated_from.as_mut() {
            origin.result_acked = false;
            origin.wake_mode = "async".into();
            touch(&mut data);
            persist_data(&cell, &data)?;
        }
    }
    emit_update(&cell);
    Ok(())
}

pub fn delegated_read_messages(session_id: &str, owner: &str, offset: usize, limit: usize) -> Result<(usize, Vec<AiMessage>)> {
    let cell = load(session_id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    let all: Vec<AiMessage> = data.messages.iter()
        .filter(|m| !m.text.trim().is_empty())
        .cloned()
        .collect();
    let total = all.len();
    let start = offset.min(total);
    let end = start.saturating_add(limit).min(total);
    Ok((total, all[start..end].to_vec()))
}

pub fn count_active_delegated_for_provider(owner: &str, agent: &str, provider_id: &str) -> usize {
    list(owner).map(|sessions| sessions.iter().filter(|s| {
        s.delegated_from.is_some()
            && matches!(s.status.as_str(), "running" | "approval" | "background" | "stopping")
            && s.provider == agent
            && s.provider_id.as_deref() == Some(provider_id)
    }).count()).unwrap_or(0)
}

fn collect_delegated_child_ids(data: &AiSession) -> Vec<String> {
    data.agents.iter()
        .filter(|a| a.origin.as_deref() == Some("delegated"))
        .filter_map(|a| a.child_session_id.clone())
        .collect()
}

fn cascade_stop_inner(id: &str, owner: &str, force: bool, visited: &mut HashSet<String>) {
    if !visited.insert(id.to_string()) { return; }
    let Ok(cell) = load(id, owner) else { return };
    let child_ids = cell.data.lock().map(|d| collect_delegated_child_ids(&d)).unwrap_or_default();
    if force { let _ = force_stop(id, owner); } else { let _ = stop(id, owner); }
    for child_id in child_ids {
        cascade_stop_inner(&child_id, owner, force, visited);
    }
}

pub fn cascade_stop_children_of(parent_id: &str, owner: &str, force: bool) {
    let child_ids: Vec<String> = match load(parent_id, owner).ok().and_then(|cell| cell.data.lock().ok().map(|d| collect_delegated_child_ids(&d))) {
        Some(ids) => ids,
        None => return,
    };
    let mut visited = HashSet::from([parent_id.to_string()]);
    for child_id in child_ids {
        let _ = delegate_ack_result(&child_id, owner, false);
        cascade_stop_inner(&child_id, owner, force, &mut visited);
    }
}

pub fn cancel_delegated_cascade(child_id: &str, owner: &str) -> Result<()> {
    let mut visited = HashSet::new();
    let cell = load(child_id, owner)?;
    let ids = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    let child_ids = collect_delegated_child_ids(&ids);
    drop(ids);
    if force_stop(child_id, owner).is_err() {
        stop(child_id, owner)?;
    }
    for cid in child_ids {
        cascade_stop_inner(&cid, owner, true, &mut visited);
    }
    Ok(())
}

/// 构造唤醒主控的 Prompt：结果 <= 16KB 直接内联，否则截取前 1,200 字符并给出工具指针。
fn build_wake_prompt(child_id: &str, origin: &AiDelegationOrigin, child_title: &str, status_label: &str, result_text: &str) -> (String, String) {
    let detail_preview = truncate_handoff_preview(result_text, 200);
    let body = if result_text.len() <= crate::services::ai_orchestrator_mcp::WAKE_INLINE_MAX_BYTES {
        result_text.to_string()
    } else {
        format!(
            "{}\n\n（结果超过 16KB 已截断展示）完整结果请调用 tb_task_status({{\"taskId\":\"{}\"}}) 或 tb_session_read({{\"sessionId\":\"{}\"}}) 读取。",
            result_text.chars().take(1_200).collect::<String>(),
            origin.task_id,
            child_id,
        )
    };
    let status_desc = match status_label {
        "completed" => "已完成",
        "failed" => "执行失败",
        _ => "已中断/停止",
    };
    let prompt = format!(
        "<delegation_result task_id=\"{}\" child_session_id=\"{}\" status=\"{}\">\n委托子任务「{}」（{}）{}。以下为其最终报告：\n\n{}\n</delegation_result>\n\n请审阅上述子任务结果并继续推进原计划：如需进入下一阶段（如派发审核、返工修正或汇总结论），请继续使用编排工具，不要重复派发已完成且无需返工的任务。",
        origin.task_id, child_id, status_label, child_title, delegated_role_label(&origin.role), status_desc, body,
    );
    (prompt, detail_preview)
}

fn wake_parent_once(child_cell: &Cell, owner: &str, expected_origin: &AiDelegationOrigin) -> Result<()> {
    // 第一段：原子标记 result_acked（持子锁期间绝不碰父锁），防重复唤醒。
    let (child_title, status_label, result_text, parent_id, task_id, origin_clone) = {
        let _control = child_cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
        let mut data = child_cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if !DELEGATION_TERMINAL_CHILD_STATUSES.contains(&data.status.as_str()) { return Ok(()); }
        let origin = match data.delegated_from.as_ref() {
            Some(o) if o.task_id == expected_origin.task_id && o.wake_mode == "async" && !o.result_acked => o.clone(),
            _ => return Ok(()),
        };
        let label = mapped_child_agent_status(&data.status);
        let result = last_assistant_text(&data).or_else(|| data.error.clone()).unwrap_or_else(|| "子会话已结束，未产生文本结果。".into());
        if let Some(o) = data.delegated_from.as_mut() { o.result_acked = true; }
        touch(&mut data);
        persist_data(child_cell, &data)?;
        (data.title.clone(), label, result, origin.parent_session_id.clone(), origin.task_id.clone(), origin)
    };
    emit_update(child_cell);

    let (wake_prompt, detail_preview) = build_wake_prompt(child_cell_id(child_cell).as_str(), &origin_clone, &child_title, status_label, &result_text);
    // 第二段：向父会话时间线写入紧凑唤醒分隔条。
    let parent_cell = load(&parent_id, owner)?;
    {
        let mut pdata = parent_cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        {
            let msg_id = format!("sys-wake-{task_id}-{}", Uuid::new_v4().simple());
            pdata.messages.push(AiMessage { tool_running: false,
                id: msg_id,
                role: "system".into(),
                text: format!("子任务「{child_title}」结果已回流主会话"),
                created_at: chrono::Utc::now().timestamp_millis(),
                skill_name: None, subagent: None, subagent_key: None, model_switch: None,
                images: Vec::new(), todo: false,
                system_notice: Some(AiSystemNotice {
                    kind: "delegationWake".into(),
                    title: format!("子任务「{child_title}」{}，已唤醒主会话", if status_label == "completed" { "已完成" } else { "已结束" }),
                    detail: Some(detail_preview),
                    decision: None,
                    child_session_id: Some(child_cell_id(child_cell)),
                }),
                agent_provider: None,
            });
            touch(&mut pdata);
            persist_data(&parent_cell, &pdata)?;
        }
    }
    emit_update(&parent_cell);

    // 第三段：投递系统唤醒输入（父空闲直接拉起回合；父正忙自动排入 pending_inputs 队尾）。
    let _ = send(&parent_id, owner, SendAiMessage {
        text: wake_prompt,
        request_id: Uuid::new_v4().to_string(),
        steer: false,
        images: Vec::new(),
        target_handoff: None,
    })?;
    Ok(())
}

fn child_cell_id(cell: &Cell) -> String {
    cell.data.lock().map(|d| d.id.clone()).unwrap_or_default()
}

fn sync_stamps() -> &'static Mutex<HashMap<String, String>> {
    static STAMPS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    STAMPS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 子会话状态同步钩子：由 `emit_update` 统一调用（不要求 AppHandle，单测同样生效）。
/// 内部严格无嵌套锁：先取子快照释放子锁，再更新父 agents 并释放父锁，最后处理唤醒。
fn on_delegated_session_event(cell: &Cell) {
    let snapshot = {
        let Ok(data) = cell.data.lock() else { return };
        let Some(origin) = data.delegated_from.clone() else { return };
        let terminal = DELEGATION_TERMINAL_CHILD_STATUSES.contains(&data.status.as_str());
        let summary = if terminal { last_assistant_text(&data).or_else(|| data.error.clone()) } else { None };
        let action = if terminal { None } else { current_tool_action(&data) };
        let tool_count = data.messages.iter().filter(|m| m.role == "tool" && !m.todo).count() as i64;
        (
            origin.clone(), data.id.clone(), data.owner.clone(), data.title.clone(), data.provider.clone(),
            data.status.clone(), data.approvals.len(), summary, action, tool_count, origin.result_acked,
        )
    };
    let (origin, child_id, owner, child_title, provider, child_status, approval_count, summary, action, tool_count, result_acked) = snapshot;
    let has_approval = child_status == "approval" || approval_count > 0;
    let mapped_status = mapped_child_agent_status(&child_status).to_string();

    let stamp = format!("{mapped_status}|{has_approval}|{action:?}|{}|{result_acked}", summary.as_deref().map(|s| s.len()).unwrap_or(0));
    let prev_stamp = sync_stamps().lock().ok().and_then(|mut map| {
        let prev = map.get(&child_id).cloned();
        map.insert(child_id.clone(), stamp.clone());
        prev
    });
    if prev_stamp.as_deref() == Some(stamp.as_str()) { return; }

    let now = chrono::Utc::now().timestamp_millis();
    let mut parent_available = false;
    if let Ok(parent_cell) = load(&origin.parent_session_id, &owner) {
        parent_available = true;
        if let Ok(mut pd) = parent_cell.data.lock() {
            if let Some(agent) = pd.agents.iter_mut().find(|a| a.task_id == origin.task_id || a.child_session_id.as_deref() == Some(child_id.as_str())) {
                agent.status = mapped_status.clone();
                agent.current_action = action;
                agent.tool_uses = Some(tool_count.max(agent.tool_uses.unwrap_or(0)));
                agent.has_pending_approval = has_approval;
                agent.last_activity_at = Some(now);
                if mapped_status != "running" {
                    agent.ended_at.get_or_insert(now);
                    agent.duration_ms = Some(now - agent.started_at);
                    if let Some(s) = summary.as_deref() { agent.summary = Some(truncate_handoff_preview(s, 4_000)); }
                }
                if has_approval {
                    agent.current_action = Some("等待用户审批工具调用".into());
                }
                touch(&mut pd);
                let _ = persist_data(&parent_cell, &pd);
            }
        }
        emit_update(&parent_cell);
    }

    if has_approval && !prev_stamp.as_deref().unwrap_or("").contains("|true|") {
        crate::services::app_notification_service::AppNotificationService::publish_delegation_approval(
            &child_id, &provider, &child_title,
        );
    }

    if parent_available
        && DELEGATION_TERMINAL_CHILD_STATUSES.contains(&child_status.as_str())
        && origin.wake_mode == "async"
        && !result_acked
    {
        if let Err(error) = wake_parent_once(cell, &owner, &origin) {
            eprintln!("[Delegation] 唤醒父会话 {} 失败: {}", origin.parent_session_id, error);
        }
    }
}
