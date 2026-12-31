/// 调用方持有 control 和 data 锁直到 worker 安装完成，避免队列交接时重复启动。
fn start_worker(cell: &Arc<Cell>, initial_prompt: Option<PendingInput>, control: &mut Option<WorkerHandle>) -> Result<()> {
    let is_prewarm = initial_prompt.is_none();
    let thread_name = cell.path.file_stem().and_then(|id| id.to_str())
        .map(|id| if is_prewarm { format!("ai-warm-{id}") } else { format!("ai-{id}") })
        .unwrap_or_else(|| if is_prewarm { "ai-warm".into() } else { "ai-turn".into() });
    RUNNING.fetch_add(1, Ordering::Relaxed);
    let task = RunningTask;
    let (tx, rx) = mpsc::channel();
    let worker_control = Arc::new(tx);
    let worker_id = NEXT_WORKER_ID.fetch_add(1, Ordering::Relaxed) as u64;
    let signal = Arc::new(WorkerSignal::default());
    *control = Some(WorkerHandle { id: worker_id, tx: worker_control, signal: signal.clone() });
    let worker_cell = cell.clone();
    if let Err(error) = thread::Builder::new().name(thread_name).spawn(move || {
        let _task = task;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_turn(&worker_cell, initial_prompt.as_ref(), rx, worker_id, &signal)))
            .unwrap_or_else(|_| Err("AI 执行意外结束，可以重新发送消息".into()));
        // 进程被优先停止信号打断时，管道错误统一归为用户中断。
        let result = if signal.stopped.load(Ordering::Acquire) { Err("已中断".into()) } else { result };
        match result {
            Ok(WorkerExit::Retired) => { let _ = restart_pending_after_retire(&worker_cell); }
            Ok(WorkerExit::Forced) => {},
            result => finish(&worker_cell, worker_id, result.map(|_| ())),
        }
    }) {
        *control = None;
        return Err(format!("启动 AI 任务失败：{error}"));
    }
    Ok(())
}

/// 调用方持有 control 和 data 锁直到 worker 安装完成，避免队列交接时重复启动。
fn start_turn(cell: &Arc<Cell>, next: PendingInput, control: &mut Option<WorkerHandle>) -> Result<()> {
    start_worker(cell, Some(next), control)
}

/// 预热后台 worker（不写入任何用户消息，让 CLI 进程与会话握手在用户打字期间并发完成）。
fn start_prewarm(cell: &Arc<Cell>, control: &mut Option<WorkerHandle>) -> Result<()> {
    start_worker(cell, None, control)
}

fn evict_oldest_checkpoint(data: &mut AiSession) {
    if data.turn_checkpoints.len() < 50 { return; }
    // 优先清理已不在消息列表中的孤儿 checkpoint，否则按消息顺序淘汰最早一轮。
    let alive: HashSet<&str> = data.messages.iter().map(|m| m.id.as_str()).collect();
    if let Some(orphan) = data.turn_checkpoints.keys().find(|k| !alive.contains(k.as_str())).cloned() {
        data.turn_checkpoints.remove(&orphan);
        return;
    }
    if let Some(oldest) = data.messages.iter().find_map(|m| {
        if data.turn_checkpoints.contains_key(&m.id) { Some(m.id.clone()) } else { None }
    }) {
        data.turn_checkpoints.remove(&oldest);
    }
}

/// 真正开始执行时才把队首加入聊天记录，三种 Agent 共用同一出队逻辑。
fn begin_pending_turn(data: &mut AiSession) -> Option<PendingInput> {
    if data.pending_inputs.is_empty() { return None; }
    let next = data.pending_inputs.remove(0);
    if let Some(tree_hash) = capture_git_tree_checkpoint(&data.project_path) {
        evict_oldest_checkpoint(data);
        data.turn_checkpoints.insert(next.request_id.clone(), tree_hash);
    }
    data.messages.push(AiMessage { tool_running: false, id: next.request_id.clone(), role: "user".into(), text: next.text.clone(),
        created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None, subagent_key: None, subagent: None,
        images: next.images.clone(), todo: false, system_notice: None, agent_provider: None, });
    if data.title == "新对话" { data.title = input_title(&next.text, &next.images); }
    usage::begin_turn(data);
    // 新一轮任务开始：子代理与思考快照不再对应当前上下文，清空以免残留误导；
    // 任务清单仅在上一轮已全部完成时清空，未完成时保留以支持续跑 TaskUpdate。
    reset_todos_for_new_turn(&mut data.todos); data.agents.retain(|a| a.origin.as_deref() == Some("delegated"));
    data.thinking = None;
    data.prompt_suggestion = None;
    data.queue_paused = false; data.status = "running".into(); data.error = None; data.approvals.clear(); data.result_revision = 0; touch(data);
    Some(next)
}
/// 当前回合结束后若存在运行中修改的模型/思考等级配置，则退休旧进程以便下一次消息按新配置启动。
fn retire_for_config_change(cell: &Cell, worker_id: u64) -> Result<bool> {
    if !cell.retire_after_turn.load(Ordering::Acquire) {
        return Ok(false);
    }
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    if !control.as_ref().is_some_and(|current| current.id == worker_id) {
        return Ok(true);
    }
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if data.status != "idle" || !data.approvals.is_empty() {
        return Ok(false);
    }
    cell.retire_after_turn.store(false, Ordering::Release);
    persist_data(cell, &data)?;
    *control = None;
    Ok(true)
}

/// 因配置变更退休旧进程后，若队列中已有待发送的用户消息，立即按新配置拉起新 worker。
fn restart_pending_after_retire(cell: &Arc<Cell>) -> Result<()> {
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    if control.is_some() {
        return Ok(());
    }
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if data.status != "idle" || data.pending_inputs.is_empty() || data.queue_paused {
        return Ok(());
    }
    let before = data.clone();
    let Some(next) = begin_pending_turn(&mut data) else {
        return Ok(());
    };
    if let Err(error) = persist_data(cell, &data).and_then(|_| start_turn(cell, next, &mut control)) {
        *data = before;
        return Err(error);
    }
    drop(data);
    drop(control);
    emit_update(cell);
    Ok(())
}

/// 常驻进程空闲后持续检查队列，覆盖结算事件之后才到达的新消息。
fn take_pending_for_acp(cell: &Cell) -> Result<Option<PendingInput>> {
    take_pending_when_ready(cell, true)
}
fn take_pending_if_idle(cell: &Cell) -> Result<Option<PendingInput>> {
    take_pending_when_ready(cell, false)
}
fn take_pending_when_ready(cell: &Cell, between_acp_turns: bool) -> Result<Option<PendingInput>> {
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !(data.status == "idle" || between_acp_turns && data.status == "running") || data.pending_inputs.is_empty() || data.queue_paused { return Ok(None); }
    let before = data.clone();
    let next = begin_pending_turn(&mut data);
    if let Err(error) = persist_data(cell, &data) { *data = before; return Err(error); }
    drop(data);
    emit_update(cell);
    Ok(next)
}
fn active_request_id(data: &AiSession) -> Option<&str> {
    data.messages.iter().rev().find(|message| message.role == "user").map(|message| message.id.as_str())
}
fn refresh_title(cell: &Cell, force: bool) {
    // 正文轮询不等待其他客户端的扫描；回合结束时等待后强制刷新。
    let summary = if force { cell.summary.lock().ok() } else { cell.summary.try_lock().ok() };
    let Some(mut summary) = summary else { return; };
    let (provider, session_id, project_path) = {
        let Ok(data) = cell.data.lock() else { return; };
        let Some(session_id) = &data.thread_id else { return; };
        (data.provider.clone(), session_id.clone(), data.project_path.clone())
    };
    let Some(title) = summary.refresh(&provider, &session_id, &project_path, force) else { return; };
    // 保存失败保留旧标题，下次轮询重试，不打断正文流。
    let _ = save_summary_title(cell, &provider, &session_id, title);
}
fn save_summary_title(cell: &Cell, provider: &str, session_id: &str, title: String) -> Result<()> {
    // 与发送、删除及回合收尾串行，避免删除后被摘要刷新重新创建。
    let _control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if data.provider != provider || data.thread_id.as_deref() != Some(session_id) || data.title == title {
        return Ok(());
    }
    if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
    let previous_title = std::mem::replace(&mut data.title, title);
    let previous_revision = data.revision;
    // 只更新标题与版本；正文继续变化不会导致摘要丢失，也不改变列表活动顺序。
    data.revision = data.revision.saturating_add(1);
    let outcome = match persist_data(cell, &data) {
        Ok(()) => Ok(()),
        Err(error) => { data.title = previous_title; data.revision = previous_revision; Err(error) }
    };
    drop(data);
    drop(_control);
    emit_update(cell);
    outcome
}
fn finish(cell: &Arc<Cell>, worker_id: u64, result: Result<()>) {
    finish_with_starter(cell, worker_id, result, start_turn);
}

fn finish_with_starter(
    cell: &Arc<Cell>, worker_id: u64, result: Result<()>,
    start: impl FnOnce(&Arc<Cell>, PendingInput, &mut Option<WorkerHandle>) -> Result<()>,
) {
    let succeeded = result.is_ok();
    let Ok(mut control) = cell.control.lock() else { return; };
    // 强制结束已经摘掉旧 worker；它迟到返回时不能再改状态、清错误或启动队列。
    if !control.as_ref().is_some_and(|worker| worker.id == worker_id) { return; }
    let Ok(mut data) = cell.data.lock() else { return; };
    let was_active = matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping");
    // 回调先拿到锁时，子会话已确认投递，但失败的旧 worker 不会再出队。
    // 只接续尚未消费的回流消息：原回合可能已经派发或执行过工具，不能重跑。
    let resume_callback = !data.pending_inputs.is_empty()
        && matches!(data.status.as_str(), "running" | "background")
        && !data.queue_paused && data.approvals.is_empty()
        && result.as_ref().is_err_and(|err| is_delegation_provider_outage(err))
        && only_pending_delegation_results(&data);
    data.approvals.clear();
    usage::finish_turn(&mut data);
    // 进程已退出：不再会有 task_* 事件，仍在「执行中」的子代理就地置终态。
    settle_agents(&mut data, "stopped");
    // 思考实时状态随回合结束清空（它是过程量，不是聊天记录）。
    thinking_clear(&mut data);
    // 进程退出后不再会有工具输出或结果事件，所有仍在执行标记一律收束，避免卡片永久转圈。
    for item in data.messages.iter_mut() { item.tool_running = false; }
    match result {
        Ok(()) => { data.status = "idle".into(); data.error = None; }
        Err(error) => {
            if !was_active && data.status == "idle" && data.pending_inputs.is_empty() {
                // 预热 worker 在用户发送消息前退出/超时：静默清理句柄，不污染空闲会话 UI。
                *control = None;
                return;
            }
            data.status = if error == "已中断" { "interrupted" } else { "error" }.into();
            data.error = Some(error);
            if !data.pending_inputs.is_empty() { data.queue_paused = true; }
        }
    }
    touch(&mut data);
    // 空闲常驻进程退出时不重复生成正常完成事件。
    if was_active || data.status != "idle" { data.result_revision = data.revision; }
    *control = None;
    let settled = data.clone();
    // 收尾、出队、持久化与安装下一回合共用锁，其他发送不能插入交接窗口。
    let next = if succeeded || resume_callback { begin_pending_turn(&mut data) } else { None };
    let started = persist_data(cell, &data).and_then(|_| {
        if let Some(next) = next { start(cell, next, &mut control) } else { Ok(()) }
    });
    if let Err(error) = started {
        // 保存或启动失败时还原队列，消息不会被提前移出或写入聊天记录。
        *data = settled;
        data.status = "error".into(); data.error = Some(error);
        if !data.pending_inputs.is_empty() { data.queue_paused = true; }
        touch(&mut data);
        data.result_revision = data.revision;
        let _ = persist_data(cell, &data);
    }
    // 回合收尾后立即推送最终状态：解锁后再发，避免事件回调与状态锁互等。
    drop(data);
    drop(control);
    emit_update_immediate(cell);
    // 正文终态先推送，中断路径不再被标题扫描拖住。
    if succeeded { refresh_title(cell, true); }
}
fn update(cell: &Cell, action: impl FnOnce(&mut AiSession)) {
    if let Ok(mut data) = cell.data.lock() { action(&mut data); touch(&mut data); }
    emit_update(cell);
}
fn update_usage(cell: &Cell, action: impl FnOnce(&mut AiSession) -> bool) {
    let changed = if let Ok(mut data) = cell.data.lock() {
        if action(&mut data) {
            touch(&mut data);
            true
        } else {
            false
        }
    } else {
        false
    };
    if changed {
        emit_update(cell);
    }
}
fn message(cell: &Cell, key: &str, role: &str, text: &str, append: bool) {
    if text.is_empty() { return; }
    update(cell, |data| {
        // 倒序查找：流式增量命中的几乎总是尾部消息，长会话下避免逐 token 全表扫描。
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            if append { item.text.push_str(text); } else { item.text = text.into(); }
        } else {
            let agent_provider = if role == "assistant" { Some(data.provider.clone()) } else { None };
            data.messages.push(AiMessage { tool_running: false, id: key.into(), role: role.into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: false, system_notice: None, agent_provider });
        }
    });
}
/// 工具消息写入：除正文外同步维护 `tool_running` 执行态（Codex 单条命令聚合消息、ACP 状态更新）。
fn message_tool_running(cell: &Cell, key: &str, text: &str, running: bool) {
    if text.is_empty() { return; }
    update(cell, |data| {
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            item.text = text.into();
            item.tool_running = running;
        } else {
            data.messages.push(AiMessage { tool_running: running, id: key.into(), role: "tool".into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: false, system_notice: None, agent_provider: None, });
        }
    });
}
/// 只翻转已有工具调用消息的运行态（如 Claude 收到 tool_result 后关闭对应 Bash 的转圈），有变化才推送。
fn set_tool_message_running(cell: &Cell, key: &str, running: bool) {
    let changed = if let Ok(mut data) = cell.data.lock() {
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            if item.tool_running != running {
                item.tool_running = running;
                touch(&mut data);
                true
            } else { false }
        } else { false }
    } else { false };
    if changed { emit_update(cell); }
}
fn message_tool_subagent_running(cell: &Cell, key: &str, group: &str, text: &str, agent: &str, running: bool) {
    if text.is_empty() { return; }
    update(cell, |data| {
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            item.text = text.into();
            item.tool_running = running;
            item.subagent = Some(agent.into());
            item.subagent_key = Some(group.into());
        } else {
            data.messages.push(AiMessage { tool_running: running, id: key.into(), role: "tool".into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None,
                subagent: Some(agent.into()), subagent_key: Some(group.into()), images: Vec::new(), todo: false, system_notice: None, agent_provider: None, });
        }
    });
}
/// TodoWrite 的工具调用/结果消息：正文原样保留（历史恢复据此回填清单），
/// 只打 `todo` 标记让前端跳过渲染。
fn message_todo(cell: &Cell, key: &str, role: &str, text: &str) {
    if text.is_empty() { return; }
    update(cell, |data| {
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            item.text = text.into();
            item.todo = true;
        } else {
            data.messages.push(AiMessage { tool_running: false, id: key.into(), role: role.into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None,
                subagent_key: None, subagent: None, images: Vec::new(), todo: true, system_notice: None, agent_provider: None, });
        }
    });
}
/// TodoWrite 的 `input.todos` → 会话任务清单（全量快照，直接整体替换）。
/// 未知 status 归一为 pending：前端只认识三种状态，多出来的值会被渲染成空行。
fn parse_todos(value: &Value) -> Vec<AiTodo> {
    value.as_array().map(|items| items.iter().filter_map(|item| {
        let content = item["content"].as_str()?.trim();
        if content.is_empty() { return None; }
        Some(AiTodo {
            id: None,
            content: content.to_string(),
            status: normalize_todo_status(item["status"].as_str()).unwrap_or_else(|| "pending".into()),
            active_form: item["activeForm"].as_str().map(str::trim)
                .filter(|text| !text.is_empty()).map(str::to_string), owner_agent: None,
        })
    }).collect()).unwrap_or_default()
}

/// 任务状态归一：`TaskUpdate` 与 `TodoWrite` 共用同一条映射，未知值返回 None（不改动）。
fn normalize_todo_status(status: Option<&str>) -> Option<String> {
    Some(match status? {
        "completed" => "completed", "in_progress" | "inProgress" | "running" => "in_progress",
        "pending" | "not_started" => "pending",
        _ => return None,
    }.to_string())
}

/// `TaskCreate` 的调用先记住内容，等结果里的真实任务号回来再落位。
enum PendingTaskCall {
    Create { content: String, active_form: Option<String> },
}

/// 新回合开始时整理任务清单：上一轮全部完成时清空，
/// 仍有未完成条目（例如中断后发「继续」）则保留，避免后续 `TaskUpdate` 落空。
fn reset_todos_for_new_turn(todos: &mut Vec<AiTodo>) {
    if todos.iter().all(|todo| todo.status == "completed") {
        todos.clear();
    }
}

/// 归一化任务编号：`"#15"` / `" 15 "` → `Some("15")`。
fn normalize_task_id(task_id: &str) -> Option<String> {
    let trimmed = task_id.trim().trim_start_matches('#').trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// 任务编号在清单里的位置：优先按 `AiTodo::id` 精确匹配（跨回合编号自增时不会越界或错位）；
/// 仅在旧快照完全未记录 `id` 时，回落到 1-based 下标兼容历史数据。
fn task_position(todos: &[AiTodo], task_id: &str) -> Option<usize> {
    let normalized = normalize_task_id(task_id)?;
    if let Some(index) = todos.iter().position(|todo| todo.id.as_deref() == Some(normalized.as_str())) {
        return Some(index);
    }
    if todos.iter().all(|todo| todo.id.is_none()) {
        let number: usize = normalized.parse().ok()?;
        let index = number.checked_sub(1)?;
        return (index < todos.len()).then_some(index);
    }
    None
}

/// 写入或更新 `TaskCreate` 产生的任务条目：记录真实编号，并发乱序返回时按数字编号归位。
fn upsert_task_todo(todos: &mut Vec<AiTodo>, task_id: Option<String>, content: String, active_form: Option<String>) {
    let normalized_id = task_id.as_deref().and_then(normalize_task_id);
    let todo = AiTodo { id: normalized_id.clone(), content, status: "pending".into(), active_form, owner_agent: None, };
    if let Some(id) = normalized_id.as_deref() {
        if let Some(index) = task_position(todos, id) {
            todos[index] = todo;
            return;
        }
        let insert_at = id.parse::<usize>().ok().and_then(|num| {
            todos.iter().position(|existing| {
                existing.id.as_deref().and_then(|eid| eid.parse::<usize>().ok()).is_some_and(|eid| eid > num)
            })
        });
        match insert_at {
            Some(pos) => todos.insert(pos, todo),
            None => todos.push(todo),
        }
    } else {
        todos.push(todo);
    }
}

/// `TaskUpdate` 的增量更新：支持按真实编号改字段，以及 `status == "deleted"` 删除条目。
fn apply_task_update(
    todos: &mut Vec<AiTodo>,
    task_id: &str,
    raw_status: Option<&str>,
    subject: Option<String>,
    active_form: Option<String>,
) {
    let Some(index) = task_position(todos, task_id) else { return; };
    if raw_status.map(str::trim) == Some("deleted") {
        todos.remove(index);
        return;
    }
    apply_todo_patch(&mut todos[index], normalize_todo_status(raw_status), subject, active_form);
}

/// `TaskUpdate` 的增量补丁：只改请求里出现的字段。
fn apply_todo_patch(todo: &mut AiTodo, status: Option<String>, subject: Option<String>, active_form: Option<String>) {
    if let Some(status) = status { todo.status = status; }
    if let Some(subject) = subject { todo.content = subject; }
    if let Some(active_form) = active_form { todo.active_form = Some(active_form); }
}

/// 任务类工具名（TodoWrite 全量快照 + Task* 增量）。历史索引只保留工具名与摘要，
/// 因此这里也用于判定「这条历史消息属于任务工具」。
fn is_task_tool(name: &str) -> bool {
    matches!(name, "TodoWrite" | "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet")
}

/// 启动子代理的工具名：Claude CLI 2.1.x 起由 `Task` 改称 `Agent`，
/// 两代名字都会出现在历史会话与实时 stream-json 里。
fn subagent_tool_name(name: &str) -> bool {
    matches!(name, "Task" | "Agent")
}

/// `TaskList` 的结果解析：每行形如 `#1 [completed] 读取 AGENTS.md`。
fn parse_task_list(text: &str) -> Option<Vec<(String, String, String)>> {
    let mut rows = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix('#') else { continue };
        let (number, rest) = rest.split_once(' ')?;
        if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit()) { return None; }
        let rest = rest.trim_start();
        let Some(rest) = rest.strip_prefix('[') else { return None; };
        let (status, rest) = rest.split_once(']')?;
        let status = normalize_todo_status(Some(status.trim()))?;
        let content = rest.trim();
        if content.is_empty() { return None; }
        rows.push((number.to_string(), status, content.to_string()));
    }
    (!rows.is_empty()).then_some(rows)
}
/// 从历史消息回填任务清单：倒序找最后一条 TodoWrite 工具消息（带 `todo` 标记，
/// 或本功能上线前写入的 `tools` 角色原文），解析正文里的完整 input JSON。
/// 历史索引里的工具入参会被截断，解析失败静默跳过。
fn todos_from_messages(messages: &[AiMessage]) -> Vec<AiTodo> {
    // Task* 序列没有全量快照：正序重放调用与结果，用同一套状态机还原本轮清单。
    // 先判断是否存在 Task* 记录，避免对只有 TodoWrite 的会话白跑一遍。
    let has_task_calls = messages.iter().any(|message| message.todo && message.text.split_once('\n')
        .map(|(name, _)| name.trim()).is_some_and(is_task_tool)
        && !message.text.starts_with("TodoWrite\n"));
    if has_task_calls { return todos_from_task_calls(messages); }
    messages.iter().rev()
        .filter(|message| message.todo || (message.role == "tool" && message.text.contains("TodoWrite\n")))
        .find_map(|message| {
            // 正文可能由多段工具摘要拼接（历史预填），定位 TodoWrite 之后的第一段 JSON。
            let start = message.text.find("TodoWrite\n")? + "TodoWrite\n".len();
            let mut stream = serde_json::Deserializer::from_str(&message.text[start..]);
            let input = Value::deserialize(&mut stream).ok()?;
            input.get("todos").map(parse_todos)
        })
        .unwrap_or_default()
}

/// 历史里的 Task* 序列还原：`TaskCreate` 的调用记内容、其结果给编号，
/// `TaskUpdate` 按编号改状态，`TaskList` 结果整表校准。
/// 解析不了的条目静默跳过——历史索引会截断长文本。
fn todos_from_task_calls(messages: &[AiMessage]) -> Vec<AiTodo> {
    // 只需要 todos 一个字段：用一个空清单做载体，避免为回填构造完整会话。
    let mut todos: Vec<AiTodo> = Vec::new();
    // 尚未遇到结果的创建调用，按出现顺序排队。历史预填的 id 是 `history-{seq}`，
    // 无法与结果行按 tool_use_id 配对，因此用 FIFO 顺序消耗（CLI 总是先发调用再发结果）。
    let mut pending: std::collections::VecDeque<(String, Option<String>)> = std::collections::VecDeque::new();
    for message in messages {
        // 新一轮用户消息到达且上一轮已全部完成时清空清单，与实时状态机保持一致。
        if message.role == "user" && message.skill_name.is_none() {
            reset_todos_for_new_turn(&mut todos);
            pending.clear();
            continue;
        }
        // 任务工具的结果行本身不带 `todo` 标记（它与调用是两条独立的历史条目），
        // 因此这里既要收带标记的调用，也要收可能是结果的普通工具消息。
        let maybe_result = message.role == "tool";
        if !message.todo && !maybe_result { continue; }
        // 结果行（`Task #1 created successfully: …` / `#1 [completed] …`）没有工具名，单独认。
        if !message.text.starts_with("TaskCreate\n") && !message.text.starts_with("TaskUpdate\n")
            && !message.text.starts_with("TaskList\n") && !message.text.starts_with("TodoWrite\n") {
            // TaskList 的结果是多行 `#N [status] 标题`：整表校准并保留真实编号与已知 activeForm。
            if let Some(rows) = parse_task_list(&message.text) {
                todos = rows.into_iter().map(|(id, status, content)| {
                    let active_form = task_position(&todos, &id)
                        .and_then(|index| todos.get(index))
                        .and_then(|todo| todo.active_form.clone());
                    AiTodo { id: Some(id), content, status, active_form, owner_agent: None, }
                }).collect();
                continue;
            }
            if let Some((task_id, content)) = created_task(&message.text) {
                let active_form = pending.pop_front().and_then(|(_, active_form)| active_form);
                upsert_task_todo(&mut todos, Some(task_id), content, active_form);
            }
            continue;
        }
        // 历史里工具结果为独立消息（`Updated task #1 status`），只带编号：状态由调用里的 input 决定。
        let (name, json) = message.text.split_once('\n').unwrap_or((&message.text, ""));
        let Ok(input) = serde_json::from_str::<Value>(json.trim()) else { continue };
        match name.trim() {
            "TodoWrite" => {
                if let Some(items) = input.get("todos") {
                    todos = parse_todos(items);
                    pending.clear();
                }
            }
            "TaskCreate" => {
                let content = text_field(&input, "subject").or_else(|| text_field(&input, "content"))
                    .unwrap_or_else(|| "新任务".into());
                pending.push_back((content, text_field(&input, "activeForm")));
            }
            "TaskUpdate" => {
                let Some(task_id) = text_field(&input, "taskId").or_else(|| input["taskId"].as_i64().map(|id| id.to_string())) else { continue };
                apply_task_update(
                    &mut todos,
                    &task_id,
                    input["status"].as_str(),
                    text_field(&input, "subject"),
                    text_field(&input, "activeForm"),
                );
            }
            _ => {}
        }
    }
    // 没有编号结果的创建调用（结果被截断时）：按出现顺序补在末尾，保持可见。
    for (content, active_form) in pending {
        todos.push(AiTodo { id: None, content, status: "pending".into(), active_form, owner_agent: None, });
    }
    todos
}

/// `Task #1 created successfully: 读取 AGENTS.md` → (编号, 标题)。
fn created_task(text: &str) -> Option<(String, String)> {
    let rest = text.trim().strip_prefix("Task #")?;
    let (number, rest) = rest.split_once(" created")?;
    if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit()) { return None; }
    let title = rest.split_once(':').map(|(_, title)| title.trim()).filter(|title| !title.is_empty())?;
    Some((number.to_string(), title.to_string()))
}
fn message_with_skill(cell: &Cell, key: &str, name: &str, text: &str) {
    if text.is_empty() { return; }
    update(cell, |data| {
        if let Some(item) = data.messages.iter_mut().find(|m| m.id == key) {
            item.text = text.into();
            item.skill_name = Some(name.into());
        } else {
            data.messages.push(AiMessage { tool_running: false, id: key.into(), role: "user".into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: Some(name.into()), model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: false, system_notice: None, agent_provider: None, });
        }
    });
}
/// 流式 token 增量的静默写入：只更新数据不立即推送。
/// CLI 的 partial 流每秒可产出几十条 text_delta，逐条 emit 会造成 IPC 与前端重渲染风暴；
/// 调用方（run_claude 批处理循环）在整批事件处理完后统一 emit_update。
fn message_append_quiet(cell: &Cell, key: &str, text: &str) {
    if text.is_empty() { return; }
    if let Ok(mut data) = cell.data.lock() {
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            item.text.push_str(text);
        } else {
            let agent_provider = Some(data.provider.clone());
            data.messages.push(AiMessage { tool_running: false, id: key.into(), role: "assistant".into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: false, system_notice: None, agent_provider });
        }
        touch(&mut data);
    }
}
/// 子代理（Task 工具启动）消息：携带 subagent 标记，前端合并为可折叠的「子代理」条目。
/// 已存在的消息总是覆盖名字：流式早期可能先以兜底名 "subagent" 建立条目，
/// Task 登记的准确名称随完整消息到达。
fn message_with_subagent(cell: &Cell, key: &str, group: &str, role: &str, text: &str, agent: &str) {
    if text.is_empty() { return; }
    update(cell, |data| {
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            item.text = text.into();
            item.subagent = Some(agent.into());
            item.subagent_key = Some(group.into());
        } else {
            let agent_provider = if role == "assistant" { Some(data.provider.clone()) } else { None };
            data.messages.push(AiMessage { tool_running: false, id: key.into(), role: role.into(), text: text.into(),
                created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None,
                subagent: Some(agent.into()), subagent_key: Some(group.into()), images: Vec::new(), todo: false, system_notice: None, agent_provider });
        }
    });
}
/// 子代理消息的流式增量：静默写入，批末统一推送（同 message_append_quiet）。
/// group 为分组键（turn + parent_tool_use_id），同一子代理共享（审查 V-5）。
fn message_sub_quiet(cell: &Cell, key: &str, group: &str, text: &str, agent: &str) {
    if text.is_empty() { return; }
    if let Ok(mut data) = cell.data.lock() {
        let now = chrono::Utc::now().timestamp_millis();
        if let Some(item) = data.messages.iter_mut().rev().find(|m| m.id == key) {
            item.text.push_str(text);
            if item.subagent_key.is_none() { item.subagent_key = Some(group.into()); }
        } else {
            let agent_provider = Some(data.provider.clone());
            data.messages.push(AiMessage { tool_running: false, id: key.into(), role: "assistant".into(), text: text.into(),
                created_at: now, skill_name: None, model_switch: None,
                subagent: Some(agent.into()), subagent_key: Some(group.into()), images: Vec::new(), todo: false, system_notice: None, agent_provider });
        }
        // 流式文本增量同样刷新子代理活动时间，避免长输出期间误报停滞。
        if let Some((_, parent_id)) = group.split_once(':') {
            if let Some(entry) = data.agents.iter_mut().find(|a| a.tool_use_id.as_deref() == Some(parent_id)) {
                entry.last_activity_at = Some(now);
            }
        }
        touch(&mut data);
    }
}
/// 思考快照只保留尾部若干字符：一是思考可能长达数万字（实测单段最大 2.3 万字），
/// 每帧全量下发会撑爆 IPC；二是前端折叠态只显示最后一两句。截断点回退到最近的
/// 换行/句号，避免把半句话当成开头展示。
const THINKING_TAIL_CHARS: usize = 4000;
const THINKING_TRIM_HIGH_WATER: usize = THINKING_TAIL_CHARS + 512;

fn thinking_tail(text: &str) -> String {
    let count = text.chars().count();
    if count <= THINKING_TAIL_CHARS { return text.to_string(); }
    let drop_chars = count - THINKING_TAIL_CHARS;
    let start_byte = text.char_indices().nth(drop_chars).map_or(text.len(), |(idx, _)| idx);
    let tail = &text[start_byte..];
    // 回退到最近的段落/句子边界，最多再丢 200 字。窗口按字符数切，
    // 不能按字节切：中文一个字三字节，字节下标会落在字符中间直接 panic。
    let win_end = tail.char_indices().nth(200).map_or(tail.len(), |(idx, _)| idx);
    let window = &tail[..win_end];
    let cut = window.rfind('\n').or_else(|| window.rfind("。")).or_else(|| window.rfind('.'))
        .map(|at| at + window[at..].chars().next().map_or(0, char::len_utf8))
        .filter(|at| *at > 0);
    match cut {
        Some(at) => tail[at..].to_string(),
        None => tail.to_string(),
    }
}

/// 思考增量：静默写入会话级 `thinking` 快照，批末统一推送
/// （与 message_append_quiet 同一套节流，思考 delta 的频率同样是 token 级）。
/// 子代理的思考不记录：那属于子代理抽屉的内容，混进主线程快照会让用户分不清
/// 「主线程在等子代理」和「主线程自己在想」。
fn thinking_append_quiet(cell: &Cell, text: &str) {
    if text.is_empty() { return; }
    if let Ok(mut data) = cell.data.lock() {
        let now = chrono::Utc::now().timestamp_millis();
        match data.thinking.as_mut() {
            Some(thinking) if thinking.active => {
                thinking.text.push_str(text);
                thinking.total_chars += text.chars().count() as u64;
                thinking.updated_at = now;
                if thinking.text.len() > THINKING_TRIM_HIGH_WATER {
                    let count = thinking.text.chars().count();
                    if count > THINKING_TRIM_HIGH_WATER {
                        let drop_chars = count - THINKING_TAIL_CHARS;
                        if let Some((start_byte, _)) = thinking.text.char_indices().nth(drop_chars) {
                            let rest = &thinking.text[start_byte..];
                            let win_end = rest.char_indices().nth(200).map_or(rest.len(), |(idx, _)| idx);
                            let window = &rest[..win_end];
                            let extra = window.rfind('\n').or_else(|| window.rfind("。")).or_else(|| window.rfind('.'))
                                .map(|at| at + window[at..].chars().next().map_or(0, char::len_utf8))
                                .filter(|at| *at > 0)
                                .unwrap_or(0);
                            thinking.text.drain(..start_byte + extra);
                        }
                    }
                }
            }
            // 上一段已结束（正文/工具已开始）：开新的一段。
            _ => {
                data.thinking = Some(crate::models::ai_chat::AiThinking {
                    text: thinking_tail(text),
                    started_at: now,
                    updated_at: now,
                    active: true,
                    blocks: data.thinking.as_ref().map_or(1, |previous| previous.blocks + 1),
                    total_chars: text.chars().count() as u64,
                });
            }
        }
        touch(&mut data);
    }
}

/// 完整快照里的整段思考：没有 delta 流可追加时，直接用这段覆盖当前思考段。
/// 已有更长的活动段时不覆盖（delta 与快照会重复到达，快照可能反而是旧的）。
fn thinking_replace_quiet(cell: &Cell, text: &str) {
    if let Ok(mut data) = cell.data.lock() {
        let chars = text.chars().count();
        let replace = match data.thinking.as_ref() {
            Some(thinking) => !thinking.active || thinking.text.chars().count() < chars,
            None => true,
        };
        if !replace { return; }
        let now = chrono::Utc::now().timestamp_millis();
        let blocks = data.thinking.as_ref().map_or(1, |previous| previous.blocks.max(1));
        data.thinking = Some(crate::models::ai_chat::AiThinking {
            text: thinking_tail(text),
            started_at: data.thinking.as_ref().map_or(now, |previous| previous.started_at),
            updated_at: now,
            active: false,
            blocks,
            total_chars: chars as u64,
        });
        touch(&mut data);
    }
}

/// 思考块结束：保留文本供前端展开回看，但标记为非活动，下次思考开新段。
fn thinking_finish(cell: &Cell) {
    if let Ok(mut data) = cell.data.lock() {
        match data.thinking.as_mut() {
            Some(thinking) if thinking.active => {
                thinking.active = false;
                thinking.updated_at = chrono::Utc::now().timestamp_millis();
                touch(&mut data);
            }
            _ => return,
        }
    }
}

/// 回合收尾时清空思考快照：它只是「此刻在做什么」的实时状态，不是聊天记录。
fn thinking_clear(data: &mut AiSession) {
    if data.thinking.take().is_some() { touch(data); }
}

/// 常驻 CLI 子进程 + 它的进程树。退出时整棵树一起回收：CLI 会派生 node / shell /
/// 子代理等后代，只杀直接子进程会留下孤儿。Windows 走 Job Object（不再 spawn
/// `taskkill`：GUI 子系统下它会弹控制台并打报错，且 PID 复用后可能杀错进程），
/// Unix 走进程组信号 + `child.kill()` 兜底。
struct Process(Option<Child>, Option<ProcessTree>, bool);
impl Process {
    fn spawn(command: &mut Command, provider: &str) -> Result<Self> {
        let child = command.spawn()
            .map_err(|e| format!("无法启动 {}，请确认服务端已安装并配置该 CLI：{e}", provider))?;
        let tree = ProcessTree::attach(&child);
        Ok(Self(Some(child), Some(tree), false))
    }
    fn terminate(&mut self) {
        if self.2 { return; }
        self.2 = true;
        if let (Some(child), Some(tree)) = (self.0.as_mut(), self.1.as_mut()) {
            tree.terminate(child);
        }
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        // 终止信号（Job 终止 / SIGKILL）同步在当前线程发出，回收线程只负责 wait
        // 清理僵尸：这样即使紧接着 app.exit(0)，进程树也已经收到终止，不会残留。
        self.terminate();
        let (Some(mut child), Some(tree)) = (self.0.take(), self.1.take()) else { return; };
        RUNNING.fetch_add(1, Ordering::Relaxed);
        if thread::Builder::new().name("ai-process-reap".into()).spawn(move || {
            let _task = RunningTask;
            let _ = child.wait();
            // tree 在此线程 Drop：关闭 job 句柄，KILL_ON_JOB_CLOSE 兜底回收任何漏网后代。
            drop(tree);
        }).is_err() {
            RUNNING.fetch_sub(1, Ordering::Relaxed);
        }
    }
}
/// 使用明确的批处理路径交给 Rust 标准库转义；不能手工拼接 cmd.exe /C，
/// 否则空格路径、引号和编排提示中的 < > 会被当作 shell 语法。
fn resolve_cli_path(path: &Path, search_dirs: &[PathBuf]) -> PathBuf {
    let names = if cfg!(windows) && path.extension().is_none() {
        vec![path.with_extension("exe"), path.with_extension("cmd"), path.with_extension("bat"), path.to_path_buf()]
    } else { vec![path.to_path_buf()] };
    if path.components().count() > 1 || path.is_absolute() {
        return names.into_iter().find(|candidate| candidate.is_file())
            .map(|candidate| std::path::absolute(&candidate).unwrap_or(candidate)).unwrap_or_else(|| path.to_path_buf());
    }
    for dir in search_dirs {
        if let Some(candidate) = names.iter().map(|name| dir.join(name)).find(|candidate| candidate.is_file()) {
            return std::path::absolute(&candidate).unwrap_or(candidate);
        }
    }
    path.to_path_buf()
}

fn cli_command_for_path(path: &Path) -> Command {
    #[cfg(windows)]
    let program = {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let batch = path.extension().and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
        let mut encoded = Vec::new();
        for unit in path.as_os_str().encode_wide() {
            // Rust 会保护批处理参数中的 %，但不会保护脚本路径。
            // 与其参数转义规则一致：插入空的动态变量展开，阻止 %PATH% 等被替换。
            if batch && unit == b'%' as u16 { encoded.extend("%%cd:~,%".encode_utf16()); }
            else { encoded.push(unit); }
        }
        std::ffi::OsString::from_wide(&encoded)
    };
    #[cfg(not(windows))]
    let program = path;
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    { use std::os::unix::process::CommandExt; command.process_group(0); }
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command
}

pub(super) fn cli_command(provider: &str) -> Command {
    let (env_key, bin_name) = match provider {
        "claude" => ("TERMINAL_BUDDY_CLAUDE_BIN", "claude"),
        "antigravity" => ("TERMINAL_BUDDY_ANTIGRAVITY_BIN", "agy"),
        _ => ("TERMINAL_BUDDY_CODEX_BIN", "codex"),
    };
    let path = std::env::var_os(env_key).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(bin_name));
    let mut search_dirs = Vec::new();
    if let Some(home) = dirs::home_dir() { search_dirs.push(home.join(".local/bin")); }
    if let Some(path) = std::env::var_os("PATH") { search_dirs.extend(std::env::split_paths(&path)); }
    cli_command_for_path(&resolve_cli_path(&path, &search_dirs))
}

const CLI_STDERR_CAP: usize = 16 * 1024;

fn append_cli_stderr(bytes: &mut Vec<u8>, chunk: &[u8]) {
    bytes.extend_from_slice(chunk);
    if bytes.len() <= CLI_STDERR_CAP { return; }
    let mut cut = bytes.len() - CLI_STDERR_CAP;
    let utf8 = match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(error) => error.error_len().is_none(),
    };
    if utf8 {
        // 最后一字符可以尚未读完，但截断位置不能切开已收到的 UTF-8 字符。
        while cut < bytes.len() && bytes[cut] & 0xc0 == 0x80 { cut += 1; }
    } else if cfg!(windows) {
        // GBK 的尾字节也可能像首字节，必须从头扫描到下一个完整字符边界。
        let mut boundary = 0;
        while boundary < cut {
            let paired = (0x81..=0xfe).contains(&bytes[boundary])
                && bytes.get(boundary + 1).is_some_and(|b| (0x40..=0xfe).contains(b) && *b != 0x7f);
            boundary += if paired { 2 } else { 1 };
        }
        cut = boundary;
    }
    bytes.drain(..cut);
}

fn decode_cli_stderr(bytes: &[u8]) -> String {
    // 先保留原始字节再解码，避免一次 read 恰好切开 UTF-8 / GBK 字符。
    if let Ok(text) = std::str::from_utf8(bytes) { return text.to_owned(); }
    #[cfg(windows)]
    { encoding_rs::GBK.decode(bytes).0.into_owned() }
    #[cfg(not(windows))]
    { String::from_utf8_lossy(bytes).into_owned() }
}

fn write_json(stdin: &mut impl Write, value: Value) -> Result<()> {
    serde_json::to_writer(&mut *stdin, &value).map_err(|e| e.to_string())?;
    stdin.write_all(b"\n").and_then(|_| stdin.flush()).map_err(|e| format!("AI 输入通道已关闭：{e}"))
}
/// 写入一条 Claude 用户消息。进程常驻时后续回合复用同一个 stdin，因此不能关闭它或改用 --resume。
/// CLI 以 `result` + `is_error` 返回的中断类提示：只是本段回复被打断，
/// 不该把整个会话判为失败（用户仍可继续发送）。
fn is_interrupt_notice(detail: &str) -> bool {
    let text = detail.to_ascii_lowercase();
    ["interrupt", "aborted", "cancelled", "canceled", "stopped by user"]
        .iter().any(|needle| text.contains(needle))
        || detail.contains("已中断") || detail.contains("被中断") || detail.contains("用户中断")
}

fn write_claude_user(stdin: &mut impl Write, session_id: &str, text: &str, images: &[AiImage]) -> Result<()> {
    if images.is_empty() {
        return write_json(stdin, json!({"type":"user","message":{"role":"user","content":text},
            "parent_tool_use_id":null,"session_id":session_id}));
    }
    // 带图片时改用内容块数组：文本在前，图片以 base64 内联，CLI 直接交给多模态模型。
    let mut content = Vec::with_capacity(images.len() + 1);
    if !text.is_empty() { content.push(json!({"type":"text","text":text})); }
    content.extend(claude_image_blocks(images)?);
    write_json(stdin, json!({"type":"user","message":{"role":"user","content":content},
        "parent_tool_use_id":null,"session_id":session_id}))
}
/// 当前回合任务全部结束后，把队首消息直接写入同一个 Claude 进程。
fn take_pending_for_claude(cell: &Cell, stdin: &mut impl Write) -> Result<Option<()>> {
    let (before, next, session_id) = {
        let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if !matches!(data.status.as_str(), "idle" | "background") || data.pending_inputs.is_empty() || data.queue_paused {
            return Ok(None);
        }
        let before = data.clone();
        let next = begin_pending_turn(&mut data).ok_or("没有排队中的消息")?;
        let session_id = data.thread_id.clone().unwrap_or_default();
        if let Err(error) = persist_data(cell, &data) {
            *data = before;
            return Err(error);
        }
        (before, next, session_id)
    };
    if let Err(error) = write_claude_user(stdin, &session_id, &next.text, &next.images) {
        if let Ok(mut data) = cell.data.lock() {
            *data = before;
            let _ = persist_data(cell, &data);
        }
        return Err(error);
    }
    emit_update(cell);
    Ok(Some(()))
}
/// Claude `--append-system-prompt` 入参：Windows 下 CLI 常为 .cmd，经 `cmd.exe /D /C` 转发时
/// 参数内换行会被当作命令结束符，导致提示词被截断、后续 `--resume` 等参数整段丢失；因此压成单行。
fn claude_append_system_prompt_arg(delegated: bool) -> String {
    let instructions = crate::services::ai_orchestrator_mcp::orchestration_instructions(delegated);
    #[cfg(windows)]
    { instructions.replace("\r\n", " ").replace(['\r', '\n'], " ") }
    #[cfg(not(windows))]
    { instructions.to_string() }
}

#[cfg(test)]
mod claude_launch_args_tests {
    #[test]
    fn append_system_prompt_arg_keeps_all_rules_without_newlines_on_windows() {
        for delegated in [false, true] {
            let prompt = super::claude_append_system_prompt_arg(delegated);
            let instructions = crate::services::ai_orchestrator_mcp::orchestration_instructions(delegated);
            if cfg!(windows) {
                assert!(!prompt.contains('\n') && !prompt.contains('\r'), "Windows 入参不得含换行");
                assert_eq!(prompt, instructions.replace("\r\n", " ").replace(['\r', '\n'], " "));
            } else {
                assert_eq!(prompt, instructions);
            }
        }
    }
}

struct TempMcpConfigGuard(PathBuf);
impl Drop for TempMcpConfigGuard {
    fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
}

fn run_turn(cell: &Cell, prompt: Option<&PendingInput>, controls: mpsc::Receiver<Control>, worker_id: u64, signal: &WorkerSignal) -> Result<WorkerExit> {
    signal.check()?;
    let effective_prompt: Option<PendingInput> = prompt.map(|p| {
        let handoff = cell.data.lock().ok().and_then(|mut data| {
            let ctx = data.pending_handoff_context.take()?;
            let _ = persist_data(cell, &data);
            Some(ctx)
        });
        match handoff {
            Some(ctx) => PendingInput {
                text: format!("{ctx}\n\n---\n\n{}", p.text),
                request_id: p.request_id.clone(),
                images: p.images.clone(),
            },
            None => p.clone(),
        }
    });
    let prompt = effective_prompt.as_ref();
    let session = cell.data.lock().map_err(|_| "AI 会话状态不可用")?.clone();
    // 会话级 Loopback MCP Grant：worker 退出时经 RAII Drop 自动注销 Token。
    let grant_depth = crate::services::ai_orchestrator_mcp::session_depth_for(
        &session.owner, session.delegated_from.as_ref().map(|o| o.parent_session_id.as_str()));
    let mcp_grant = crate::services::ai_orchestrator_mcp::register_session_grant(
        &session.id, &session.owner, &session.project_path, grant_depth);
    let mut _mcp_cfg_guard: Option<TempMcpConfigGuard> = None;
    let mut acp_mcp_servers: Vec<Value> = Vec::new();
    let mut orchestrate_envelope = false;
    let orchestrator_url = crate::services::ai_orchestrator_mcp::orchestrator_mcp_url();
    let mut launch = super::ai_catalog_service::prepare(
        &session.provider, session.provider_id.as_deref(), session.model.as_deref(), session.reasoning_effort.as_deref(),
    )?;
    let hooks = if session.provider == "claude" {
        let hooks = NativeClaudeHooks::register()?;
        launch.enable_claude_hooks()?;
        Some(hooks)
    } else { None };
    let permissions = super::ai_permission_service::for_agent(&session.provider)?;
    update(cell, |data| usage::configured_window(data, launch.context_window));
    let mut command = cli_command(&session.provider);
    for (key, value) in &launch.env {
        command.env(key, value);
    }
    if session.provider != "antigravity" {
        command.args(&launch.args);
    }
    // 兼容迁移前落盘的会话：spawn 前再归一化一次，避免 `//?/` / `\\?\` 让 CLI 回落 C:\Windows。
    command.current_dir(PathService::normalize_child_process_path_str(&session.project_path));
    if let Some(hooks) = &hooks { hooks.configure(&mut command); }
    if session.provider == "claude" {
        if session.plan_mode {
            command.args(&permissions.claude_args);
            command.args(["--permission-mode", "plan"]);
        } else if let Some(perm_mode) = session.permission_mode.as_deref() {
            match perm_mode {
                "bypassPermissions" => {
                    command.args(["--permission-mode", "bypassPermissions", "--disallowedTools", "EnterPlanMode"]);
                }
                "acceptEdits" => {
                    command.args(["--permission-mode", "acceptEdits"]);
                }
                "auto" => {
                    command.args(["--permission-mode", "auto"]);
                }
                "dontAsk" => {
                    command.args(["--permission-mode", "dontAsk"]);
                }
                _ => {
                    command.args(["--permission-mode", "default"]);
                }
            }
        } else {
            command.args(&permissions.claude_args);
            if permissions.claude_bypasses_permissions() {
                command.args(["--disallowedTools", "EnterPlanMode"]);
            }
        }
        command.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
            "--permission-prompt-tool", "stdio",
            // 回合结束后 CLI 基于父级缓存输出一条预测下一句提示（prompt_suggestion 消息），接近零额外开销。
            "--prompt-suggestions", "true",
            // 子代理的文本与思考默认不转发：不加这个开关时，子代理抽屉里只能看到
            // 工具调用与结果，「该子代理干了什么、说了什么」完全缺失。
            "--forward-subagent-text"]);
        // 先放线程与模型参数：Windows 下非 .exe 入口（如 npm 的 claude.cmd）经 cmd.exe /C 转发时，
        // 任何后续长参数异常都不应影响 --resume / --model 传递。
        if let Some(id) = &session.thread_id {
            command.arg("--resume").arg(id);
        } else if let Some(fork_id) = &session.fork_from_thread_id {
            command.arg("--resume").arg(fork_id).arg("--fork-session");
        }
        if let Some(model) = &session.model { command.arg("--model").arg(model); }
        if let Some(url) = &orchestrator_url {
            let cfg = serde_json::json!({
                "mcpServers": {
                    "tb-orchestrator": {
                        "type": "http",
                        "url": url,
                        "headers": { "Authorization": format!("Bearer {}", mcp_grant.token()) }
                    }
                }
            });
            let cfg_path = std::env::temp_dir().join(format!("tb-mcp-{}-{}.json", session.id, worker_id));
            if let Ok(bytes) = serde_json::to_vec(&cfg) {
                if super::atomic_file::atomic_write_private(&cfg_path, &bytes).is_ok() {
                    command.arg("--mcp-config").arg(&cfg_path);
                    _mcp_cfg_guard = Some(TempMcpConfigGuard(cfg_path));
                    command.arg("--append-system-prompt").arg(claude_append_system_prompt_arg(session.delegated_from.is_some()));
                }
            }
        }
    } else if session.provider == "antigravity" {
        if std::env::var("TERMINAL_BUDDY_ACP_MCP_BRIDGE").as_deref() != Ok("off") {
            if let Some(server) = crate::services::ai_orchestrator_mcp::acp_orchestrator_mcp_server(mcp_grant.token()) {
                acp_mcp_servers.push(server);
                orchestrate_envelope = true;
            }
        }
        command.arg("acp").args(&launch.args);
    } else {
        if session.plan_mode {
            command.args(["-a", "on-request", "-s", "read-only"]);
        } else if let Some(perm_mode) = session.permission_mode.as_deref() {
            match perm_mode {
                "bypassPermissions" => { command.args(["-a", "never", "-s", "danger-full-access"]); }
                "acceptEdits" => { command.args(["-a", "on-failure", "-s", "workspace-write"]); }
                _ => { command.args(["-a", "on-request", "-s", "workspace-write"]); }
            }
        } else {
            command.args(&permissions.codex_args);
        }
        if let Some(url) = &orchestrator_url {
            let q = |s: &str| serde_json::to_string(s).unwrap_or_default();
            command.args(["-c", &format!("mcp_servers.tb_orchestrator.url={}", q(url))]);
            command.args(["-c", &format!("mcp_servers.tb_orchestrator.http_headers.Authorization={}", q(&format!("Bearer {}", mcp_grant.token())))]);
            command.args(["-c", &format!("developer_instructions={}", q(crate::services::ai_orchestrator_mcp::orchestration_instructions(session.delegated_from.is_some())))]);
        }
        // 新旧对话均优先使用普通模式的标准提问工具；动态工具仅作补充。
        command.args(["-c", "features.default_mode_request_user_input=true"]).arg("app-server");
    }
    signal.check()?;
    let process = Arc::new(Mutex::new(Process::spawn(&mut command, &session.provider)?));
    signal.attach(&process);
    signal.check()?;
    let mut process_guard = process.lock().map_err(|_| "AI 进程状态不可用")?;
    let child = process_guard.0.as_mut().ok_or("AI 进程不可用")?;
    let stdin = child.stdin.take().ok_or("AI 输入通道不可用")?;
    let stdout = child.stdout.take().ok_or("AI 输出通道不可用")?;
    let stderr = child.stderr.take().ok_or("AI 错误通道不可用")?;
    drop(process_guard);
    let errors = Arc::new(Mutex::new(String::new()));
    let error_buffer = errors.clone();
    let (stderr_done, stderr_drained) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr); let mut buffer = [0; 2048];
        let mut bytes = Vec::new();
        while let Ok(size) = reader.read(&mut buffer) { if size == 0 { break; }
            append_cli_stderr(&mut bytes, &buffer[..size]);
            if let Ok(mut text) = error_buffer.lock() { *text = decode_cli_stderr(&bytes); }
        }
        let _ = stderr_done.send(());
    });
    let (tx, output) = mpsc::sync_channel(64);
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut bytes = Vec::new();
            let result = reader.read_until(b'\n', &mut bytes);
            match result {
                Ok(0) => break,
                Ok(_) => {
                    if let Ok(value) = serde_json::from_slice::<Value>(&bytes) { if tx.send(Ok(value)).is_err() { break; } }
                }
                Err(error) => { let _ = tx.send(Err(format!("读取 AI 输出失败：{error}"))); break; }
            }
        }
        // stdout EOF 常早于错误线程完成；短暂等待，避免立即退出时丢掉真正报错。
        let _ = stderr_drained.recv_timeout(Duration::from_millis(100));
    });
    let mut stdin = AsyncStdinWriter::new(stdin);
    if session.provider == "claude" {
        let initial_pending_results = if let Some(prompt) = prompt {
            write_claude_user(&mut stdin, session.thread_id.as_deref().unwrap_or(""), &prompt.text, &prompt.images)?;
            1
        } else {
            0
        };
        run_claude(cell, &process, stdin, controls, output, errors, hooks.as_ref().ok_or("Claude 决策 Hook 未初始化")?, worker_id, signal, initial_pending_results)
    } else if session.provider == "antigravity" {
        write_json(&mut stdin, acp::initialize_request(1))?;
        run_acp(cell, &session, prompt, &permissions, &acp_mcp_servers, orchestrate_envelope, &mut stdin, controls, output, errors, worker_id, signal)
    } else {
        write_json(&mut stdin, json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"terminal_buddy_native","version":"1.0.0"},"capabilities":{"experimentalApi":true}}}))?;
        run_codex(cell, &session, prompt, &permissions, &mut stdin, controls, output, errors, worker_id, signal)
    }
}

/// 独立后台线程写子进程 stdin：防止大块图片/消息在 OS 管道缓冲满时阻塞 worker 消费 stdout `sync_channel(64)` 形成环路死锁。
struct AsyncStdinWriter {
    tx: mpsc::Sender<Vec<u8>>,
    buf: Vec<u8>,
}

impl AsyncStdinWriter {
    fn new(mut inner: ChildStdin) -> Self {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let _ = thread::Builder::new().name("ai-stdin-writer".into()).spawn(move || {
            while let Ok(chunk) = rx.recv() {
                if inner.write_all(&chunk).is_err() || inner.flush().is_err() {
                    break;
                }
            }
        });
        Self { tx, buf: Vec::new() }
    }
}

impl Write for AsyncStdinWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = std::mem::take(&mut self.buf);
        self.tx.send(chunk).map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "CLI 输入通道已关闭"))
    }
}
fn next_output(output: &mpsc::Receiver<Result<Value>>, errors: &Mutex<String>) -> Result<Option<Value>> {
    match output.recv_timeout(Duration::from_millis(100)) {
        Ok(value) => value.map(Some),
        Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
        Err(_) => {
            let details = errors.lock().map(|e| e.clone()).unwrap_or_default();
            Err(if details.trim().is_empty() { "AI 进程已退出，未收到完成事件".into() } else { format!("AI 进程已退出：{}", details.trim()) })
        }
    }
}
#[derive(Default)]
struct ClaudeContentBlock {
    kind: String,
    started: bool,
    completed: bool,
}
#[derive(Default)]
struct ClaudeMessageBlocks {
    blocks: BTreeMap<u64, ClaudeContentBlock>,
    next_index: u64,
}
#[derive(Default)]
struct ClaudeOutputState {
    message_number: u64,
    current_message: String,
    messages: HashMap<String, ClaudeMessageBlocks>,
    seen_uuids: HashSet<String>,
    /// Task 工具的 tool_use_id → 子代理显示名（subagent_type，缺失时回落 description）。
    /// 带 parent_tool_use_id 的消息据此打上 subagent 标记。
    subagents: HashMap<String, String>,
    /// tool_use_id → 派发子代理时的初始 Prompt。
    subagent_prompts: HashMap<String, String>,
    /// 主线程 TodoWrite 的 tool_use_id：对应的 tool_result 也要打 `todo` 标记，
    /// 与工具调用成对跳过渲染。
    todo_tools: HashSet<String>,
    /// 已通过 `system/permission_denied` 展示过明细的 tool_use_id，避免 result.permission_denials 重复提示。
    denied_tool_ids: HashSet<String>,
    /// 工具调用 id → TaskCreate/TaskUpdate 的序号：TaskCreate 的结果（`Task #1 created
    /// successfully`）是异步回来的，只能先记住"这个调用会创建任务"，等结果到达再落位。
    pending_tasks: HashMap<String, PendingTaskCall>,
    /// 子代理当前流式消息的 id（parent_tool_use_id → message id）：
    /// content_block 事件不带 message id，只能从 message_start 记住。
    current_sub_messages: HashMap<String, String>,
    /// 仍在等待 tool_result 的 shell 命令（tool_use_id, subagent parent）：驱动调用卡片运行态，
    /// 并把 progress / tool_progress 实时输出归属到对应命令。
    pending_shell_tools: Vec<(String, Option<String>)>,
    /// tool_use_id → 已累计的命令输出缓冲：CLI 增量 progress 先累积再按全量快照下发，前端无需去重。
    progress_buffers: HashMap<String, String>,
    response_start: usize,
    response_number: u64,
    response_completed: bool,
    usage: usage::ClaudeUsageTracker,
}
/// 事件顶层的 `parent_tool_use_id`：Skill（forked-command- 前缀）与空值之外即子代理归属。
fn subagent_parent(value: &Value) -> Option<&str> {
    value["parent_tool_use_id"].as_str()
        .filter(|parent| !parent.is_empty() && !parent.starts_with("forked-command-"))
}
