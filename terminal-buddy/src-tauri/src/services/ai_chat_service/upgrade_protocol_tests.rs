//! 针对新版 Claude / Codex / Antigravity 协议特性的独立回归测试（不与历史用例共享可变状态）。
use super::*;

fn test_cell() -> Cell {
    let data: AiSession = serde_json::from_value(json!({
        "id": "upgrade-test", "title": "测试会话", "provider": "claude", "projectPath": ".",
        "model": null, "status": "running", "messages": [], "approvals": [], "error": null,
        "updatedAt": 0, "revision": 0,
    })).unwrap();
    Cell {
        data: Mutex::new(data), control: Mutex::new(None), retire_after_turn: AtomicBool::new(false), merging: AtomicBool::new(false), persist_lock: Mutex::new(0),
        summary: Mutex::default(), emitted: Mutex::default(), emit_gate: Mutex::default(), emit_serial: Mutex::new(()),
        weak_self: OnceLock::new(), deleted: AtomicBool::new(false),
        last_access: AtomicU64::new(0), path: PathBuf::new(),
    }
}

fn answer_input(decision: &str, answers: Value) -> AnswerAiApproval {
    AnswerAiApproval {
        approval_id: "a".into(), decision: decision.into(), answers,
        feedback: None, mode_override: None,
    }
}

#[test]
fn claude_hot_control_requests_match_sdk_wire_schema() {
    let (id, frame, kind) = claude_host_control_request("model", "claude-sonnet-5-6", "req-1").unwrap();
    assert_eq!(id, "req-1");
    assert_eq!(kind, "set_model");
    assert_eq!(frame, json!({
        "type": "control_request", "request_id": "req-1",
        "request": { "subtype": "set_model", "model": "claude-sonnet-5-6" }
    }));
    let (_, reset, _) = claude_host_control_request("model", "default", "req-2").unwrap();
    assert_eq!(reset["request"]["model"], Value::Null);

    let (_, effort, kind) = claude_host_control_request("reasoning_effort", "high", "req-3").unwrap();
    assert_eq!(kind, "apply_flag_settings");
    assert_eq!(effort["request"], json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": "high" } }));

    let (_, mode, kind) = claude_host_control_request("permission_mode", "auto", "req-4").unwrap();
    assert_eq!(kind, "set_permission_mode");
    assert_eq!(mode["request"], json!({ "subtype": "set_permission_mode", "mode": "auto" }));
    assert!(claude_host_control_request("permission_mode", "not-a-mode", "req-5").is_none());
    assert!(claude_host_control_request("unknown", "x", "req-6").is_none());
}

#[test]
fn claude_prompt_suggestion_and_conversation_reset_are_handled() {
    let cell = test_cell();
    let mut state = ClaudeOutputState::default();
    let is_result = apply_claude_event(&cell, "turn", &mut state, &json!({
        "type": "prompt_suggestion", "suggestion": "接下来运行测试验证一下", "uuid": "u-sg-1", "session_id": "sess-a"
    })).unwrap();
    assert!(!is_result, "prompt_suggestion 不是回合结算消息，不能扣减 pending_results");
    assert_eq!(cell.data.lock().unwrap().prompt_suggestion.as_deref(), Some("接下来运行测试验证一下"));

    // 开启新一轮发送会清空上一条建议。
    update(&cell, |data| {
        data.pending_inputs.push(PendingInput { text: "继续".into(), request_id: "r-next".into(), images: Vec::new() });
    });
    begin_pending_turn(&mut cell.data.lock().unwrap());
    assert!(cell.data.lock().unwrap().prompt_suggestion.is_none());

    let is_result = apply_claude_event(&cell, "turn", &mut state, &json!({
        "type": "conversation_reset", "new_conversation_id": "sess-b", "session_id": "sess-a",
        "trigger": "clear", "uuid": "u-reset-1"
    })).unwrap();
    assert!(!is_result);
    let data = cell.data.lock().unwrap();
    assert_eq!(data.thread_id.as_deref(), Some("sess-b"), "conversation_reset 后必须绑定新会话 id，避免重启 resume 回旧上下文");
    assert!(data.messages.iter().any(|m| m.system_notice.as_ref().is_some_and(|n| n.kind == "clear")));
}

#[test]
fn claude_permission_denied_closes_running_shell_and_suppresses_duplicate_result_notice() {
    let cell = test_cell();
    let mut state = ClaudeOutputState::default();
    apply_claude_event(&cell, "t1", &mut state, &json!({
        "type": "assistant",
        "message": { "id": "m1", "content": [{ "type": "tool_use", "id": "tool-b1", "name": "Bash", "input": { "command": "rm -rf /" } }] }
    })).unwrap();
    assert!(cell.data.lock().unwrap().messages.iter().any(|m| m.id == "t1-tool-tool-b1" && m.tool_running));

    apply_claude_event(&cell, "t1", &mut state, &json!({
        "type": "system", "subtype": "permission_denied", "tool_name": "Bash", "tool_use_id": "tool-b1",
        "decision_reason": "auto mode classifier", "message": "blocked", "uuid": "pd-1"
    })).unwrap();
    let data = cell.data.lock().unwrap();
    assert!(!data.messages.iter().find(|m| m.id == "t1-tool-tool-b1").unwrap().tool_running, "被拒绝的命令应关闭运行态卡片");
    assert!(data.messages.iter().any(|m| m.system_notice.as_ref().is_some_and(|n| n.kind == "permissionDenied" && n.title.contains("Bash"))));
    let notice_count = data.messages.iter().filter(|m| m.system_notice.as_ref().is_some_and(|n| n.kind == "permissionDenied")).count();
    drop(data);

    apply_claude_event(&cell, "t1", &mut state, &json!({
        "type": "result", "is_error": false, "result": "已停止", "uuid": "res-1",
        "permission_denials": [{ "tool_name": "Bash", "tool_use_id": "tool-b1", "tool_input": {} }]
    })).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(
        data.messages.iter().filter(|m| m.system_notice.as_ref().is_some_and(|n| n.kind == "permissionDenied")).count(),
        notice_count, "result.permission_denials 与逐条事件不重复提示"
    );
}

#[test]
fn exit_plan_mode_override_reaches_updated_permissions() {
    let req = ClaudeApproval::from_request(&json!({
        "type": "control_request", "request_id": "cr-exit-1",
        "request": { "subtype": "can_use_tool", "tool_name": "ExitPlanMode", "input": { "plan": "步骤" } }
    })).unwrap();
    let mut answer = answer_input("accept", json!({}));
    answer.mode_override = Some("acceptEdits".into());
    let wire = req.response(&answer).unwrap();
    assert_eq!(wire["response"]["response"]["updatedPermissions"], json!([
        { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
    ]));

    // 拒绝时即便误传 mode_override 也不能附加权限提升。
    let mut deny = answer_input("decline", json!({}));
    deny.mode_override = Some("bypassPermissions".into());
    let wire = req.response(&deny).unwrap();
    assert!(wire["response"]["response"].get("updatedPermissions").is_none());
}

#[test]
fn claude_mcp_elicitation_uses_protocol_action_result() {
    let confirm = ClaudeApproval::from_request(&json!({
        "type": "control_request", "request_id": "cr-el-1",
        "request": { "subtype": "elicitation", "mcp_server_name": "github", "mode": "url", "message": "登录 GitHub", "url": "https://github.com/login" }
    })).unwrap();
    let wire = confirm.response(&answer_input("accept", json!({}))).unwrap();
    assert_eq!(wire["response"]["subtype"], "success");
    assert_eq!(wire["response"]["response"]["action"], "accept");

    let form = ClaudeApproval::from_request(&json!({
        "type": "control_request", "request_id": "cr-el-2",
        "request": {
            "subtype": "elicitation", "mcp_server_name": "deploy", "mode": "form", "message": "选择目标",
            "requested_schema": {
                "type": "object",
                "properties": { "env": { "title": "环境", "type": "string", "oneOf": [
                    { "const": "dev", "title": "开发环境" }, { "const": "prod", "title": "生产环境" }
                ]} },
                "required": ["env"]
            }
        }
    })).unwrap();
    let wire = form.response(&answer_input("accept", json!({ "field-0": { "answers": ["生产环境"] } }))).unwrap();
    assert_eq!(wire["response"]["response"], json!({ "action": "accept", "content": { "env": "prod" } }));
    let wire = form.response(&answer_input("decline", json!({}))).unwrap();
    assert_eq!(wire["response"]["response"], json!({ "action": "decline" }));
}

#[test]
fn codex_mcp_tool_call_progress_and_completion_share_one_card() {
    let cell = test_cell();
    let mut state = CodexOutputState { thread_id: Some("th-1".into()), turn_id: Some("tu-1".into()), ..Default::default() };
    let wrap = |method: &str, mut params: Value| {
        params["threadId"] = json!("th-1");
        params["turnId"] = json!("tu-1");
        json!({ "method": method, "params": params })
    };
    apply_codex_event(&cell, "turn-x", &mut state, &wrap("item/started", json!({
        "item": { "id": "mcp-1", "type": "mcpToolCall", "server": "fs", "tool": "read_file", "status": "inProgress", "arguments": { "path": "a.rs" } }
    }))).unwrap();
    apply_codex_event(&cell, "turn-x", &mut state, &wrap("item/mcpToolCall/progress", json!({
        "itemId": "mcp-1", "message": "正在扫描目录 10/20"
    }))).unwrap();
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.messages.len(), 1);
        assert!(data.messages[0].tool_running);
        assert!(data.messages[0].text.contains("MCP · fs.read_file") && data.messages[0].text.contains("正在扫描目录 10/20"));
    }
    apply_codex_event(&cell, "turn-x", &mut state, &wrap("item/completed", json!({
        "item": { "id": "mcp-1", "type": "mcpToolCall", "server": "fs", "tool": "read_file", "status": "completed", "arguments": { "path": "a.rs" },
            "result": { "content": [{ "type": "text", "text": "fn main() {}" }] } }
    }))).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.messages.len(), 1);
    assert!(!data.messages[0].tool_running);
    assert!(data.messages[0].text.contains("fn main() {}"));
}

#[test]
fn codex_reasoning_deltas_drive_live_thinking_snapshot() {
    let cell = test_cell();
    let mut state = CodexOutputState { thread_id: Some("th-1".into()), turn_id: Some("tu-1".into()), ..Default::default() };
    for (method, delta) in [("item/reasoning/summaryTextDelta", "分析接口边界"), ("item/reasoning/textDelta", "，检查并发锁")] {
        apply_codex_event(&cell, "t", &mut state, &json!({
            "method": method, "params": { "threadId": "th-1", "turnId": "tu-1", "itemId": "r-1", "delta": delta }
        })).unwrap();
    }
    let data = cell.data.lock().unwrap();
    let thinking = data.thinking.as_ref().expect("Codex 推理增量应写入 thinking 实时快照");
    assert!(thinking.text.contains("分析接口边界") && thinking.text.contains("检查并发锁"));
}

#[test]
fn codex_steer_error_classification_only_retries_stale_turn_errors() {
    assert!(codex_steer_should_restart_turn(&json!({ "code": -32000, "message": "no active turn to steer" })));
    assert!(codex_steer_should_restart_turn(&json!({ "code": -32602, "message": "expectedTurnId does not match active turn" })));
    assert!(!codex_steer_should_restart_turn(&json!({ "code": -32603, "message": "model overloaded" })));
    assert!(!codex_steer_should_restart_turn(&json!({ "code": -32602, "message": "invalid input schema" })));
}

#[test]
fn codex_compact_completion_restores_idle_even_without_matching_request_id() {
    let cell = test_cell();
    cell.data.lock().unwrap().status = "running".into();
    let state = CodexOutputState { finished: true, ..Default::default() };
    let background = CodexBackgroundState::default();
    finish_codex_compact_status(&cell, &state, &background);
    assert_eq!(cell.data.lock().unwrap().status, "idle");
}

#[test]
fn claude_task_updated_ignores_legacy_flat_fields() {
    let cell = test_cell();
    let mut agents = ClaudeAgents::default();
    agents.observe(&cell, &json!({
        "type": "system", "subtype": "task_started", "task_id": "task-9", "description": "调研", "subagent_type": "Explore"
    }));
    agents.observe(&cell, &json!({
        "type": "system", "subtype": "task_updated", "task_id": "task-9", "status": "completed"
    }));
    assert_eq!(cell.data.lock().unwrap().agents[0].status, "running", "无 patch 的平铺字段不再生效");
    agents.observe(&cell, &json!({
        "type": "system", "subtype": "task_updated", "task_id": "task-9", "patch": { "status": "completed" }
    }));
    assert_eq!(cell.data.lock().unwrap().agents[0].status, "completed");
}
