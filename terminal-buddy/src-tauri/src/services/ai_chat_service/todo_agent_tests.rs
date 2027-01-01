use super::*;

fn cell() -> Cell {
    let data = serde_json::from_value(json!({
        "id": "todo-test", "title": "任务面板", "provider": "claude", "projectPath": ".",
        "model": null, "status": "running", "messages": [], "approvals": [], "error": null,
        "updatedAt": 0, "revision": 0,
    })).unwrap();
    Cell { data: Mutex::new(data), control: Mutex::new(None), retire_after_turn: AtomicBool::new(false), merging: AtomicBool::new(false), persist_lock: Mutex::new(0), summary: Mutex::default(),
        emitted: Mutex::default(), emit_gate: Mutex::default(), emit_serial: Mutex::new(()), weak_self: OnceLock::new(),
        deleted: AtomicBool::new(false), last_access: AtomicU64::new(0), path: PathBuf::new() }
}

fn todo_use(id: &str, todos: Value) -> Value {
    json!({"type": "assistant", "message": {"id": format!("m-{id}"), "content": [
        {"type": "tool_use", "id": id, "name": "TodoWrite", "input": {"todos": todos}}
    ]}})
}

fn task_event(subtype: &str, extra: Value) -> Value {
    let mut base = json!({"type": "system", "subtype": subtype});
    if let (Some(map), Some(fields)) = (base.as_object_mut(), extra.as_object()) {
        for (key, value) in fields { map.insert(key.clone(), value.clone()); }
    }
    base
}

#[test]
fn todowrite_replaces_whole_snapshot_and_marks_message() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    apply_claude_event(&cell, "t", &mut state, &todo_use("a", json!([
        {"content": "读代码", "status": "completed", "activeForm": "读代码"},
        {"content": "写解析", "status": "in_progress", "activeForm": "正在写解析"},
    ]))).unwrap();
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.todos.len(), 2);
        assert_eq!(data.todos[1].status, "in_progress");
        assert_eq!(data.todos[1].active_form.as_deref(), Some("正在写解析"));
        let message = data.messages.iter().find(|m| m.id == "t-tool-a").expect("应写入工具消息");
        assert!(message.todo, "工具消息应带 todo 标记");
        assert!(message.text.contains("TodoWrite"), "正文需保留原文供恢复");
    }
    // 第二次调用是新的全量快照：不叠加、不残留旧条目。
    apply_claude_event(&cell, "t", &mut state, &todo_use("b", json!([
        {"content": "收尾", "status": "pending"},
    ]))).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.todos.len(), 1);
    assert_eq!(data.todos[0].content, "收尾");
}

#[test]
fn todowrite_empty_array_clears_and_unknown_status_is_pending() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    apply_claude_event(&cell, "t", &mut state, &todo_use("a", json!([
        {"content": "甲", "status": "weird"}, {"content": "  ", "status": "pending"},
    ]))).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.todos.len(), 1, "空白 content 被丢弃");
    assert_eq!(data.todos[0].status, "pending", "未知状态归一为 pending");
    drop(data);
    apply_claude_event(&cell, "t", &mut state, &todo_use("b", json!([]))).unwrap();
    assert!(cell.data.lock().unwrap().todos.is_empty(), "空数组清空清单");
}

#[test]
fn todowrite_result_is_also_marked() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    apply_claude_event(&cell, "t", &mut state, &todo_use("a", json!([{"content": "甲", "status": "pending"}]))).unwrap();
    apply_claude_event(&cell, "t", &mut state, &json!({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "a", "content": "Todos modified"}
    ]}})).unwrap();
    let data = cell.data.lock().unwrap();
    let result = data.messages.iter().find(|m| m.id == "t-result-a").expect("应写入结果消息");
    assert!(result.todo, "TodoWrite 的结果消息同样不渲染");
    // 普通工具结果不受影响。
    drop(data);
    apply_claude_event(&cell, "t", &mut state, &json!({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "zzz", "content": "ok"}
    ]}})).unwrap();
    assert!(!cell.data.lock().unwrap().messages.iter().find(|m| m.id == "t-result-zzz").unwrap().todo);
}

#[test]
fn todos_backfill_from_tool_message() {
    let message = |id: &str, text: &str, todo: bool| AiMessage { tool_running: false,
        id: id.into(), role: "tool".into(), text: text.into(), created_at: 0,
        skill_name: None, model_switch: None, subagent_key: None, subagent: None,
        images: Vec::new(), todo, system_notice: None, agent_provider: None,
    };
    // 旧会话没有 todo 标记：正文里能找到 TodoWrite 也能回填。
    let history = vec![
        message("a", "TodoWrite\n{\"todos\":[{\"content\":\"甲\",\"status\":\"completed\"}]}", false),
        message("b", "TodoWrite\n{\"todos\":[{\"content\":\"乙\",\"status\":\"in_progress\"}]}", true),
    ];
    let todos = todos_from_messages(&history);
    assert_eq!(todos.len(), 1);
    assert_eq!(todos[0].content, "乙", "取最后一次快照");
    // 被截断的 JSON 静默跳过，不影响会话加载。
    assert!(todos_from_messages(&[message("c", "TodoWrite\n{\"todos\":[{\"content\":\"截", true)]).is_empty());
    assert!(todos_from_messages(&[]).is_empty());
}

#[test]
fn agent_lifecycle_start_update_notify() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    agents.observe(&cell, &task_event("task_started", json!({
        "task_id": "task-1", "tool_use_id": "tool-1", "subagent_type": "Explore",
        "description": "找代码", "is_backgrounded": true, "spawn_depth": 1,
    })));
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.agents.len(), 1);
        let agent = &data.agents[0];
        assert_eq!(agent.name, "Explore");
        assert_eq!(agent.status, "running");
        assert!(agent.background);
        assert_eq!(agent.tool_use_id.as_deref(), Some("tool-1"));
    }
    agents.observe(&cell, &task_event("task_updated", json!({
        "task_id": "task-1", "patch": {"status": "completed", "end_time": 1},
    })));
    assert_eq!(cell.data.lock().unwrap().agents[0].status, "completed");
    // 迟到的事件不能把已结束的代理复活。
    agents.observe(&cell, &task_event("task_started", json!({"task_id": "task-1", "subagent_type": "Explore"})));
    agents.observe(&cell, &task_event("task_updated", json!({"task_id": "task-1", "patch": {"status": "running"}})));
    assert_eq!(cell.data.lock().unwrap().agents[0].status, "completed");
    // 通知补上 summary 与用量。
    agents.observe(&cell, &task_event("task_notification", json!({
        "task_id": "task-1", "status": "failed", "summary": "没找到",
        "usage": {"duration_ms": 1200, "tool_uses": 3},
    })));
    let data = cell.data.lock().unwrap();
    let agent = &data.agents[0];
    assert_eq!(agent.status, "failed");
    assert_eq!(agent.summary.as_deref(), Some("没找到"));
    assert_eq!(agent.duration_ms, Some(1200));
    assert_eq!(agent.tool_uses, Some(3));
    assert!(agent.ended_at.is_some());
}

#[test]
fn agent_snapshot_settles_missing_entries_and_filters_noise() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    let snapshot = |tasks: Value| task_event("background_tasks_changed", json!({"tasks": tasks}));
    agents.observe(&cell, &snapshot(json!([
        {"task_id": "a", "status": "running", "subagent_type": "Explore"},
        {"task_id": "noise", "status": "running", "ambient": true},
        {"task_id": "hidden", "status": "running", "skip_transcript": true},
    ])));
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.agents.len(), 1, "ambient / skip_transcript 不进面板");
        assert_eq!(data.agents[0].task_id, "a");
    }
    // 快照重放：不重复、不复活、不覆盖已落定的耗时。
    agents.observe(&cell, &snapshot(json!([{"task_id": "a", "status": "running"}])));
    assert_eq!(cell.data.lock().unwrap().agents.len(), 1);
    // 快照里消失 → 置 stopped 而不是删除（历史仍要给人看）。
    agents.observe(&cell, &snapshot(json!([])));
    let data = cell.data.lock().unwrap();
    assert_eq!(data.agents.len(), 1);
    assert_eq!(data.agents[0].status, "stopped");
    assert!(data.agents[0].ended_at.is_some());
}

#[test]
fn awaited_agents_stay_visible_but_out_of_background_count() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    let mut tasks = ClaudeBackgroundTasks::default();
    let started = task_event("task_started", json!({
        "task_id": "aw", "subagent_type": "Plan", "awaited": true, "is_backgrounded": false,
    }));
    tasks.observe(&cell, "t", &started);
    agents.observe(&cell, &started);
    assert_eq!(cell.data.lock().unwrap().agents.len(), 1, "awaited 也是被派发的子代理");
    assert!(tasks.tasks.is_empty(), "awaited 不占用后台任务计数");
}

#[test]
fn stale_run_frames_are_dropped() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    let snapshot = |tasks: Value| task_event("background_tasks_changed", json!({"tasks": tasks}));
    agents.observe(&cell, &snapshot(json!([
        {"task_id": "a", "run_id": "run-0002", "status": "running", "subagent_type": "Explore"},
    ])));
    // 一个属于更早 run 的迟到帧：run_id 字典序更小，整帧丢弃。
    agents.observe(&cell, &task_event("task_notification", json!({
        "task_id": "a", "run_id": "run-0001", "status": "completed",
    })));
    assert_eq!(cell.data.lock().unwrap().agents[0].status, "running", "旧 run 的结论不能生效");
    agents.observe(&cell, &task_event("task_notification", json!({
        "task_id": "a", "run_id": "run-0003", "status": "completed",
    })));
    assert_eq!(cell.data.lock().unwrap().agents[0].status, "completed");
}

#[test]
fn patch_without_status_still_updates_background_flag() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    agents.observe(&cell, &task_event("task_started", json!({
        "task_id": "a", "subagent_type": "Explore", "is_backgrounded": false,
    })));
    assert!(!cell.data.lock().unwrap().agents[0].background);
    agents.observe(&cell, &task_event("task_updated", json!({
        "task_id": "a", "patch": {"is_backgrounded": true},
    })));
    let data = cell.data.lock().unwrap();
    assert!(data.agents[0].background, "转后台的补丁即使不带 status 也要生效");
    assert_eq!(data.agents[0].status, "running");
}

#[test]
fn background_shell_tasks_are_not_listed_as_subagents() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    // CLI 对后台 Bash 命令也下发同构的 task_* 事件：它不是子代理，不能进 chip 带，
    // 否则点开只有空抽屉（用户报障的成因之一）。
    agents.observe(&cell, &task_event("task_started", json!({
        "task_id": "bash-1", "tool_use_id": "tool-bash", "description": "后台运行 sleep 60",
        "is_backgrounded": true, "task_type": "local_bash",
    })));
    assert!(cell.data.lock().unwrap().agents.is_empty(), "后台命令不进子代理面板");
    // 子代理的 task_type 是 local_agent：必须保留，并记录类型供前端判断。
    agents.observe(&cell, &task_event("task_started", json!({
        "task_id": "agent-1", "tool_use_id": "tool-agent", "subagent_type": "Explore",
        "description": "找代码", "task_type": "local_agent",
    })));
    let data = cell.data.lock().unwrap();
    assert_eq!(data.agents.len(), 1);
    assert_eq!(data.agents[0].task_type.as_deref(), Some("local_agent"));
    // 快照同样要剔除后台命令。
    drop(data);
    agents.observe(&cell, &task_event("background_tasks_changed", json!({"tasks": [
        {"task_id": "bash-2", "status": "running", "task_type": "local_bash"},
        {"task_id": "agent-1", "status": "running", "task_type": "local_agent"},
    ]})));
    assert_eq!(cell.data.lock().unwrap().agents.len(), 1);
}

#[test]
fn subagent_tool_alias_registers_display_name() {
    // 新版 CLI 的子代理工具叫 `Agent`：漏认时子代理消息会回落成通用名。
    assert!(subagent_tool_name("Agent"));
    assert!(subagent_tool_name("Task"));
    assert!(!subagent_tool_name("Bash"));
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    let event = json!({"type": "assistant", "message": {"id": "m-1", "content": [
        {"type": "tool_use", "id": "toolu-agent", "name": "Agent",
         "input": {"subagent_type": "Explore", "description": "检索代码"}}
    ]}});
    apply_claude_event(&cell, "turn", &mut state, &event).unwrap();
    let sub = json!({"type": "assistant", "parent_tool_use_id": "toolu-agent",
        "message": {"id": "sub-1", "content": [{"type": "text", "text": "找到了"}]}});
    apply_claude_event(&cell, "turn", &mut state, &sub).unwrap();
    let data = cell.data.lock().unwrap();
    assert!(data.messages.iter().any(|message| message.subagent.as_deref() == Some("Explore")));
    assert!(data.messages.iter().all(|message| message.subagent.as_deref() != Some("subagent")));
}

#[test]
fn repeated_notifications_replace_previous_report() {
    let cell = cell();
    let mut agents = ClaudeAgents::default();
    agents.observe(&cell, &task_event("task_started", json!({"task_id": "a", "subagent_type": "Explore"})));
    agents.observe(&cell, &task_event("task_notification", json!({
        "task_id": "a", "status": "completed", "summary": "第一版", "usage": {"duration_ms": 100},
    })));
    agents.observe(&cell, &task_event("task_notification", json!({
        "task_id": "a", "status": "completed", "summary": "第二版", "usage": {"duration_ms": 200},
    })));
    let data = cell.data.lock().unwrap();
    assert_eq!(data.agents.len(), 1, "重复通知不新增条目");
    assert_eq!(data.agents[0].summary.as_deref(), Some("第二版"));
    assert_eq!(data.agents[0].duration_ms, Some(200));
}

fn task_use(id: &str, name: &str, input: Value) -> Value {
    json!({"type": "assistant", "message": {"id": format!("m-{id}"), "content": [
        {"type": "tool_use", "id": id, "name": name, "input": input}
    ]}})
}
fn task_result(id: &str, text: &str) -> Value {
    json!({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": id, "content": text}
    ]}})
}

#[test]
fn task_create_lands_after_result_reports_number() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    // 调用本身不落清单：真实任务号只在结果里出现。
    apply_claude_event(&cell, "t", &mut state,
        &task_use("a", "TaskCreate", json!({"subject": "读取 AGENTS.md", "description": "了解约定"}))).unwrap();
    assert!(cell.data.lock().unwrap().todos.is_empty());
    apply_claude_event(&cell, "t", &mut state, &task_result("a", "Task #1 created successfully: 读取 AGENTS.md")).unwrap();
    apply_claude_event(&cell, "t", &mut state,
        &task_use("b", "TaskCreate", json!({"subject": "检查 package.json"}))).unwrap();
    apply_claude_event(&cell, "t", &mut state, &task_result("b", "Task #2 created successfully: 检查 package.json")).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.todos.len(), 2);
    assert_eq!(data.todos[0].content, "读取 AGENTS.md");
    assert_eq!(data.todos[0].status, "pending");
    assert_eq!(data.todos[1].content, "检查 package.json");
    // 工具调用与结果都要打 todo 标记：正文不渲染原文。
    assert!(data.messages.iter().filter(|m| m.todo).count() == 4);
}

#[test]
fn task_update_patches_status_by_number() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    for (id, number, subject) in [("a", 1, "甲"), ("b", 2, "乙")] {
        apply_claude_event(&cell, "t", &mut state, &task_use(id, "TaskCreate", json!({"subject": subject}))).unwrap();
        apply_claude_event(&cell, "t", &mut state,
            &task_result(id, &format!("Task #{number} created successfully: {subject}"))).unwrap();
    }
    apply_claude_event(&cell, "t", &mut state,
        &task_use("c", "TaskUpdate", json!({"taskId": "1", "status": "in_progress"}))).unwrap();
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.todos[0].status, "in_progress");
        assert_eq!(data.todos[1].status, "pending");
    }
    apply_claude_event(&cell, "t", &mut state,
        &task_use("d", "TaskUpdate", json!({"taskId": "1", "status": "completed"}))).unwrap();
    assert_eq!(cell.data.lock().unwrap().todos[0].status, "completed");
    // 越界编号与未知状态都不改动清单。
    apply_claude_event(&cell, "t", &mut state,
        &task_use("e", "TaskUpdate", json!({"taskId": "9", "status": "completed"}))).unwrap();
    apply_claude_event(&cell, "t", &mut state,
        &task_use("f", "TaskUpdate", json!({"taskId": "2", "status": "weird"}))).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.todos.len(), 2);
    assert_eq!(data.todos[1].status, "pending");
}

#[test]
fn task_list_result_realigns_rows() {
    // 结果里只有编号/状态/标题：整张清单按结果重排。
    let rows = parse_task_list("#1 [completed] 读取 AGENTS.md\n#2 [pending] 检查 package.json").unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].0, "2");
    assert_eq!(rows[1].1, "pending");
    // 解析不了的内容（普通工具输出）不误伤清单。
    assert!(parse_task_list("普通输出").is_none());
    assert!(parse_task_list("").is_none());

    // 端到端：TaskList 的结果把清单校准成结果里的状态。
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    apply_claude_event(&cell, "t", &mut state, &task_use("a", "TaskCreate", json!({"subject": "甲"}))).unwrap();
    apply_claude_event(&cell, "t", &mut state, &task_result("a", "Task #1 created successfully: 甲")).unwrap();
    apply_claude_event(&cell, "t", &mut state, &task_use("l", "TaskList", json!({}))).unwrap();
    apply_claude_event(&cell, "t", &mut state, &task_result("l", "#1 [completed] 甲")).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.todos.len(), 1);
    assert_eq!(data.todos[0].status, "completed");
}

#[test]
fn task_calls_backfill_from_history() {
    let message = |id: &str, text: &str, todo: bool| AiMessage { tool_running: false,
        id: id.into(), role: "tool".into(), text: text.into(), created_at: 0,
        skill_name: None, model_switch: None, subagent_key: None, subagent: None,
        images: Vec::new(), todo, system_notice: None, agent_provider: None,
    };
    let history = vec![
        message("a", "TaskCreate\n{\"subject\":\"读取 AGENTS.md\",\"description\":\"看约定\"}", true),
        message("a-r", "Task #1 created successfully: 读取 AGENTS.md", true),
        message("b", "TaskCreate\n{\"subject\":\"检查 package.json\"}", true),
        message("b-r", "Task #2 created successfully: 检查 package.json", true),
        message("c", "TaskUpdate\n{\"taskId\":\"1\",\"status\":\"in_progress\"}", true),
        message("c-r", "Updated task #1 status", true),
        message("d", "TaskUpdate\n{\"taskId\":\"1\",\"status\":\"completed\"}", true),
    ];
    let todos = todos_from_messages(&history);
    assert_eq!(todos.len(), 2);
    assert_eq!(todos[0].content, "读取 AGENTS.md");
    assert_eq!(todos[0].status, "completed");
    assert_eq!(todos[1].content, "检查 package.json");
    assert_eq!(todos[1].status, "pending");
    // TaskList 的结果整表校准（编号 → 状态 → 标题）。
    // TaskList 的 ok 结果就是 `#1 [..]` 多行本身：往流里追加这两条后重新还原。
    let mut with_list = history;
    with_list.push(message("l", "TaskList\n{}", true));
    with_list.push(message("l-r", "#1 [pending] 读取 AGENTS.md\n#2 [completed] 检查 package.json", true));
    let todos = todos_from_messages(&with_list);
    assert_eq!(todos[0].status, "pending", "TaskList 结果把第一条改回 pending");
    assert_eq!(todos[1].status, "completed");
}

#[test]
fn task_calls_backfill_from_real_history_shape() {
    // 历史回放里调用与结果是各自独立的条目（`TaskCreate\n{json}` 与 `Task #1 created…`），
    // 且 id 为 `history-{seq}`：这是恢复会话时真正会遇到的形状。
    let entry = |id: &str, role: &str, text: &str, todo: bool| AiMessage { tool_running: false,
        id: id.into(), role: role.into(), text: text.into(), created_at: 0,
        skill_name: None, model_switch: None, subagent_key: None, subagent: None,
        images: Vec::new(), todo, system_notice: None, agent_provider: None,
    };
    let history = vec![
        entry("history-8", "tool", "TaskCreate\n{\"activeForm\":\"正在读取 AGENTS.md\",\"subject\":\"读取 AGENTS.md\"}", true),
        entry("history-9", "tool", "Task #1 created successfully: 读取 AGENTS.md", false),
        entry("history-11", "tool", "TaskCreate\n{\"activeForm\":\"正在检查包\",\"subject\":\"检查 package.json\"}", true),
        entry("history-12", "tool", "Task #2 created successfully: 检查 package.json", false),
        entry("history-16", "tool", "TaskUpdate\n{\"status\":\"in_progress\",\"taskId\":\"1\"}", true),
        entry("history-17", "tool", "Updated task #1 status", false),
        entry("history-18", "tool", "TaskUpdate\n{\"status\":\"completed\",\"taskId\":\"1\"}", true),
        entry("history-19", "tool", "Updated task #1 status", false),
    ];
    let todos = todos_from_messages(&history);
    assert_eq!(todos.len(), 2, "恢复后应有两条任务，而不是空清单");
    assert_eq!(todos[0].content, "读取 AGENTS.md");
    assert_eq!(todos[0].status, "completed");
    assert_eq!(todos[0].active_form.as_deref(), Some("正在读取 AGENTS.md"));
    assert_eq!(todos[1].content, "检查 package.json");
    assert_eq!(todos[1].status, "pending");
}

#[test]
fn settle_agents_only_closes_running_entries() {
    let mut data = cell().data.lock().map(|guard| guard.clone()).unwrap();
    data.agents = vec![
        AiAgent { task_id: "a".into(), tool_use_id: None, name: "A".into(), description: None, model: None,
            status: "running".into(), task_type: None, background: false, parent_task_id: None, depth: 1,
            started_at: 0, ended_at: None, summary: None, duration_ms: None, tool_uses: None,
            prompt: None, current_action: Some("Read a.rs".into()), last_activity_at: Some(1), origin: None, provider: None, child_session_id: None, role: None, has_pending_approval: false, worktree_isolated: false, logical_task_id: None, attempt_id: None, attempt_no: None, worktree_base_commit: None, worktree_stage: None, delivery_state: None, },
        AiAgent { task_id: "b".into(), tool_use_id: None, name: "B".into(), description: None, model: None,
            status: "completed".into(), task_type: None, background: false, parent_task_id: None, depth: 1,
            started_at: 0, ended_at: Some(5), summary: None, duration_ms: Some(5), tool_uses: None,
            prompt: None, current_action: None, last_activity_at: Some(5), origin: None, provider: None, child_session_id: None, role: None, has_pending_approval: false, worktree_isolated: false, logical_task_id: None, attempt_id: None, attempt_no: None, worktree_base_commit: None, worktree_stage: None, delivery_state: None, },
    ];
    settle_agents(&mut data, "stopped");
    assert_eq!(data.agents[0].status, "stopped");
    assert!(data.agents[0].current_action.is_none());
    assert_eq!(data.agents[1].status, "completed");
    assert_eq!(data.agents[1].duration_ms, Some(5));
}

#[test]
fn prune_drops_background_shell_agents_from_history() {
    let mut data: AiSession = serde_json::from_value(json!({
        "id": "legacy", "title": "旧会话", "provider": "claude", "projectPath": "/tmp",
        "model": null, "status": "idle", "error": null, "updatedAt": 1, "revision": 1,
        "approvals": [],
        "messages": [
            {"id": "t-tool-bash-1", "role": "tool", "text": "Bash\n{\"command\":\"sleep 60\"}", "createdAt": 0},
            {"id": "t-tool-agent-1", "role": "tool", "text": "Task\n{\"subagent_type\":\"Explore\"}", "createdAt": 0},
        ],
        "agents": [
            {"taskId": "a", "toolUseId": "bash-1", "name": "后台运行 sleep 60", "status": "completed",
             "background": true, "depth": 1, "startedAt": 0},
            {"taskId": "b", "toolUseId": "agent-1", "name": "Explore", "status": "completed",
             "background": false, "depth": 1, "startedAt": 0},
            {"taskId": "c", "name": "老记录", "status": "completed", "background": false, "depth": 1, "startedAt": 0},
        ],
    })).unwrap();
    prune_non_subagent_agents(&mut data);
    let ids: Vec<&str> = data.agents.iter().map(|agent| agent.task_id.as_str()).collect();
    assert_eq!(ids, vec!["b", "c"], "后台命令按工具名剔除，无 tool_use 的老记录保留");
}

#[test]
fn legacy_session_json_without_new_fields_still_loads() {
    let legacy: AiSession = serde_json::from_value(json!({
        "id": "old", "title": "旧会话", "provider": "claude", "projectPath": "/tmp",
        "model": null, "status": "idle", "messages": [], "approvals": [], "error": null,
        "updatedAt": 1, "revision": 1,
    })).unwrap();
    assert!(legacy.todos.is_empty());
    assert!(legacy.agents.is_empty());
    // 空集合不落盘：旧格式序列化后不应多出 null / 空数组字段。
    let value = serde_json::to_value(&legacy).unwrap();
    assert!(value.get("todos").is_none());
    assert!(value.get("agents").is_none());
}

#[test]
fn persisted_ai_session_round_trip_preserves_disk_fields_and_drops_ephemeral() {
    let original = AiSession {
        id: "sess-1".into(),
        title: "往返测试".into(),
        provider: "codex".into(),
        provider_id: Some("codex:1".into()),
        provider_name: Some("自定义".into()),
        project_path: "/tmp/proj".into(),
        model: Some("test-model".into()),
        reasoning_effort: Some("xhigh".into()),
        status: "idle".into(),
        messages: vec![AiMessage { tool_running: false,
            id: "m1".into(),
            role: "user".into(),
            text: "hello".into(),
            created_at: 42,
            skill_name: None,
            model_switch: None,
            subagent_key: None,
            subagent: None,
            images: Vec::new(),
            todo: true,
            system_notice: None, agent_provider: None,
        }],
        approvals: Vec::new(),
        error: None,
        created_at: 100,
        updated_at: 200,
        revision: 3,
        result_revision: 2,
        usage: Some(usage::initial()),
        usage_checkpoint: Some(AiTokenUsage {
            input_tokens: Some(12),
            output_tokens: Some(34),
            ..Default::default()
        }),
        owner: "alice".into(),
        thread_id: Some("thread-9".into()),
        request_ids: vec!["req-1".into()], agent_selection_requests: Default::default(), delegation_contexts: Default::default(),
        pending_inputs: vec![PendingInput {
            text: "queued".into(),
            request_id: "req-2".into(),
            images: Vec::new(),
        }],
        slash_catalog: None,
        todos: Vec::new(),
        agents: Vec::new(),
        thinking: Some(crate::models::ai_chat::AiThinking {
            text: "ephemeral".into(),
            started_at: 1,
            updated_at: 2,
            active: true,
            blocks: 1,
            total_chars: 9,
        }),
        prompt_suggestion: None,
        compactions: 2,
        desktop_open: true,
        config_options: Vec::new(),
        queue_paused: false,
        plan_mode: false,
        permission_mode: None,
        pending_handoff_context: None,
        forked_from: None,
        worktree: None,
        fork_from_thread_id: None,
        turn_checkpoints: HashMap::new(), provider_threads: std::collections::HashMap::new(), delegated_from: None, hidden_in_list: false, orchestration: None,
    };
    let bytes = serialize_persisted_session(&original).unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(value.get("thinking").is_none());
    assert!(value.get("desktopOpen").is_none());
    assert_eq!(value["owner"], "alice");
    assert_eq!(value["threadId"], "thread-9");

    let round_trip: AiSession = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(round_trip.id, original.id);
    assert_eq!(round_trip.reasoning_effort.as_deref(), Some("xhigh"));
    assert_eq!(round_trip.owner, "alice");
    assert_eq!(round_trip.thread_id.as_deref(), Some("thread-9"));
    assert_eq!(round_trip.request_ids, vec!["req-1"]);
    assert_eq!(round_trip.pending_inputs.len(), 1);
    assert_eq!(round_trip.pending_inputs[0].text, "queued");
    assert_eq!(round_trip.usage_checkpoint.as_ref().and_then(|u| u.input_tokens), Some(12));
    assert_eq!(round_trip.compactions, 2);
    assert_eq!(round_trip.messages.len(), 1);
    assert!(round_trip.messages[0].todo);
    assert!(round_trip.thinking.is_none());
    assert!(!round_trip.desktop_open);
}

#[test]
fn codex_turn_plan_updated_populates_todos() {
    let cell = cell();
    let mut state = CodexOutputState::default();
    let event = json!({
        "method": "turn/plan/updated",
        "params": {
            "plan": [
                { "step": "Read config", "status": "completed" },
                { "step": "Update parser", "status": "inProgress" },
                { "step": "Run tests", "status": "pending" }
            ]
        }
    });
    assert!(!apply_codex_event(&cell, "turn-1", &mut state, &event).unwrap());
    let data = cell.data.lock().unwrap();
    assert_eq!(data.todos.len(), 3);
    assert_eq!(data.todos[0].content, "Read config");
    assert_eq!(data.todos[0].status, "completed");
    assert_eq!(data.todos[1].content, "Update parser");
    assert_eq!(data.todos[1].status, "in_progress");
    assert_eq!(data.todos[2].status, "pending");
}

#[test]
fn subagent_captures_prompt_and_live_action_and_clears_on_complete() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    let mut agents = ClaudeAgents::default();

    let dispatch = json!({
        "type": "assistant",
        "message": {
            "id": "msg-1",
            "content": [{
                "type": "tool_use",
                "id": "toolu_sub_1",
                "name": "Agent",
                "input": { "subagent_type": "Explore", "prompt": "Find all API routes" }
            }]
        }
    });
    apply_claude_event(&cell, "turn-1", &mut state, &dispatch).unwrap();

    let started = task_event("task_started", json!({
        "task_id": "t-1",
        "tool_use_id": "toolu_sub_1",
        "subagent_type": "Explore",
        "task_type": "local_agent"
    }));
    agents.observe(&cell, &started);
    apply_claude_event(&cell, "turn-1", &mut state, &started).unwrap();

    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.agents.len(), 1);
        assert_eq!(data.agents[0].prompt.as_deref(), Some("Find all API routes"));
        assert!(data.agents[0].last_activity_at.is_some());
    }

    let sub_tool = json!({
        "type": "assistant",
        "parent_tool_use_id": "toolu_sub_1",
        "message": {
            "id": "msg-sub-1",
            "content": [{
                "type": "tool_use",
                "id": "toolu_read_1",
                "name": "Read",
                "input": { "file_path": "src/server.rs" }
            }]
        }
    });
    apply_claude_event(&cell, "turn-1", &mut state, &sub_tool).unwrap();
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.agents[0].current_action.as_deref(), Some("Read src/server.rs"));
    }

    let done = task_event("task_notification", json!({
        "task_id": "t-1",
        "status": "completed",
        "summary": "Found 12 routes"
    }));
    agents.observe(&cell, &done);
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.agents[0].status, "completed");
        assert!(data.agents[0].current_action.is_none());
        assert_eq!(data.agents[0].prompt.as_deref(), Some("Find all API routes"));
    }
}

#[test]
fn approval_receipt_formats_question_and_command() {
    let pending_cmd = AiApproval {
        id: "appr-1".into(),
        method: "item/commandExecution/requestApproval".into(),
        details: json!({ "command": "cargo test --lib" }),
    };
    let ans_cmd = AnswerAiApproval {
        approval_id: "appr-1".into(),
        decision: "accept".into(),
        answers: Value::Null,
        feedback: None,
        mode_override: None,
    };
    let msg = build_approval_receipt(&pending_cmd, &ans_cmd);
    assert_eq!(msg.role, "system");
    let notice = msg.system_notice.expect("should have system_notice");
    assert_eq!(notice.kind, "approvalReceipt");
    assert_eq!(notice.decision.as_deref(), Some("accept"));
    assert_eq!(notice.detail.as_deref(), Some("cargo test --lib"));

    // AskUserQuestion 回答回执：应使用问题标题（header / question）而非内部 question-0 键。
    let pending_q = AiApproval {
        id: "appr-q1".into(),
        method: approval::CLAUDE_HOOK_METHOD.into(),
        details: json!({
            "questions": [
                { "id": "question-0", "header": "部署环境", "question": "选择目标环境？" },
                { "id": "question-1", "question": "是否运行迁移？" }
            ]
        }),
    };
    let ans_q = AnswerAiApproval {
        approval_id: "appr-q1".into(),
        decision: "accept".into(),
        answers: json!({
            "question-0": { "answers": ["生产环境"] },
            "question-1": { "answers": ["是"] }
        }),
        feedback: None,
        mode_override: None,
    };
    let msg_q = build_approval_receipt(&pending_q, &ans_q);
    let notice_q = msg_q.system_notice.expect("question receipt");
    assert_eq!(notice_q.title, "已回答问题");
    assert_eq!(notice_q.decision.as_deref(), Some("accept"));
    assert_eq!(notice_q.detail.as_deref(), Some("部署环境: 生产环境；是否运行迁移？: 是"));

    // 跳过问题回执：同样保留问题标题摘要。
    let decline_q = AnswerAiApproval {
        approval_id: "appr-q1".into(),
        decision: "decline".into(),
        answers: Value::Null,
        feedback: None,
        mode_override: None,
    };
    let msg_declined = build_approval_receipt(&pending_q, &decline_q);
    let notice_declined = msg_declined.system_notice.expect("declined question receipt");
    assert_eq!(notice_declined.title, "已跳过问题");
    assert_eq!(notice_declined.decision.as_deref(), Some("decline"));
    assert_eq!(notice_declined.detail.as_deref(), Some("部署环境；是否运行迁移？"));

    // ACP 工具授权无 command 时回落使用 title。
    let pending_acp = AiApproval {
        id: "appr-acp".into(),
        method: acp::ACP_PERMISSION_METHOD.into(),
        details: json!({ "toolName": "execute", "title": "运行单元测试" }),
    };
    let msg_acp = build_approval_receipt(&pending_acp, &AnswerAiApproval {
        approval_id: "appr-acp".into(),
        decision: "decline".into(),
        answers: Value::Null,
        feedback: None,
        mode_override: None,
    });
    let notice_acp = msg_acp.system_notice.expect("acp receipt");
    assert_eq!(notice_acp.title, "已拒绝操作");
    assert_eq!(notice_acp.detail.as_deref(), Some("运行单元测试"));
}

#[test]
fn subagent_prompt_not_overwritten_on_resume_and_trimmed_in_realtime() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    let mut agents = ClaudeAgents::default();
    let long_prompt = "字".repeat(2500);
    let dispatch = json!({
        "type": "assistant",
        "message": {
            "id": "msg-1",
            "content": [{
                "type": "tool_use",
                "id": "toolu_long",
                "name": "Agent",
                "input": { "subagent_type": "Explore", "prompt": long_prompt }
            }]
        }
    });
    apply_claude_event(&cell, "t1", &mut state, &dispatch).unwrap();
    let started = task_event("task_started", json!({
        "task_id": "t-long", "tool_use_id": "toolu_long", "subagent_type": "Explore", "task_type": "local_agent"
    }));
    agents.observe(&cell, &started);
    apply_claude_event(&cell, "t1", &mut state, &started).unwrap();

    // resume 重发 task_started 带新 prompt 不覆盖初始 prompt。
    let resumed = task_event("task_started", json!({
        "task_id": "t-long", "tool_use_id": "toolu_long", "prompt": "resume follow-up"
    }));
    agents.observe(&cell, &resumed);
    apply_claude_event(&cell, "t1", &mut state, &resumed).unwrap();

    // 流式 text_delta 与 task_progress 都更新活动时间与当前动作。
    {
        let mut data = cell.data.lock().unwrap();
        data.agents[0].last_activity_at = Some(100);
    }
    let delta = json!({
        "type": "stream_event",
        "parent_tool_use_id": "toolu_long",
        "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "正在分析" } }
    });
    apply_claude_event(&cell, "t1", &mut state, &delta).unwrap();
    assert!(cell.data.lock().unwrap().agents[0].last_activity_at.unwrap() > 100);

    agents.observe(&cell, &task_event("task_progress", json!({
        "task_id": "t-long", "last_tool_name": "Grep"
    })));
    assert_eq!(cell.data.lock().unwrap().agents[0].current_action.as_deref(), Some("Grep"));

    // 实时帧把 prompt 截断到 2000 字符（加省略号），完整快照保持原长。
    let full = cell.data.lock().unwrap().clone();
    assert_eq!(full.agents[0].prompt.as_ref().unwrap().chars().count(), 2500);
    let mut trimmed = full.metadata();
    trimmed.trim_realtime_payload();
    let preview = trimmed.agents[0].prompt.as_ref().unwrap();
    assert_eq!(preview.chars().count(), 2001);
    assert!(preview.ends_with('…'));
}

#[test]
fn queue_pauses_on_failure_and_flush_all_merges_pending_inputs() {
    let dir = std::env::temp_dir().join(format!("tb-queue-pause-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("sess.json");
    let mut data: AiSession = serde_json::from_value(json!({
        "id": "qp-1", "title": "队列测试", "provider": "claude", "projectPath": ".",
        "model": null, "status": "running", "messages": [], "approvals": [], "error": null,
        "updatedAt": 0, "revision": 1, "resultRevision": 0, "owner": "tester",
    })).unwrap();
    data.pending_inputs = vec![
        PendingInput {
            text: "第一条指令".into(),
            request_id: "r1".into(),
            images: vec![AiImage { path: "/tmp/a.png".into(), media_type: "image/png".into(), name: "a.png".into() }],
        },
        PendingInput {
            text: "第二条补充".into(),
            request_id: "r2".into(),
            images: vec![AiImage { path: "/tmp/b.png".into(), media_type: "image/png".into(), name: "b.png".into() }],
        },
    ];
    let cell = Cell::new(data, path);
    persist(&cell).unwrap();

    // 模拟 worker 以失败结束：应置 queue_paused = true 且保留队列。
    let (tx, rx) = mpsc::channel();
    {
        let mut ctrl = cell.control.lock().unwrap();
        *ctrl = Some(WorkerHandle { id: 99, tx: Arc::new(tx), signal: Arc::new(WorkerSignal::default()) });
    }
    finish(&cell, 99, Err("网络超时".into()));
    drop(rx);
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.status, "error");
        assert!(data.queue_paused, "失败且有排队时应暂停自动出队");
        assert_eq!(data.pending_inputs.len(), 2);
    }

    // 即使状态切回 idle，只要 queue_paused 为 true，take_pending_if_idle 也不自动出队。
    {
        let mut data = cell.data.lock().unwrap();
        data.status = "idle".into();
    }
    assert!(take_pending_if_idle(&cell).unwrap().is_none(), "队列暂停时不应自动出队");

    // 挂上一个常驻 worker 后执行 flush_all：合并全部文本与图片，清除 queue_paused。
    let (tx2, rx2) = mpsc::channel();
    {
        let mut ctrl = cell.control.lock().unwrap();
        *ctrl = Some(WorkerHandle { id: 100, tx: Arc::new(tx2), signal: Arc::new(WorkerSignal::default()) });
    }
    let snapshot = flush_all_locked(&cell, false).unwrap();
    assert!(!snapshot.queue_paused);
    assert!(snapshot.pending_inputs.is_empty());
    assert_eq!(snapshot.status, "running");
    match rx2.try_recv().expect("应发送合并后的消息给 worker") {
        Control::Message { text, images, .. } => {
            assert_eq!(text, "第一条指令\n\n第二条补充");
            assert_eq!(images.len(), 2);
            assert_eq!(images[0].name, "a.png");
            assert_eq!(images[1].name, "b.png");
        }
        _ => panic!("期望收到 Control::Message"),
    }

    // 删除最后一条排队消息时自动解除 queue_paused。
    {
        let mut data = cell.data.lock().unwrap();
        data.pending_inputs.push(PendingInput { text: "仅剩一条".into(), request_id: "r3".into(), images: Vec::new() });
        data.queue_paused = true;
    }
    let after_del = change_pending_input_locked(&cell, "r3", None).unwrap();
    assert!(after_del.pending_inputs.is_empty());
    assert!(!after_del.queue_paused);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn task_update_matches_real_id_across_turns_and_supports_delete() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();

    // 第 1 轮：创建 #1~#2 并全部完成。
    for (tool_id, num, title) in [("t1", 1, "旧任务一"), ("t2", 2, "旧任务二")] {
        apply_claude_event(&cell, "turn-1", &mut state, &task_use(tool_id, "TaskCreate", json!({"subject": title}))).unwrap();
        apply_claude_event(&cell, "turn-1", &mut state,
            &task_result(tool_id, &format!("Task #{num} created successfully: {title}"))).unwrap();
        apply_claude_event(&cell, "turn-1", &mut state,
            &task_use(&format!("{tool_id}-done"), "TaskUpdate", json!({"taskId": num.to_string(), "status": "completed"}))).unwrap();
    }
    {
        let mut data = cell.data.lock().unwrap();
        data.status = "idle".into();
        // 开启新回合：上一轮全部已完成，清单应被清空。
        accept_input(&mut data, "req-2", "开始下一阶段", &[]);
        assert!(data.todos.is_empty(), "全部完成后的新回合应清空旧清单");
    }

    // 第 2 轮：CLI 任务编号跨回合继续递增（#5~#9 共 5 项，刻意让 #5 与数组长度 5 重叠以防下标误改）。
    // 同时模拟 #6 先于 #5 返回结果（并发乱序）。
    apply_claude_event(&cell, "turn-2", &mut state, &task_use("c5", "TaskCreate", json!({"subject": "任务五"}))).unwrap();
    apply_claude_event(&cell, "turn-2", &mut state, &task_use("c6", "TaskCreate", json!({"subject": "任务六"}))).unwrap();
    apply_claude_event(&cell, "turn-2", &mut state, &task_result("c6", "Task #6 created successfully: 任务六")).unwrap();
    apply_claude_event(&cell, "turn-2", &mut state, &task_result("c5", "Task #5 created successfully: 任务五")).unwrap();
    for (tool_id, num, title) in [("c7", 7, "任务七"), ("c8", 8, "任务八"), ("c9", 9, "任务九")] {
        apply_claude_event(&cell, "turn-2", &mut state, &task_use(tool_id, "TaskCreate", json!({"subject": title}))).unwrap();
        apply_claude_event(&cell, "turn-2", &mut state,
            &task_result(tool_id, &format!("Task #{num} created successfully: {title}"))).unwrap();
    }
    {
        let data = cell.data.lock().unwrap();
        let ids: Vec<Option<&str>> = data.todos.iter().map(|t| t.id.as_deref()).collect();
        assert_eq!(ids, vec![Some("5"), Some("6"), Some("7"), Some("8"), Some("9")], "乱序返回仍按数字编号归位");
    }

    // 更新 #5 时必须改 index 0（任务五），绝不能错改到 index 4（任务九）。
    apply_claude_event(&cell, "turn-2", &mut state,
        &task_use("u5", "TaskUpdate", json!({"taskId": "5", "status": "completed"}))).unwrap();
    // 删除 #6 后，更新 #7 与 #9 仍精准命中各自条目。
    apply_claude_event(&cell, "turn-2", &mut state,
        &task_use("u6", "TaskUpdate", json!({"taskId": "6", "status": "deleted"}))).unwrap();
    apply_claude_event(&cell, "turn-2", &mut state,
        &task_use("u7", "TaskUpdate", json!({"taskId": "#7", "status": "in_progress"}))).unwrap();
    apply_claude_event(&cell, "turn-2", &mut state,
        &task_use("u9", "TaskUpdate", json!({"taskId": 9, "status": "completed"}))).unwrap();
    // 已不存在的旧编号 #2 不得误落到下标 1。
    apply_claude_event(&cell, "turn-2", &mut state,
        &task_use("u2", "TaskUpdate", json!({"taskId": "2", "status": "completed"}))).unwrap();

    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.todos.len(), 4);
        assert_eq!((data.todos[0].id.as_deref(), data.todos[0].status.as_str()), (Some("5"), "completed"));
        assert_eq!((data.todos[1].id.as_deref(), data.todos[1].status.as_str()), (Some("7"), "in_progress"));
        assert_eq!((data.todos[2].id.as_deref(), data.todos[2].status.as_str()), (Some("8"), "pending"));
        assert_eq!((data.todos[3].id.as_deref(), data.todos[3].status.as_str()), (Some("9"), "completed"));
    }

    // 未全部完成时发送「任务继续」：清单应保留，后续 TaskUpdate 能继续推进 #7/#8。
    {
        let mut data = cell.data.lock().unwrap();
        data.status = "idle".into();
        accept_input(&mut data, "req-3", "任务继续", &[]);
        assert_eq!(data.todos.len(), 4, "未完成清单在续跑回合应保留");
    }
    apply_claude_event(&cell, "turn-3", &mut state,
        &task_use("u7-done", "TaskUpdate", json!({"taskId": "7", "status": "completed"}))).unwrap();
    assert_eq!(cell.data.lock().unwrap().todos[1].status, "completed");
}

#[test]
fn task_calls_backfill_multi_turn_with_offset_ids() {
    let entry = |id: &str, role: &str, text: &str, todo: bool| AiMessage { tool_running: false,
        id: id.into(), role: role.into(), text: text.into(), created_at: 0,
        skill_name: None, model_switch: None, subagent_key: None, subagent: None,
        images: Vec::new(), todo, system_notice: None, agent_provider: None,
    };
    let history = vec![
        entry("u1", "user", "第一轮", false),
        entry("t1", "tool", "TaskCreate\n{\"subject\":\"旧一\"}", true),
        entry("t1-r", "tool", "Task #1 created successfully: 旧一", true),
        entry("t1-u", "tool", "TaskUpdate\n{\"taskId\":\"1\",\"status\":\"completed\"}", true),
        entry("u2", "user", "第二轮（中断后续跑）", false),
        entry("t15", "tool", "TaskCreate\n{\"subject\":\"方案 A\",\"activeForm\":\"实现方案 A\"}", true),
        entry("t15-r", "tool", "Task #15 created successfully: 方案 A", true),
        entry("t16", "tool", "TaskCreate\n{\"subject\":\"方案 E\",\"activeForm\":\"实现方案 E\"}", true),
        entry("t16-r", "tool", "Task #16 created successfully: 方案 E", true),
        entry("t15-u", "tool", "TaskUpdate\n{\"taskId\":\"15\",\"status\":\"completed\"}", true),
        entry("u3", "user", "任务继续", false),
        entry("t16-u", "tool", "TaskUpdate\n{\"taskId\":\"16\",\"status\":\"in_progress\"}", true),
    ];
    let todos = todos_from_messages(&history);
    assert_eq!(todos.len(), 2, "第一轮已完成的旧任务被新回合清空，第二轮未完成任务跨续跑保留");
    assert_eq!(todos[0].id.as_deref(), Some("15"));
    assert_eq!(todos[0].content, "方案 A");
    assert_eq!(todos[0].status, "completed");
    assert_eq!(todos[1].id.as_deref(), Some("16"));
    assert_eq!(todos[1].content, "方案 E");
    assert_eq!(todos[1].status, "in_progress");
    assert_eq!(todos[1].active_form.as_deref(), Some("实现方案 E"));
}

#[test]
fn task_update_falls_back_to_index_for_legacy_todos_without_id() {
    let mut todos = vec![
        AiTodo { id: None, content: "旧任务 1".into(), status: "pending".into(), active_form: None, owner_agent: None, },
        AiTodo { id: None, content: "旧任务 2".into(), status: "pending".into(), active_form: None, owner_agent: None, },
    ];
    apply_task_update(&mut todos, "2", Some("completed"), None, None);
    assert_eq!(todos[0].status, "pending");
    assert_eq!(todos[1].status, "completed");
}
