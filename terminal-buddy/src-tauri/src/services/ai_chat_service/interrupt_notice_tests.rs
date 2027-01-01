use super::is_interrupt_notice;

/// 中断类 result 只应结束本段回复，不能把会话判为失败。
#[test]
fn recognizes_interrupt_notices() {
    for text in [
        "Interrupted by user",
        "Request was aborted",
        "Operation cancelled",
        "已中断",
        "当前回合被中断",
    ] {
        assert!(is_interrupt_notice(text), "应识别为中断：{text}");
    }
}

/// 真实错误不能被误判为中断，否则会吞掉失败原因。
#[test]
fn real_errors_are_not_treated_as_interrupts() {
    for text in [
        "API Error: 500 internal server error",
        "上下文超长，请压缩后再试",
        "rate limit exceeded",
    ] {
        assert!(!is_interrupt_notice(text), "不应误判为中断：{text}");
    }
}

#[test]
fn find_by_thread_in_ignores_extensionless_and_non_json_files() {
    let dir = std::env::temp_dir().join(format!("tb-find-thread-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let valid = serde_json::json!({
        "id": "s-1", "title": "t", "provider": "claude", "projectPath": "/p",
        "status": "idle", "messages": [], "approvals": [], "createdAt": 1, "updatedAt": 1,
        "revision": 1, "resultRevision": 0, "owner": "pc", "threadId": "th-1"
    });
    std::fs::write(dir.join("extensionless"), serde_json::to_vec(&valid).unwrap()).unwrap();
    std::fs::write(dir.join("other.txt"), serde_json::to_vec(&valid).unwrap()).unwrap();
    assert!(super::find_by_thread_in(&dir, "pc", "claude", "th-1").is_none());
    std::fs::write(dir.join("s-1.json"), serde_json::to_vec(&valid).unwrap()).unwrap();
    assert_eq!(
        super::find_by_thread_in(&dir, "pc", "claude", "th-1").map(|s| s.id).as_deref(),
        Some("s-1")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn run_acp_streams_updates_permissions_and_config_options() {
    use crate::services::ai_chat_service::*;
    let dir = std::env::temp_dir().join(format!("tb-acp-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("sess.json");
    let session = AiSession {
        id: "acp-1".into(),
        title: "新对话".into(),
        provider: "antigravity".into(),
        provider_id: Some("default:antigravity".into()),
        provider_name: Some("Google 账号（ACP）".into()),
        project_path: dir.to_string_lossy().into_owned(),
        model: None,
        reasoning_effort: None,
        status: "running".into(),
        messages: Vec::new(),
        approvals: Vec::new(),
        error: None,
        created_at: 1,
        updated_at: 1,
        revision: 1,
        result_revision: 0,
        usage: Some(usage::initial()),
        usage_checkpoint: None,
        owner: "tester".into(),
        thread_id: None,
        request_ids: Vec::new(), agent_selection_requests: Default::default(), delegation_contexts: Default::default(),
        pending_inputs: Vec::new(),
        slash_catalog: None,
        todos: Vec::new(),
        agents: Vec::new(),
        thinking: None,
        prompt_suggestion: None,
        compactions: 0,
        desktop_open: false,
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
    let cell = Cell::new(session.clone(), path);
    persist(&cell).unwrap();

    let (ctrl_tx, ctrl_rx) = mpsc::channel();
    let (out_tx, out_rx) = mpsc::channel();
    let errors = Arc::new(Mutex::new(String::new()));
    let signal = WorkerSignal::default();
    // Retire only after the complete scripted turn, not after a wall-clock sleep.
    struct ScriptInput { bytes: Vec<u8>, retire: Option<mpsc::Sender<Control>> }
    impl Write for ScriptInput {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.bytes.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            let line = self.bytes.split(|byte| *byte == b'\n').rfind(|line| !line.is_empty()).unwrap_or_default();
            if serde_json::from_slice::<Value>(line).is_ok_and(|value| value["id"] == "retire-probe") {
                if let Some(tx) = self.retire.take() { tx.send(Control::Retire).unwrap(); }
            }
            Ok(())
        }
    }
    let mut stdin_buf = ScriptInput { bytes: Vec::new(), retire: Some(ctrl_tx) };
    let mut perms = crate::services::ai_permission_service::NativePermissions::default();
    perms.antigravity_bypass = true;

    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "id": 1,
        "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "id": 2,
        "result": {
            "sessionId": "agy-sess-99",
            "configOptions": [{
                "id": "model", "name": "Model", "category": "model",
                "currentValue": "gemini-4-neon",
                "options": [{ "value": "gemini-4-neon", "name": "Gemini 4 Neon" }]
            }]
        }
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "sessionId": "agy-sess-99", "update": {
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "分析代码中..." }
        }}
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "sessionId": "agy-sess-99", "update": {
            "sessionUpdate": "plan",
            "entries": [{ "content": "修复构建", "status": "in_progress" }]
        }}
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "sessionId": "agy-sess-99", "update": {
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{ "name": "/review", "description": "审查改动" }]
        }}
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "id": 77, "method": "session/request_permission",
        "params": {
            "toolCall": { "title": "cargo test", "kind": "execute" },
            "options": [{ "optionId": "allow-once", "name": "Allow", "kind": "allow_once" }]
        }
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "sessionId": "agy-sess-99", "update": {
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "已完成 ACP 联调。" }
        }}
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc": "2.0", "id": 3,
        "result": { "stopReason": "end_turn" }
    }))).unwrap();
    out_tx.send(Ok(json!({
        "jsonrpc":"2.0", "id":"retire-probe", "method":"test/finished", "params":{}
    }))).unwrap();

    let prompt = PendingInput { text: "测试 ACP".into(), request_id: "req-1".into(), images: Vec::new() };
    let exit = run_acp(&cell, &session, Some(&prompt), &perms, &[], false, &mut stdin_buf, ctrl_rx, out_rx, errors, 1, &signal).unwrap();
    assert!(matches!(exit, WorkerExit::Retired));

    let written = String::from_utf8(stdin_buf.bytes).unwrap();
    assert!(written.contains("\"method\":\"session/new\""));
    assert!(written.contains("\"method\":\"session/prompt\""));
    assert!(written.contains("\"optionId\":\"allow-once\""));
    let data = cell.data.lock().unwrap();
    assert_eq!(data.thread_id.as_deref(), Some("agy-sess-99"));
    assert_eq!(data.model.as_deref(), Some("gemini-4-neon"));
    assert_eq!(data.config_options.len(), 1);
    assert_eq!(data.todos.len(), 1);
    let commands = &data.slash_catalog.as_ref().unwrap().slash_commands;
    assert_eq!(commands.first().map(String::as_str), Some("review"));
    assert_eq!(commands.iter().filter(|name| *name == "review").count(), 1);
    assert_eq!(data.status, "idle");
    assert!(data.messages.iter().any(|m| m.role == "assistant" && m.text.contains("已完成 ACP 联调")));
    drop(data);
    let _ = fs::remove_dir_all(&dir);
}
