use super::*;

#[test]
fn desktop_open_set_only_reports_real_set_changes() {
    replace_desktop_open(Vec::new());
    assert!(replace_desktop_open(vec!["a".into(), "b".into(), "a".into(), " ".into()]));
    assert!(is_desktop_open("a") && is_desktop_open("b"));
    // 顺序与重复项变化不算变化，避免桌面重复上报造成事件风暴。
    assert!(!replace_desktop_open(vec!["b".into(), "a".into()]));
    assert!(replace_desktop_open(vec!["b".into(), "c".into()]));
    assert!(!is_desktop_open("a") && is_desktop_open("c"));
    assert!(replace_desktop_open(Vec::new()));
    assert!(!is_desktop_open("b") && !is_desktop_open("c"));
}

#[test]
fn imported_history_keeps_message_ids_text_tools_and_timestamps() {
    let history = serde_json::from_value(json!({
        "total": 4, "title": "Codex 历史", "projectDir": "/project", "model": null,
        "inputTokens": 0, "outputTokens": 0, "startedAt": null, "updatedAt": 456,
        "messages": [
            {"seq": 0, "role": "user", "timestamp": 123, "text": "继续处理中文任务", "tools": [], "toolName": null},
            {"seq": 1, "role": "assistant", "timestamp": null, "text": "已完成分析", "tools": [], "toolName": null},
            {"seq": 2, "role": "tool", "timestamp": null, "text": "", "tools": [{"name": "exec", "summary": "执行结果"}], "toolName": "exec"},
            {"seq": 3, "role": "assistant", "timestamp": null, "text": "", "tools": [], "toolName": null}
        ]
    })).unwrap();
    let messages = history_messages("original-thread", &history);
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[0].id, "history-original-thread-0");
    assert_eq!(messages[0].text, "继续处理中文任务");
    assert_eq!(messages[0].created_at, 123);
    assert_eq!(messages[1].created_at, 456);
    assert_eq!(messages[2].role, "tool");
    assert_eq!(messages[2].text, "exec\n执行结果");
}

#[test]
fn claude_user_message_reuses_stream_json_input() {
    let mut out = Vec::new();
    write_claude_user(&mut out, "session-1", "继续处理", &[]).unwrap();
    let value: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(value["type"], "user");
    assert_eq!(value["session_id"], "session-1");
    assert_eq!(value["message"]["role"], "user");
    assert_eq!(value["message"]["content"], "继续处理");
    assert!(value["parent_tool_use_id"].is_null());
}

#[test]
fn claude_user_message_with_images_uses_content_blocks() {
    let dir = std::env::temp_dir().join(format!("tb-ai-image-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("paste.png");
    fs::write(&path, [0x89u8, b'P', b'N', b'G', 0, 1, 2]).unwrap();
    let image = AiImage {
        path: path.to_string_lossy().to_string(),
        media_type: "image/png".into(),
        name: "paste.png".into(),
    };
    let mut out = Vec::new();
    write_claude_user(&mut out, "session-1", "看图", &[image]).unwrap();
    let value: Value = serde_json::from_slice(&out).unwrap();
    let content = value["message"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert_eq!(content[0]["type"], "text");
    assert_eq!(content[0]["text"], "看图");
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["source"]["type"], "base64");
    assert_eq!(content[1]["source"]["media_type"], "image/png");
    assert!(!content[1]["source"]["data"].as_str().unwrap_or_default().is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn claude_user_message_with_only_images_omits_text_block() {
    let dir = std::env::temp_dir().join(format!("tb-ai-image-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("only.png");
    fs::write(&path, [0x89u8, b'P', b'N', b'G', 0, 1, 2]).unwrap();
    let image = AiImage {
        path: path.to_string_lossy().to_string(),
        media_type: "image/png".into(),
        name: String::new(),
    };
    let mut out = Vec::new();
    write_claude_user(&mut out, "session-1", "", &[image]).unwrap();
    let value: Value = serde_json::from_slice(&out).unwrap();
    let content = value["message"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 1);
    assert_eq!(content[0]["type"], "image");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn codex_user_input_appends_local_images() {
    let image = AiImage {
        path: "/tmp/paste.png".into(),
        media_type: "image/png".into(),
        name: "paste.png".into(),
    };
    let input = codex_user_input("看图", &[image]);
    let items = input.as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["type"], "text");
    assert_eq!(items[1]["type"], "localImage");
    assert_eq!(items[1]["path"], "/tmp/paste.png");
}

#[test]
fn image_only_message_title_uses_image_count() {
    let image = AiImage {
        path: "/tmp/paste.png".into(),
        media_type: "image/png".into(),
        name: String::new(),
    };
    assert_eq!(input_title("   ", &[image]), "1 张图片");
    assert_eq!(input_title("看图", &[]), "看图");
}

#[test]
fn image_upload_validates_type_and_magic_bytes() {
    assert_eq!(normalized_image_type("IMAGE/PNG"), Some(("image/png", "png")));
    assert_eq!(normalized_image_type("image/jpg"), Some(("image/jpeg", "jpg")));
    assert_eq!(normalized_image_type("text/plain"), None);
    assert!(looks_like_image("image/png", &[0x89, b'P', b'N', b'G', 0]));
    assert!(!looks_like_image("image/png", b"not an image"));
    assert!(looks_like_image("image/webp", b"RIFF\0\0\0\0WEBPxxxx"));
}

#[test]
fn claude_queue_writes_to_same_process_after_settle() {
    let saved = SavedCell::new();
    let request_id = "00000000-0000-4000-8000-000000000002";
    {
        let mut data = saved.0.data.lock().unwrap();
        data.status = "idle".into();
        data.pending_inputs.push(PendingInput { text: "继续".into(), request_id: request_id.into(), images: Vec::new() });
        persist_data(&saved.0, &data).unwrap();
    }
    let mut out = Vec::new();
    assert!(take_pending_for_claude(&saved.0, &mut out).unwrap().is_some());
    let value: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(value["message"]["content"], "继续");
    let data = saved.0.data.lock().unwrap();
    assert_eq!(data.status, "running");
    assert!(data.pending_inputs.is_empty());
    assert_eq!(data.messages.last().unwrap().id, request_id);
}

#[test]
fn send_message_defaults_to_queue_and_accepts_steer() {
    let request_id = "00000000-0000-4000-8000-000000000001";
    let queue: SendAiMessage = serde_json::from_value(json!({"text": "继续", "requestId": request_id})).unwrap();
    assert!(!queue.steer);
    let steer: SendAiMessage = serde_json::from_value(json!({"text": "插话", "requestId": request_id, "steer": true})).unwrap();
    assert!(steer.steer);
    // 旧客户端残留的 immediate 字段不再生效，按默认排队处理。
    let legacy: SendAiMessage = serde_json::from_value(json!({"text": "旧客户端", "requestId": request_id, "immediate": true})).unwrap();
    assert!(!legacy.steer);
}

#[test]
fn resume_history_accepts_server_default_model_without_client_path() {
    let input: ResumeCodexHistory = serde_json::from_value(json!({"providerId": "default:codex"})).unwrap();
    assert_eq!(input.provider_id.as_deref(), Some("default:codex"));
    assert!(input.model.is_none());
}

#[test]
fn reused_prefill_refresh_skips_running_sessions() {
    // 有进程或执行中状态一律不刷新，避免覆盖实时写入的消息。
    for status in ["running", "approval", "background", "stopping"] {
        assert!(!reused_prefill_needs_refresh(status, false), "{} 不应刷新", status);
    }
    assert!(!reused_prefill_needs_refresh("idle", true));
    // 空闲与异常终态可以刷新：没有进程会再写旧消息。
    assert!(reused_prefill_needs_refresh("idle", false));
    assert!(reused_prefill_needs_refresh("error", false));
    assert!(reused_prefill_needs_refresh("interrupted", false));
}

#[test]
fn prefill_differs_detects_append_and_rewrite() {
    let message = |id: &str, text: &str, at: i64| AiMessage { tool_running: false,
        id: id.into(), role: "user".into(), text: text.into(), created_at: at, skill_name: None, model_switch: None, subagent: None, subagent_key: None,
        images: Vec::new(), todo: false, system_notice: None, agent_provider: None,
    };
    let old = vec![message("history-0", "第一问", 1)];
    // 条数相同、内容相同 → 不替换，避免无意义的落盘。
    assert!(!prefill_differs(&old, &[message("history-0", "第一问", 1)]));
    // 尾部追加（电脑端续写了新回合）→ 替换。
    assert!(prefill_differs(&old, &[message("history-0", "第一问", 1), message("history-1", "回答", 2)]));
    // 条数不变但正文变化（索引重解析）→ 替换。
    assert!(prefill_differs(&old, &[message("history-0", "新的回答", 1)]));
}

fn cell() -> Cell {
    let data = serde_json::from_value(json!({
        "id": "test-session", "title": "测试会话", "provider": "claude", "projectPath": ".",
        "model": null, "status": "running", "messages": [], "approvals": [], "error": null,
        "updatedAt": 0, "revision": 0,
    })).unwrap();
    Cell { data: Mutex::new(data), control: Mutex::new(None), retire_after_turn: AtomicBool::new(false), merging: AtomicBool::new(false), persist_lock: Mutex::new(0), summary: Mutex::default(), emitted: Mutex::default(), emit_gate: Mutex::default(), emit_serial: Mutex::new(()), weak_self: OnceLock::new(), deleted: AtomicBool::new(false), last_access: AtomicU64::new(0), path: PathBuf::new() }
}
struct SavedCell(Cell);
impl SavedCell {
    fn new() -> Self {
        let mut cell = cell();
        cell.path = std::env::temp_dir().join(format!("terminal-buddy-title-test-{}", Uuid::new_v4())).join("session.json");
        {
            let mut data = cell.data.lock().unwrap();
            data.thread_id = Some("00000000-0000-4000-8000-000000000001".into());
            data.owner = "title-test".into();
            data.updated_at = 123;
            data.revision = 7;
        }
        persist(&cell).unwrap();
        Self(cell)
    }
    fn read(&self) -> AiSession { serde_json::from_slice(&fs::read(&self.0.path).unwrap()).unwrap() }
    fn title(&self, provider: &str, id: &str, title: &str) -> Result<()> {
        save_summary_title(&self.0, provider, id, title.into())
    }
}
impl Drop for SavedCell {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0.path);
        if let Some(parent) = self.0.path.parent() { let _ = fs::remove_dir(parent); }
    }
}

#[test]
fn summary_title_is_persisted_without_changing_session_order() {
    let saved = SavedCell::new();
    let id = saved.read().thread_id.unwrap();
    saved.title("claude", &id, "修复实时摘要").unwrap();
    let data = saved.read();
    assert_eq!(data.title, "修复实时摘要");
    assert_eq!(data.updated_at, 123);
    assert_eq!(data.revision, 8);
    assert_eq!(data.owner, "title-test");
    assert_eq!(data.thread_id.as_deref(), Some(id.as_str()));
    saved.title("claude", &id, "修复实时摘要").unwrap();
    assert_eq!(saved.read().revision, 8);
    assert_eq!(saved.0.data.lock().unwrap().title, "修复实时摘要");
}

#[test]
fn summary_title_preserves_new_streaming_messages() {
    let saved = SavedCell::new();
    let id = saved.read().thread_id.unwrap();
    message(&saved.0, "reply", "assistant", "正在继续回复", true);
    let (revision, updated_at) = {
        let data = saved.0.data.lock().unwrap();
        (data.revision, data.updated_at)
    };
    saved.title("claude", &id, "新的任务标题").unwrap();
    let data = saved.read();
    assert_eq!(data.title, "新的任务标题");
    assert_eq!(data.messages[0].text, "正在继续回复");
    assert_eq!(data.revision, revision + 1);
    assert_eq!(data.updated_at, updated_at);
}

#[test]
fn summary_title_ignores_another_provider_or_thread() {
    let saved = SavedCell::new();
    let id = saved.read().thread_id.unwrap();
    saved.title("codex", &id, "其他供应商").unwrap();
    saved.title("claude", "00000000-0000-4000-8000-000000000002", "其他会话").unwrap();
    assert_eq!(saved.read().title, "测试会话");
    assert_eq!(saved.read().revision, 7);
}

#[test]
fn summary_title_does_not_restore_a_deleted_session() {
    let saved = SavedCell::new();
    let id = saved.read().thread_id.unwrap();
    fs::remove_file(&saved.0.path).unwrap();
    assert!(saved.title("claude", &id, "迟到的摘要").is_err());
    assert!(!saved.0.path.exists());
    let data = saved.0.data.lock().unwrap();
    assert_eq!(data.title, "测试会话");
    assert_eq!(data.revision, 7);
}

fn stream(event: Value) -> Value { json!({"type": "stream_event", "event": event}) }
fn start(id: &str) -> Value { stream(json!({"type": "message_start", "message": {"id": id}})) }
fn block(index: u64, kind: &str) -> Value {
    stream(json!({"type": "content_block_start", "index": index, "content_block": {"type": kind}}))
}
fn delta(index: u64, text: &str) -> Value {
    stream(json!({"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": text}}))
}
fn stop(index: u64) -> Value { stream(json!({"type": "content_block_stop", "index": index})) }
fn assistant(id: &str, content: Value) -> Value { json!({"type": "assistant", "message": {"id": id, "content": content}}) }
/// 排队消息可原地编辑：只改队列里的文本，不新增消息、不动当前回合。
#[test]
fn pending_input_text_can_be_edited_in_place() {
    let saved = SavedCell::new();
    {
        let mut data = saved.0.data.lock().unwrap();
        data.pending_inputs = vec![
            crate::models::ai_chat::PendingInput { text: "原始内容".into(), request_id: "req-1".into(), images: Vec::new() },
            crate::models::ai_chat::PendingInput { text: "第二条".into(), request_id: "req-2".into(), images: Vec::new() },
        ];
    }
    let before_messages = saved.0.data.lock().unwrap().messages.len();
    change_pending_input_locked(&saved.0, "req-1", Some("改过的内容".into())).unwrap();
    let data = saved.0.data.lock().unwrap();
    assert_eq!(data.pending_inputs[0].text, "改过的内容");
    assert_eq!(data.pending_inputs[1].text, "第二条", "其他排队消息不受影响");
    assert_eq!(data.pending_inputs.len(), 2, "编辑不该改变队列长度");
    assert_eq!(data.messages.len(), before_messages, "排队消息不是聊天记录，编辑不产生消息");
}

/// 编辑失败的两条边界：空文本被拒；已被 worker 取走的消息不能再改。
#[test]
fn pending_input_edit_rejects_blank_and_already_sent() {
    // 空校验发生在加载会话之前，所以不存在的会话也能验证到这条分支。
    let blank = update_pending_input("00000000-0000-4000-8000-000000000000", "o", "req-1", "  ".into());
    assert_eq!(blank.err().as_deref(), Some("消息不能为空"));
    let saved = SavedCell::new();
    {
        let mut data = saved.0.data.lock().unwrap();
        data.pending_inputs = vec![
            crate::models::ai_chat::PendingInput { text: "原始内容".into(), request_id: "req-1".into(), images: Vec::new() },
        ];
    }
    // 已经被取走（队列里没有这个 requestId）时给出明确错误，而不是静默成功。
    let missing = match change_pending_input_locked(&saved.0, "req-gone", Some("新内容".into())) {
        Ok(_) => panic!("已被取走的消息不该编辑成功"),
        Err(error) => error,
    };
    assert!(missing.contains("已发送或已移出队列"), "错误应说明原因：{missing}");
    assert_eq!(saved.0.data.lock().unwrap().pending_inputs.len(), 1, "失败的编辑不改队列");
}

/// 思考是实时状态：随实时帧下发（metadata）但不落盘，避免每批 delta 重写会话文件。
#[test]
fn thinking_is_emitted_but_never_persisted() {
    let saved = SavedCell::new();
    {
        let mut data = saved.0.data.lock().unwrap();
        data.thinking = Some(crate::models::ai_chat::AiThinking {
            text: "实时思考".into(), started_at: 1, updated_at: 2, active: true, blocks: 3, total_chars: 9,
        });
        touch(&mut data);
    }
    // 实时帧：metadata 必须带上思考快照，否则前端拿不到。
    let metadata = saved.0.data.lock().unwrap().metadata();
    assert_eq!(metadata.thinking.as_ref().map(|t| t.text.as_str()), Some("实时思考"));
    assert_eq!(metadata.thinking.as_ref().map(|t| t.blocks), Some(3));
    // 落盘：会话文件里不能出现 thinking 字段。
    persist(&saved.0).unwrap();
    let file = serde_json::from_slice::<Value>(&fs::read(&saved.0.path).unwrap()).unwrap();
    assert!(file.get("thinking").is_none(), "思考不该写进磁盘");
    assert_eq!(file["messages"].as_array().map(|m| m.len()), Some(0), "思考也不该进聊天记录");
}

/// 回合收尾清空思考快照：回合结束后不该再显示「正在想什么」。
#[test]
fn thinking_is_cleared_when_the_turn_finishes() {
    let mut data = cell().data.lock().unwrap().clone();
    data.thinking = Some(crate::models::ai_chat::AiThinking {
        text: "旧思考".into(), started_at: 1, updated_at: 1, active: true, blocks: 1, total_chars: 3,
    });
    thinking_clear(&mut data);
    assert!(data.thinking.is_none());
}

fn replay(events: &[Value]) -> Vec<AiMessage> {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    for event in events { apply_claude_event(&cell, "turn", &mut state, event).unwrap(); }
    cell.data.into_inner().unwrap().messages
}
fn thinking_delta(index: u64, text: &str) -> Value {
    stream(json!({"type": "content_block_delta", "index": index,
        "delta": {"type": "thinking_delta", "thinking": text}}))
}

/// 思考不再被丢弃：delta 累积进会话级快照，且不写进 messages（不是聊天记录）。
#[test]
fn claude_thinking_deltas_fill_session_snapshot_without_becoming_messages() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    for event in [start("msg-1"), block(0, "thinking"),
        thinking_delta(0, "先看会话数据"), thinking_delta(0, "，再定位渲染逻辑")] {
        apply_claude_event(&cell, "turn", &mut state, &event).unwrap();
    }
    let data = cell.data.lock().unwrap();
    assert!(data.messages.is_empty(), "思考不应进入消息流");
    let thinking = data.thinking.as_ref().expect("应记录思考快照");
    assert_eq!(thinking.text, "先看会话数据，再定位渲染逻辑");
    assert!(thinking.active);
    assert_eq!(thinking.blocks, 1);
}

/// 正文开始后当前段思考收尾；再来的思考开新的一段并累加段数。
#[test]
fn claude_thinking_segments_close_on_text_and_restart() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    for event in [start("msg-1"), block(0, "thinking"), thinking_delta(0, "第一段"),
        stop(0), block(1, "text"), delta(1, "正文"), stop(1),
        start("msg-2"), block(0, "thinking"), thinking_delta(0, "第二段")] {
        apply_claude_event(&cell, "turn", &mut state, &event).unwrap();
    }
    let data = cell.data.lock().unwrap();
    let thinking = data.thinking.as_ref().unwrap();
    assert_eq!(thinking.text, "第二段", "新段应覆盖上一段的尾部内容");
    assert_eq!(thinking.blocks, 2);
    assert!(thinking.active, "正在输出的这一段是活动的");
    assert!(data.messages.iter().any(|m| m.role == "assistant" && m.text == "正文"));
}

/// 思考过长时只保留尾部：整段（实测单段可达 2.3 万字）全量下发会撑爆 IPC。
#[test]
fn thinking_tail_keeps_only_the_end() {
    let text = format!("开头应该被丢掉。{}", "尾部内容".repeat(2000));
    let tail = thinking_tail(&text);
    assert!(tail.chars().count() <= THINKING_TAIL_CHARS);
    assert!(tail.contains("尾部内容"));
    assert!(!tail.contains("开头应该被丢掉"));
}

/// 子代理摘要是长篇任务结果，实时帧只带预览；完整快照保持原值。
#[test]
fn realtime_payload_truncates_long_agent_summary() {
    let cell = cell();
    let long = "子代理结果".repeat(2000);
    {
        let mut data = cell.data.lock().unwrap();
        data.agents.push(AiAgent {
            task_id: "task-1".into(), tool_use_id: None, name: "Explore".into(), model: None,
            description: None, status: "completed".into(), task_type: None, background: false,
            parent_task_id: None, depth: 1, started_at: 0, ended_at: None,
            summary: Some(long.clone()), duration_ms: None, tool_uses: None,
            prompt: None, current_action: None, last_activity_at: None, origin: None, provider: None, child_session_id: None, role: None, has_pending_approval: false, worktree_isolated: false, logical_task_id: None, attempt_id: None, attempt_no: None, worktree_base_commit: None, worktree_stage: None, delivery_state: None,
        });
    }
    let mut meta = cell.data.lock().unwrap().metadata();
    meta.trim_realtime_payload();
    let summary = meta.agents[0].summary.as_ref().expect("预览仍然存在");
    assert!(summary.chars().count() <= 241, "实时帧摘要应被截断到预览长度");
    assert!(summary.ends_with('…'));
    // 完整快照（GET / 落盘）不受影响。
    assert_eq!(cell.data.lock().unwrap().agents[0].summary.as_deref(), Some(long.as_str()));
}

/// 只在 assistant 快照里出现的思考（没有 delta 流）也要能显示。
#[test]
fn claude_complete_thinking_block_without_deltas_is_kept() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    apply_claude_event(&cell, "turn", &mut state,
        &assistant("msg-1", json!([{"type": "thinking", "thinking": "整段思考"}])),).unwrap();
    let data = cell.data.lock().unwrap();
    let thinking = data.thinking.as_ref().expect("快照里的思考也要保留");
    assert_eq!(thinking.text, "整段思考");
    assert!(!thinking.active, "快照到达时该段已结束");
}

#[test]
fn claude_text_after_thinking_replaces_streamed_message() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    for event in [
        start("msg-1"), block(0, "thinking"),
        assistant("msg-1", json!([{"type": "thinking", "thinking": "分析中"}])), stop(0),
        block(1, "text"), delta(1, "我先获取今天的市场数据"),
    ] { apply_claude_event(&cell, "turn", &mut state, &event).unwrap(); }
    let streamed_id = cell.data.lock().unwrap().messages[0].id.clone();
    let text = "我先获取今天的市场数据再分析。";
    apply_claude_event(&cell, "turn", &mut state,
        &assistant("msg-1", json!([{"type": "text", "text": text}]))).unwrap();
    apply_claude_event(&cell, "turn", &mut state, &json!({"type": "result", "result": text})).unwrap();
    let data = cell.data.lock().unwrap();
    assert_eq!(data.messages.len(), 1);
    assert_eq!(data.messages[0].id, streamed_id);
    assert_eq!(data.messages[0].text, text);
}

#[test]
fn claude_completed_text_after_stop_reuses_original_index() {
    let messages = replay(&[
        start("msg-1"), block(0, "thinking"), stop(0), block(1, "text"), delta(1, "我先获取"), stop(1),
        stream(json!({"type": "message_stop"})),
        assistant("msg-1", json!([{"type": "text", "text": "我先获取今天的市场数据再分析。"}])),
    ]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "我先获取今天的市场数据再分析。");
}

#[test]
fn claude_separate_text_blocks_keep_their_order_around_tools() {
    let messages = replay(&[
        start("msg-1"), block(0, "text"), delta(0, "先搜索。"),
        assistant("msg-1", json!([{"type": "text", "text": "先搜索。"}])), stop(0),
        block(1, "tool_use"),
        assistant("msg-1", json!([{"type": "tool_use", "id": "tool-1", "name": "WebSearch", "input": {}}])), stop(1),
        block(2, "text"), delta(2, "再分析。"),
        assistant("msg-1", json!([{"type": "text", "text": "再分析。"}])), stop(2),
        json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tool-1", "content": "搜索结果"}]}}),
    ]);
    assert_eq!(messages.iter().map(|m| (m.role.as_str(), m.text.as_str())).collect::<Vec<_>>(),
        vec![("assistant", "先搜索。"), ("tool", "WebSearch\n{}"), ("assistant", "再分析。"), ("tool", "搜索结果")]);
    assert_ne!(messages[0].id, messages[2].id);
}

#[test]
fn claude_complete_only_blocks_do_not_overwrite_each_other() {
    let messages = replay(&[
        assistant("msg-1", json!([{"type": "thinking", "thinking": "分析中"}])),
        assistant("msg-1", json!([{"type": "text", "text": "第一段"}])),
        assistant("msg-1", json!([{"type": "tool_use", "id": "tool-1", "name": "WebSearch", "input": {}}])),
        assistant("msg-1", json!([{"type": "text", "text": "第二段"}])),
        assistant("msg-2", json!([{"type": "text", "text": "第三段"}])),
    ]);
    let texts: Vec<_> = messages.iter().filter(|m| m.role == "assistant").map(|m| m.text.as_str()).collect();
    assert_eq!(texts, vec!["第一段", "第二段", "第三段"]);
}

#[test]
fn claude_text_without_deltas_and_full_snapshots_are_preserved() {
    let messages = replay(&[
        start("msg-1"), block(0, "thinking"), stop(0), block(1, "text"),
        assistant("msg-1", json!([{"type": "text", "text": "完整回复"}])), stop(1),
        start("msg-2"), block(0, "thinking"), stop(0), block(1, "text"), delta(1, "快照"),
        assistant("msg-2", json!([{"type": "thinking", "thinking": "分析中"}, {"type": "text", "text": "快照回复"}])),
    ]);
    assert_eq!(messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), vec!["完整回复", "快照回复"]);
}

#[test]
fn claude_equal_text_in_different_messages_is_not_deduplicated() {
    let messages = replay(&[
        start("msg-1"), block(0, "text"), delta(0, "继续分析。"),
        assistant("msg-1", json!([{"type": "text", "text": "继续分析。"}])), stop(0),
        stream(json!({"type": "message_stop"})),
        start("msg-2"), block(0, "text"), delta(0, "继续分析。"),
        assistant("msg-2", json!([{"type": "text", "text": "继续分析。"}])), stop(0),
    ]);
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].text, messages[1].text);
    assert_ne!(messages[0].id, messages[1].id);
}

fn push_user(cell: &Cell, text: &str) {
    cell.data.lock().unwrap().messages.push(AiMessage { tool_running: false,
        id: "user-input".into(), role: "user".into(), text: text.into(), created_at: 0, skill_name: None, model_switch: None, subagent: None, subagent_key: None,
        images: Vec::new(), todo: false, system_notice: None, agent_provider: None,
    });
}

#[test]
fn claude_skill_expansion_is_marked_with_skill_name() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    push_user(&cell, "/code-review src-tauri");
    let expanded = "审查指令".repeat(1000);
    let event = json!({"type": "user", "parent_tool_use_id": "forked-command-code-review",
        "message": {"content": [{"type": "text", "text": expanded}]}});
    apply_claude_event(&cell, "turn", &mut state, &event).unwrap();
    let data = cell.data.lock().unwrap();
    let skill = data.messages.iter().find(|message| message.skill_name.is_some()).expect("应生成 Skill 消息");
    assert_eq!(skill.skill_name.as_deref(), Some("code-review"));
    assert_eq!(skill.text, expanded);
    assert_eq!(data.messages.len(), 2, "原始输入保留为独立气泡");
}

#[test]
fn claude_skill_falls_back_to_length_without_parent_field() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    push_user(&cell, "/code-review src-tauri");
    // 字段缺失但文本显著长于原始输入：按 Skill 归类。
    let expanded = "长内容".repeat(200);
    apply_claude_event(&cell, "turn", &mut state, &json!({"type": "user", "message": {"content": expanded}})).unwrap();
    let data = cell.data.lock().unwrap();
    let skill = data.messages.iter().find(|message| message.skill_name.is_some()).expect("兜底应识别 Skill");
    assert_eq!(skill.skill_name.as_deref(), Some("code-review"));
}

fn with_parent(mut value: Value, parent: &str) -> Value {
    value["parent_tool_use_id"] = json!(parent);
    value
}

#[test]
fn claude_subagent_events_are_tagged_with_task_name() {
    let messages = replay(&[
        // 主线程发起 Task：登记 tool_use_id → subagent_type。
        assistant("msg-1", json!([{"type": "tool_use", "id": "toolu-task", "name": "Task",
            "input": {"subagent_type": "Explore", "description": "检索代码", "prompt": "找相关代码"}}])),
        // 子代理流式文本（静默写入，随后被完整消息替换）。
        with_parent(stream(json!({"type": "message_start", "message": {"id": "sub-1"}})), "toolu-task"),
        with_parent(block(0, "text"), "toolu-task"),
        with_parent(delta(0, "子代理正在检索"), "toolu-task"),
        with_parent(assistant("sub-1", json!([{"type": "text", "text": "找到了三个相关文件"}])), "toolu-task"),
        // 子代理自己的工具调用与结果。
        with_parent(assistant("sub-2", json!([{"type": "tool_use", "id": "toolu-sub-read", "name": "Read",
            "input": {"path": "src/a.rs"}}])), "toolu-task"),
        with_parent(json!({"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "toolu-sub-read", "content": "文件内容"}]}}), "toolu-task"),
        // 子代理收尾 result：文本归入子代理分组，不结算主回合。
        with_parent(json!({"type": "result", "result": "共 3 个文件相关", "is_error": false}), "toolu-task"),
        // 主线程收尾。
        json!({"type": "result", "result": "检索完成", "is_error": false}),
    ]);
    // Task 调用本身是主线程工具消息，不带子代理标记。
    let task = messages.iter().find(|message| message.id == "turn-tool-toolu-task").expect("Task 调用应入列");
    assert_eq!(task.subagent, None);
    // 子代理的文本（完整消息替换了流式增量）、工具调用、结果与收尾全部带标记。
    let tagged: Vec<&AiMessage> = messages.iter()
        .filter(|message| message.subagent.as_deref() == Some("Explore")).collect();
    assert_eq!(tagged.len(), 4, "子代理应有四条消息：文本、工具、结果、收尾");
    assert!(tagged.iter().any(|message| message.role == "assistant" && message.text == "找到了三个相关文件"));
    assert!(tagged.iter().any(|message| message.role == "tool" && message.text.starts_with("Read")));
    assert!(tagged.iter().any(|message| message.role == "tool" && message.text.contains("文件内容")));
    assert!(tagged.iter().any(|message| message.text == "共 3 个文件相关"));
    // 主线程 result 文本正常补为 assistant 气泡，不受子代理干扰。
    assert!(messages.iter().any(|message| message.role == "assistant" && message.text == "检索完成" && message.subagent.is_none()));
}

#[test]
fn claude_subagent_long_text_is_not_mistaken_for_skill() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    push_user(&cell, "/review");
    let long_text = "子代理回传".repeat(150);
    let event = json!({"type": "user", "parent_tool_use_id": "toolu-task",
        "message": {"content": [{"type": "text", "text": long_text}]}});
    apply_claude_event(&cell, "turn", &mut state, &event).unwrap();
    let data = cell.data.lock().unwrap();
    assert!(data.messages.iter().all(|message| message.skill_name.is_none()),
        "带非 forked parent 的长文本不是 Skill 展开");
}

#[test]
fn claude_short_user_text_is_ignored() {
    // 短文本不判定为 Skill，也不产生气泡（避免普通回传刷屏）。
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    push_user(&cell, "/code-review src-tauri");
    apply_claude_event(&cell, "turn", &mut state, &json!({"type": "user", "message": {"content": "短回传"}})).unwrap();
    assert_eq!(cell.data.lock().unwrap().messages.len(), 1);
}

#[test]
fn claude_init_event_caches_slash_catalog() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    let init = json!({"type": "system", "subtype": "init",
        "skills": ["code-review", "simplify"],
        "slash_commands": ["cost", "model", "code-review", "simplify"],
        "terminal_slash_commands": ["doctor", "color"]});
    apply_claude_event(&cell, "turn", &mut state, &init).unwrap();
    let catalog = cell.data.lock().unwrap().slash_catalog.clone().expect("init 应写入清单");
    // User skills may be appended; preserve CLI ordering and avoid duplicates.
    assert!(catalog.skills.starts_with(&["code-review".into(), "simplify".into()]));
    assert_eq!(catalog.skills.iter().filter(|name| *name == "code-review").count(), 1);
    assert!(catalog.slash_commands.starts_with(&["cost".into(), "model".into(), "code-review".into(), "simplify".into()]));
    assert_eq!(catalog.terminal_slash_commands, vec!["doctor", "color"]);
}

#[test]
fn claude_result_only_still_provides_a_reply() {
    let messages = replay(&[json!({"type": "result", "result": "最终回复"})]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].role, "assistant");
    assert_eq!(messages[0].text, "最终回复");
}
#[test]
fn claude_delayed_completion_uses_pending_block_instead_of_latest_block() {
    let messages = replay(&[
        start("msg-1"), block(0, "text"), delta(0, "第一段"), stop(0),
        block(1, "text"), delta(1, "第二段"),
        assistant("msg-1", json!([{"type": "text", "text": "第一段完整内容"}])),
        assistant("msg-1", json!([{"type": "text", "text": "第二段完整内容"}])),
    ]);
    assert_eq!(messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), vec!["第一段完整内容", "第二段完整内容"]);
}

#[test]
fn claude_replayed_completion_uuid_is_idempotent_without_stream_events() {
    let mut event = assistant("msg-1", json!([{"type": "text", "text": "只显示一次"}]));
    event["uuid"] = json!("assistant-event-1");
    let messages = replay(&[event.clone(), event]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "只显示一次");
}

#[test]
fn claude_replayed_stream_uuid_and_late_delta_do_not_duplicate_text() {
    let mut chunk = delta(0, "正文");
    chunk["uuid"] = json!("stream-event-1");
    let messages = replay(&[
        start("msg-1"), block(0, "text"), chunk.clone(), chunk,
        assistant("msg-1", json!([{"type": "text", "text": "完整正文"}])), delta(0, "迟到片段"),
    ]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "完整正文");
}

#[test]
fn claude_text_in_content_block_start_is_preserved_once() {
    let initial = stream(json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": "开头"}}));
    let messages = replay(&[start("msg-1"), initial.clone(), initial, delta(0, "正文")]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "开头正文");
}

fn codex(method: &str, mut params: Value) -> Value {
    if params.get("threadId").is_none() { params["threadId"] = json!("thread-1"); }
    if params.get("turnId").is_none() { params["turnId"] = json!("turn-1"); }
    json!({"method": method, "params": params})
}
fn codex_state() -> CodexOutputState {
    CodexOutputState { thread_id: Some("thread-1".into()), turn_id: Some("turn-1".into()), ..Default::default() }
}
fn replay_codex(events: &[Value]) -> Vec<AiMessage> {
    let cell = cell(); let mut state = codex_state();
    for event in events { apply_codex_event(&cell, "turn", &mut state, event).unwrap(); }
    cell.data.into_inner().unwrap().messages
}

#[test]
fn codex_completion_replaces_deltas_and_ignores_late_chunks() {
    let completed = codex("item/completed", json!({"item": {"id": "answer-1", "type": "agentMessage", "text": "完整回复"}}));
    let messages = replay_codex(&[
        codex("item/agentMessage/delta", json!({"itemId": "answer-1", "delta": "完整"})),
        codex("item/agentMessage/delta", json!({"itemId": "answer-1", "delta": "回复"})),
        completed.clone(), completed,
        codex("item/agentMessage/delta", json!({"itemId": "answer-1", "delta": "完整回复"})),
    ]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].role, "assistant");
    assert_eq!(messages[0].text, "完整回复");
}

#[test]
fn codex_command_start_output_and_completion_share_one_message() {
    let started = codex("item/started", json!({"item": {"id": "cmd-1", "type": "commandExecution", "command": "echo hello", "aggregatedOutput": ""}}));
    let completed = codex("item/completed", json!({"item": {"id": "cmd-1", "type": "commandExecution", "command": "echo hello", "aggregatedOutput": "hello"}}));
    let messages = replay_codex(&[
        started.clone(), codex("item/commandExecution/outputDelta", json!({"itemId": "cmd-1", "delta": "hel"})),
        codex("item/commandExecution/outputDelta", json!({"itemId": "cmd-1", "delta": "lo"})),
        completed.clone(), completed, started,
        codex("item/commandExecution/outputDelta", json!({"itemId": "cmd-1", "delta": "hello"})),
    ]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].role, "tool");
    assert_eq!(messages[0].text, "echo hello\nhello");
}

#[test]
fn codex_output_before_started_is_kept_in_same_command_message() {
    let messages = replay_codex(&[
        codex("item/commandExecution/outputDelta", json!({"itemId": "cmd-1", "delta": "hello"})),
        codex("item/started", json!({"item": {"id": "cmd-1", "type": "commandExecution", "command": "echo hello", "aggregatedOutput": ""}})),
    ]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "echo hello\nhello");
}

#[test]
fn codex_turn_snapshot_updates_existing_reply_without_adding_another() {
    let messages = replay_codex(&[
        codex("item/agentMessage/delta", json!({"itemId": "answer-1", "delta": "回复"})),
        codex("turn/completed", json!({"turn": {"id": "turn-1", "status": "completed", "items": [
            {"id": "answer-1", "type": "agentMessage", "text": "回复完整内容"},
        ]}})),
    ]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "回复完整内容");
}

#[test]
fn codex_foreign_thread_and_turn_do_not_add_or_finish_current_reply() {
    let cell = cell(); let mut state = codex_state();
    for event in [
        codex("item/agentMessage/delta", json!({"threadId": "subagent-thread", "itemId": "answer-2", "delta": "其它线程"})),
        codex("item/completed", json!({"turnId": "previous-turn", "item": {"id": "answer-3", "type": "agentMessage", "text": "旧回合"}})),
        codex("turn/completed", json!({"threadId": "subagent-thread", "turn": {"id": "turn-1", "status": "completed"}})),
    ] { assert!(!apply_codex_event(&cell, "turn", &mut state, &event).unwrap()); }
    assert!(cell.data.lock().unwrap().messages.is_empty());
}

#[test]
fn codex_equal_text_from_distinct_items_is_preserved() {
    let messages = replay_codex(&[
        codex("item/completed", json!({"item": {"id": "answer-1", "type": "agentMessage", "text": "继续分析"}})),
        codex("item/completed", json!({"item": {"id": "answer-2", "type": "agentMessage", "text": "继续分析"}})),
    ]);
    assert_eq!(messages.len(), 2);
    assert_ne!(messages[0].id, messages[1].id);
}

#[test]
fn codex_missing_item_ids_are_ignored_instead_of_sharing_a_null_key() {
    let messages = replay_codex(&[
        codex("item/agentMessage/delta", json!({"delta": "无标识片段"})),
        codex("item/completed", json!({"item": {"type": "agentMessage", "text": "无标识快照"}})),
    ]);
    assert!(messages.is_empty());
}

/// 原生会话切换供应商/模型：配置更新 + 写入可渲染的切换分段；运行中更新配置，下一回合生效。
#[test]
fn switch_model_updates_config_and_writes_divider() {
    use crate::models::llm_provider::{LlmModelConfig, LlmProviderInput};
    let directory = std::env::temp_dir().join(format!("ai-switch-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&directory).unwrap();
    crate::services::PathService::set_test_data_dir(Some(directory.clone()));
    let verify = || {
        let saved = crate::services::llm_provider_service::save_provider(LlmProviderInput {
            id: String::new(), name: "切换中转".into(), base_url: "https://a.example/v1".into(),
            auth_type: "ANTHROPIC_AUTH_TOKEN".into(), api_key: Some("secret".into()), is_default: true,
            default_effort_level: "high".into(), default_model: String::new(), models_url: String::new(),
            enabled_models: vec![
                LlmModelConfig { id: "m1".into(), enabled: true, context_window: 0, effort_level: String::new(), max_output_tokens: 0 },
                LlmModelConfig { id: "m2".into(), enabled: true, context_window: 0, effort_level: String::new(), max_output_tokens: 0 },
            ],
            sort_index: 0,
        }).unwrap();
        let provider_id = format!("llm:{}", saved.id);
        let data = create("switch-owner", CreateAiSession {
            provider: "claude".into(), provider_id: Some(provider_id.clone()), project_path: "/tmp".into(),
            model: Some("m1".into()), reasoning_effort: None, resume_session_id: None,
            plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
        }).unwrap();

        let switched = switch_model(&data.id, "switch-owner", &provider_id, "m2").unwrap();
        assert_eq!(switched.model.as_deref(), Some("m2"));
        let divider = switched.messages.iter().find(|m| m.role == "system").expect("应写入切换分段");
        let info = divider.model_switch.as_ref().unwrap();
        assert_eq!(info.from_model.as_deref(), Some("m1"));
        assert_eq!(info.to_model.as_deref(), Some("m2"));
        assert_eq!(info.to_provider.as_deref(), Some("切换中转"));
        // 携带可读文本：旧客户端（不认识 modelSwitch）也能显示切换说明。
        assert!(divider.text.contains("m1") && divider.text.contains("m2"));
        // 相同配置重复切换是幂等的，不再叠加分段。
        let again = switch_model(&data.id, "switch-owner", &provider_id, "m2").unwrap();
        assert_eq!(again.messages.iter().filter(|m| m.role == "system").count(), 1);

        // Running turns keep their worker until completion; only the next turn uses the new model.
        let cell = registry().lock().unwrap().values()
            .find(|c| c.path.file_stem().and_then(|s| s.to_str()) == Some(data.id.as_str()))
            .cloned().expect("会话应已注册");
        let (tx, rx) = mpsc::channel();
        *cell.control.lock().unwrap() = Some(WorkerHandle {
            id: 91, tx: Arc::new(tx), signal: Arc::new(WorkerSignal::default()),
        });
        cell.data.lock().unwrap().status = "running".into();
        let deferred = switch_model(&data.id, "switch-owner", &provider_id, "m1").unwrap();
        assert_eq!(deferred.status, "running");
        assert_eq!(deferred.model.as_deref(), Some("m1"));
        assert_eq!(deferred.messages.iter().filter(|m| m.model_switch.is_some()).count(), 2);
        // 同一供应商内 Claude 模型切换通过 set_model 控制请求热切，不再标记退休常驻进程。
        assert!(!cell.retire_after_turn.load(Ordering::Acquire));
        assert!(matches!(rx.try_recv(), Ok(Control::SetConfigOption { config_id, value })
            if config_id == "model" && value == "m1"));
        assert!(rx.try_recv().is_err());
        assert!(!retire_for_config_change(&cell, 91).unwrap());
        cell.data.lock().unwrap().status = "idle".into();
        assert!(!retire_for_config_change(&cell, 91).unwrap());
        assert!(cell.control.lock().unwrap().is_some());
        let disk: AiSession = serde_json::from_slice(&fs::read(&cell.path).unwrap()).unwrap();
        assert_eq!(disk.model.as_deref(), Some("m1"));
        delete(&data.id, "switch-owner").unwrap();
    };
    verify();
    crate::services::PathService::set_test_data_dir(None);
    let _ = fs::remove_dir_all(&directory);
}

#[test]
fn new_session_follows_provider_effort_and_context_and_initial_permission() {
    use crate::models::llm_provider::{LlmModelConfig, LlmProviderInput};
    let directory = std::env::temp_dir().join(format!("ai-default-follow-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&directory).unwrap();
    crate::services::PathService::set_test_data_dir(Some(directory.clone()));
    let run = || {
        let saved = crate::services::llm_provider_service::save_provider(LlmProviderInput {
            id: String::new(), name: "默认跟随".into(), base_url: "https://a.example/v1".into(),
            auth_type: "ANTHROPIC_AUTH_TOKEN".into(), api_key: Some("secret".into()), is_default: true,
            default_effort_level: "high".into(), default_model: String::new(), models_url: String::new(),
            enabled_models: vec![
                LlmModelConfig { id: "m1".into(), enabled: true, context_window: 640_000, effort_level: "xhigh".into(), max_output_tokens: 0 },
                LlmModelConfig { id: "m2".into(), enabled: true, context_window: 0, effort_level: String::new(), max_output_tokens: 0 },
            ],
            sort_index: 0,
        }).unwrap();
        let provider_id = format!("llm:{}", saved.id);
        let data = create("follow-owner", CreateAiSession {
            provider: "claude".into(), provider_id: Some(provider_id.clone()), project_path: "/tmp".into(),
            model: Some("m1".into()), reasoning_effort: None, resume_session_id: None,
            plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: Some("acceptEdits".into()),
        }).unwrap();
        assert_eq!(data.permission_mode.as_deref(), Some("acceptEdits"));
        assert_eq!(data.reasoning_effort, None);
        let opt = data.config_options.iter().find(|o| o.id == "reasoning_effort").unwrap();
        assert_eq!(opt.current_value, "xhigh");
        assert_eq!(opt.options.iter().find(|c| c.value == "xhigh").map(|c| c.name.as_str()), Some("极高"));
        assert_eq!(data.usage.as_ref().unwrap().context.window_tokens, Some(640_000));

        // 显式选择「默认」回到供应商档位，切换模型后跟随新模型默认档位并丢弃旧模型窗口。
        let explicit = set_config_option(&data.id, "follow-owner", "reasoning_effort", "low").unwrap();
        assert_eq!(explicit.reasoning_effort.as_deref(), Some("low"));
        let reset = set_config_option(&data.id, "follow-owner", "reasoning_effort", "default").unwrap();
        assert_eq!(reset.reasoning_effort, None);
        assert_eq!(reset.config_options[0].current_value, "xhigh");
        let switched = switch_model(&data.id, "follow-owner", &provider_id, "m2").unwrap();
        assert_eq!(switched.config_options[0].current_value, "high");
        assert_ne!(switched.usage.as_ref().unwrap().context.window_tokens, Some(640_000));
        delete(&data.id, "follow-owner").unwrap();
    };
    run();
    crate::services::PathService::set_test_data_dir(None);
    let _ = fs::remove_dir_all(&directory);

    assert_eq!(normalize_permission_mode(Some("bypassPermissions")).unwrap().as_deref(), Some("bypassPermissions"));
    assert_eq!(normalize_permission_mode(Some("auto")).unwrap(), None);
    assert!(normalize_permission_mode(Some("invalid")).is_err());

    let mut settings = json!({
        "env": { "CLAUDE_CODE_EFFORT_LEVEL": "high" },
        "effortLevel": "high",
        "modelSettings": { "m1": { "effortLevel": "high" } },
    });
    super::super::ai_catalog_service::apply_effort_override(&mut settings, Some("m1"), Some("low"));
    assert_eq!(settings.pointer("/env/CLAUDE_CODE_EFFORT_LEVEL").and_then(Value::as_str), Some("low"));
    assert_eq!(settings.get("effortLevel").and_then(Value::as_str), Some("low"));
    assert_eq!(settings.pointer("/modelSettings/m1/effortLevel").and_then(Value::as_str), Some("low"));
    super::super::ai_catalog_service::apply_effort_override(&mut settings, Some("m1"), Some("max"));
    assert_eq!(settings.pointer("/env/CLAUDE_CODE_EFFORT_LEVEL").and_then(Value::as_str), Some("max"));
    assert!(settings.get("effortLevel").is_none() && settings.get("modelSettings").is_none());
}



/// 用结构化 RPC 对端驱动真实 worker 循环，不启动 CLI、不调用模型接口。
struct CodexScriptInput<F> {
    buffer: Vec<u8>,
    on_request: F,
}
impl<F: FnMut(Value)> Write for CodexScriptInput<F> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.buffer.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        let request = serde_json::from_slice(&self.buffer).unwrap();
        self.buffer.clear();
        (self.on_request)(request);
        Ok(())
    }
}
fn saved_codex_cell(thread_id: Option<&str>) -> SavedCell {
    let saved = SavedCell::new();
    {
        let mut data = saved.0.data.lock().unwrap();
        data.provider = "codex".into();
        data.thread_id = thread_id.map(str::to_string);
        data.project_path = saved.0.path.parent().unwrap().to_string_lossy().into_owned();
        data.status = "idle".into();
    }
    persist(&saved.0).unwrap();
    saved
}
fn run_codex_script(saved: &SavedCell, prompt: Option<&PendingInput>,
    mut script: impl FnMut(&Value, &mpsc::Sender<Control>, &mpsc::Sender<Result<Value>>) -> bool,
) -> (Result<WorkerExit>, Vec<Value>) {
    let (control_tx, controls) = mpsc::channel();
    let (output_tx, output) = mpsc::channel();
    output_tx.send(Ok(json!({"id":1,"result":{}}))).unwrap();
    let mut requests = Vec::new();
    let session = saved.0.data.lock().unwrap().clone();
    let mut stdin = CodexScriptInput { buffer: Vec::new(), on_request: |request: Value| {
        requests.push(request.clone());
        if script(&request, &control_tx, &output_tx) { return; }
        let result = match request["method"].as_str() {
            Some("initialized") => return,
            Some("skills/list") => json!({"skills":[]}),
            Some("config/read") => json!({"config":{}}),
            Some("thread/start" | "thread/resume") => {
                output_tx.send(Ok(json!({"id":request["id"],"result":{"thread":{"id":"thread-1"}}}))).unwrap();
                // 等握手响应被处理后，用无副作用的未知 RPC 触发客户端写回，模拟此时用户输入。
                output_tx.send(Ok(json!({"id":"ready-probe","method":"test/ready","params":{}}))).unwrap();
                return;
            }
            None if matches!(request["id"].as_str(), Some("ready-probe" | "ack-probe")) => return,
            _ => panic!("unexpected Codex request: {request}"),
        };
        output_tx.send(Ok(json!({"id":request["id"],"result":result}))).unwrap();
    }};
    let result = run_codex(&saved.0, &session, prompt, &super::super::ai_permission_service::NativePermissions::default(),
        &mut stdin, controls, output, Arc::new(Mutex::new(String::new())), 1, &WorkerSignal::default());
    drop(stdin);
    (result, requests)
}
fn codex_test_input() -> PendingInput {
    PendingInput { text: "first input".into(), request_id: "request-1".into(), images: Vec::new() }
}
fn send_codex_test_input(saved: &SavedCell, controls: &mpsc::Sender<Control>) {
    let input = codex_test_input();
    message(&saved.0, &input.request_id, "user", &input.text, false);
    saved.0.data.lock().unwrap().status = "running".into();
    controls.send(Control::Message { text: input.text, request_id: input.request_id, images: input.images }).unwrap();
}
fn assert_codex_first_turn(timing: &str) {
    let saved = saved_codex_cell(None);
    let input = codex_test_input();
    let initial = (timing == "initial").then_some(&input);
    let mut accepted = false;
    let (result, requests) = run_codex_script(&saved, initial, |request, controls, output| {
        if (timing == "handshake" && request["method"] == "config/read")
            || (!accepted && request["id"] == "ready-probe" && matches!(timing, "ready" | "queued")) {
            accepted = true;
            if timing == "queued" {
                saved.0.data.lock().unwrap().pending_inputs.push(codex_test_input());
            } else { send_codex_test_input(&saved, controls); }
        }
        if request["id"] == "ack-probe" {
            assert!(saved.0.data.lock().unwrap().thread_id.is_none());
            assert!(saved.read().thread_id.is_none());
        }
        if request["method"] != "turn/start" { return false; }
        // 首轮启动事件前（包括 RPC 已受理时），都不能把空线程标记为可恢复。
        assert!(saved.0.data.lock().unwrap().thread_id.is_none());
        assert!(saved.read().thread_id.is_none());
        assert_eq!(request["params"]["threadId"], "thread-1");
        assert_eq!(request["params"]["input"][0]["text"], "first input");
        output.send(Ok(json!({"id":request["id"],"result":{"turn":{"id":"turn-1"}}}))).unwrap();
        output.send(Ok(json!({"id":"ack-probe","method":"test/acknowledged","params":{}}))).unwrap();
        output.send(Ok(json!({"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1"}}}))).unwrap();
        output.send(Err("script complete".into())).unwrap();
        true
    });
    assert!(matches!(result, Err(ref error) if error == "script complete"));
    assert_eq!(saved.read().thread_id.as_deref(), Some("thread-1"));
    let methods: Vec<_> = requests.iter().filter_map(|request| request["method"].as_str()).collect();
    assert_eq!(methods, ["initialized", "skills/list", "config/read", "thread/start", "turn/start"]);
    if timing == "queued" { assert!(saved.0.data.lock().unwrap().pending_inputs.is_empty()); }
}
#[test]
fn codex_prewarmed_first_message_starts_turn_without_resuming_empty_thread() { assert_codex_first_turn("ready"); }
#[test]
fn codex_message_during_handshake_waits_for_thread_start() { assert_codex_first_turn("handshake"); }
#[test]
fn codex_first_queued_message_starts_turn_without_resuming_empty_thread() { assert_codex_first_turn("queued"); }
#[test]
fn codex_initial_prompt_persists_thread_only_after_turn_started() { assert_codex_first_turn("initial"); }

#[test]
fn codex_empty_prewarm_retirement_does_not_persist_unresumable_thread() {
    let saved = saved_codex_cell(None);
    let (result, requests) = run_codex_script(&saved, None, |request, controls, _| {
        if request["id"] == "ready-probe" { controls.send(Control::Retire).unwrap(); }
        false
    });
    assert!(matches!(result, Ok(WorkerExit::Retired)));
    assert!(saved.0.data.lock().unwrap().thread_id.is_none());
    assert!(saved.read().thread_id.is_none());
    assert!(!requests.iter().any(|request| request["method"] == "turn/start"));
}

#[test]
fn codex_existing_thread_waits_for_handshake_before_resuming_and_keeps_context() {
    let saved = saved_codex_cell(Some("thread-1"));
    let (result, requests) = run_codex_script(&saved, None, |request, controls, output| {
        if request["method"] == "initialized" { send_codex_test_input(&saved, controls); }
        if request["method"] != "turn/start" { return false; }
        assert_eq!(saved.read().thread_id.as_deref(), Some("thread-1"));
        output.send(Ok(json!({"id":request["id"],"result":{"turn":{"id":"turn-1"}}}))).unwrap();
        output.send(Err("script complete".into())).unwrap();
        true
    });
    assert!(matches!(result, Err(ref error) if error == "script complete"));
    let methods: Vec<_> = requests.iter().filter_map(|request| request["method"].as_str()).collect();
    assert_eq!(methods, ["initialized", "skills/list", "config/read", "thread/resume", "turn/start"]);
}

#[test]
fn codex_missing_existing_rollout_is_not_silently_replaced_with_empty_thread() {
    let saved = saved_codex_cell(Some("missing-thread"));
    let (result, requests) = run_codex_script(&saved, Some(&codex_test_input()), |request, _, output| {
        if request["method"] != "thread/resume" { return false; }
        output.send(Ok(json!({"id":request["id"],"error":{"code":-32600,
            "message":"no rollout found for thread id missing-thread"}}))).unwrap();
        true
    });
    assert!(matches!(result, Err(ref error) if error.contains("no rollout found")));
    assert_eq!(saved.read().thread_id.as_deref(), Some("missing-thread"));
    assert!(!requests.iter().any(|request| request["method"] == "thread/start"));
}

#[test]
fn codex_rejected_first_turn_does_not_persist_unresumable_thread() {
    let saved = saved_codex_cell(None);
    let (result, _) = run_codex_script(&saved, Some(&codex_test_input()), |request, _, output| {
        if request["method"] != "turn/start" { return false; }
        output.send(Ok(json!({"id":request["id"],"error":{"code":-32600,"message":"turn rejected"}}))).unwrap();
        true
    });
    assert!(matches!(result, Err(ref error) if error == "turn rejected"));
    assert!(saved.0.data.lock().unwrap().thread_id.is_none());
    assert!(saved.read().thread_id.is_none());
}

#[test]
fn codex_existing_ready_thread_refreshes_configuration_before_next_turn() {
    let saved = saved_codex_cell(Some("thread-1"));
    let mut accepted = false;
    let (result, requests) = run_codex_script(&saved, None, |request, controls, output| {
        if !accepted && request["id"] == "ready-probe" {
            accepted = true;
            send_codex_test_input(&saved, controls);
        }
        if request["method"] != "turn/start" { return false; }
        output.send(Ok(json!({"id":request["id"],"result":{"turn":{"id":"turn-1"}}}))).unwrap();
        output.send(Err("script complete".into())).unwrap();
        true
    });
    assert!(matches!(result, Err(ref error) if error == "script complete"));
    let resumes: Vec<_> = requests.iter().filter(|request| request["method"] == "thread/resume").collect();
    assert_eq!(resumes.len(), 2);
    for request in resumes {
        assert_eq!(request["params"]["threadId"], "thread-1");
        assert!(request["params"]["developerInstructions"].is_string());
    }
    assert_eq!(saved.read().thread_id.as_deref(), Some("thread-1"));
    assert!(!requests.iter().any(|request| request["method"] == "thread/start"));
}

#[test]
fn claude_bash_progress_streams_output_and_clears_running_on_result() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    let tool_use = json!({
        "type": "assistant",
        "message": { "id": "msg-1", "content": [{
            "type": "tool_use", "id": "toolu_bash1", "name": "Bash",
            "input": { "command": "for i in 1 2; do echo tick$i; sleep 1; done" }
        }]}
    });
    apply_claude_event(&cell, "turn", &mut state, &tool_use).unwrap();
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.messages.len(), 1);
        assert_eq!(data.messages[0].id, "turn-tool-toolu_bash1");
        assert!(data.messages[0].tool_running);
    }

    // CLI progress 帧：data.output 为增量、fullOutput 为累计快照；同 tool_use_id 更新同一条进度消息。
    let p1 = json!({"type": "progress", "toolUseID": "toolu_bash1", "data": {"type": "bash_progress", "output": "tick1\n", "fullOutput": "tick1\n"}});
    let p2 = json!({"type": "progress", "toolUseID": "toolu_bash1", "data": {"type": "bash_progress", "output": "tick2\n", "fullOutput": "tick1\ntick2\n"}});
    apply_claude_event(&cell, "turn", &mut state, &p1).unwrap();
    apply_claude_event(&cell, "turn", &mut state, &p2).unwrap();
    // SDK tool_progress 带非 Bash 的 tool_use_id：不能误挂到正在运行的 Bash 上。
    let sdk_p = json!({"type": "tool_progress", "tool_use_id": "progress-other", "data": {"fullOutput": "wrong\n"}});
    apply_claude_event(&cell, "turn", &mut state, &sdk_p).unwrap();
    {
        let data = cell.data.lock().unwrap();
        let progress = data.messages.iter().find(|m| m.id == "turn-progress-toolu_bash1").unwrap();
        assert_eq!(progress.text, "tick1\ntick2\n");
    }
    let matching = json!({"type": "progress", "toolUseID": "toolu_bash1", "data": {"type": "bash_progress", "fullOutput": "tick1\ntick2\ntick3\n"}});
    apply_claude_event(&cell, "turn", &mut state, &matching).unwrap();
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.messages.len(), 2);
        let progress = data.messages.iter().find(|m| m.id == "turn-progress-toolu_bash1").unwrap();
        assert_eq!(progress.text, "tick1\ntick2\ntick3\n");
        assert!(progress.tool_running);
        assert!(data.messages[0].tool_running);
    }

    let result = json!({
        "type": "user",
        "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "toolu_bash1", "content": "tick1\ntick2\n" }] }
    });
    apply_claude_event(&cell, "turn", &mut state, &result).unwrap();
    let data = cell.data.lock().unwrap();
    let call = data.messages.iter().find(|m| m.id == "turn-tool-toolu_bash1").unwrap();
    assert!(!call.tool_running);
    assert!(state.pending_shell_tools.is_empty());
}

#[test]
fn non_shell_tool_call_is_not_marked_running_by_claude_bash_tracker() {
    let cell = cell();
    let mut state = ClaudeOutputState::default();
    let read_call = json!({
        "type": "assistant",
        "message": { "id": "msg-r", "content": [{ "type": "tool_use", "id": "toolu_read", "name": "Read", "input": {"file_path": "a.rs"} }] }
    });
    apply_claude_event(&cell, "turn", &mut state, &read_call).unwrap();
    assert!(!cell.data.lock().unwrap().messages[0].tool_running);
}

#[test]
fn codex_command_tool_running_tracks_lifecycle_and_in_progress_snapshot() {
    let started = codex("item/started", json!({"item": {"id": "cmd-r1", "type": "commandExecution", "command": "echo hi", "aggregatedOutput": ""}}));
    let delta = codex("item/commandExecution/outputDelta", json!({"itemId": "cmd-r1", "delta": "hi\n"}));
    let completed = codex("item/completed", json!({"item": {"id": "cmd-r1", "type": "commandExecution", "command": "echo hi", "aggregatedOutput": "hi\n"}}));
    let messages = replay_codex(&[started, delta, completed]);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "echo hi\nhi\n");
    assert!(!messages[0].tool_running);

    // Codex 0.178+ turn/completed 的 items 只是 Summary（通常为空数组），后台命令必须继续运行直到自己的 item/completed。
    let cell = cell();
    let mut state = codex_state();
    apply_codex_event(&cell, "turn", &mut state, &codex("item/started", json!({"item": {"id": "bg-1", "type": "commandExecution", "command": "tail -f app.log"}}))).unwrap();
    assert!(cell.data.lock().unwrap().messages[0].tool_running);
    apply_codex_event(&cell, "turn", &mut state, &codex("turn/completed", json!({"turn": {"id": "turn-1", "status": "completed", "items": [
        {"id": "msg-1", "type": "agentMessage", "text": "已在后台启动"}
    ]}}))).unwrap();
    assert!(cell.data.lock().unwrap().messages.iter().any(|m| m.id == "turn-item-bg-1" && m.tool_running));
    apply_codex_event(&cell, "turn", &mut state, &codex("item/completed", json!({"item": {"id": "bg-1", "type": "commandExecution", "command": "tail -f app.log", "status": "completed", "aggregatedOutput": "log line\n"}}))).unwrap();
    assert!(!cell.data.lock().unwrap().messages.iter().find(|m| m.id == "turn-item-bg-1").unwrap().tool_running);
}

#[test]
fn acp_tool_call_format_includes_command_raw_output_and_labeled_paths() {
    let text = acp::format_tool_call_text(&json!({
        "title": "Bash",
        "status": "in_progress",
        "rawInput": { "command": "sh build.sh" },
        "locations": [{ "path": "src/main.sh" }],
        "rawOutput": "compiling...\n"
    }));
    assert_eq!(text, "Bash（执行中）\n$ sh build.sh\n路径：src/main.sh\ncompiling...\n");
}

#[test]
fn project_slash_catalog_includes_builtin_goal_nested_commands_system_skills_and_descriptions() {
    let temp = std::env::temp_dir().join(format!("tb-slash-cat-{}", Uuid::new_v4()));
    let skill_a = temp.join(".agents/skills/my_custom_folder");
    let skill_sys = temp.join(".codex/skills/.system/sys-helper");
    let nested_cmd = temp.join(".claude/commands/git");
    let agy_workflow = temp.join(".agent/workflows");
    fs::create_dir_all(&skill_a).unwrap();
    fs::create_dir_all(&skill_sys).unwrap();
    fs::create_dir_all(&nested_cmd).unwrap();
    fs::create_dir_all(&agy_workflow).unwrap();

    fs::write(
        skill_a.join("SKILL.md"),
        "---\nname: custom-skill\ndescription: >\n  第一行技能说明\n  第二行技能说明\n---\n# Body\n",
    )
    .unwrap();
    fs::write(
        skill_sys.join("SKILL.md"),
        "---\nname: sys-helper\ndescription: \"Codex 系统内置辅助技能\"\n---\n",
    )
    .unwrap();
    fs::write(
        nested_cmd.join("ship.md"),
        "---\ndescription: 自动检查并提交发布变更\n---\n运行检查并提交",
    )
    .unwrap();
    fs::write(
        agy_workflow.join("deploy-preview.md"),
        "# 构建并部署预览环境\n详细步骤...",
    )
    .unwrap();

    let project_str = temp.to_string_lossy().to_string();

    // Antigravity: 未启动 CLI 前已包含 /goal 等内置斜杠命令、工作流命令及 frontmatter 描述
    let agy_cat = initial_project_slash_catalog(&project_str, "antigravity", None).expect("应生成 AGY 初始目录");
    assert!(agy_cat.slash_commands.contains(&"goal".to_string()), "AGY 目录必须包含 /goal");
    assert!(agy_cat.slash_commands.contains(&"boost".to_string()));
    assert!(agy_cat.slash_commands.contains(&"teamwork".to_string()));
    assert!(agy_cat.slash_commands.contains(&"deploy-preview".to_string()));
    assert!(agy_cat.skills.contains(&"custom-skill".to_string()), "应采用 frontmatter name 而非目录名");
    assert_eq!(
        agy_cat.descriptions.get("custom-skill").map(String::as_str),
        Some("第一行技能说明 第二行技能说明"),
    );
    assert_eq!(
        agy_cat.descriptions.get("deploy-preview").map(String::as_str),
        Some("构建并部署预览环境"),
    );
    assert!(agy_cat.descriptions.get("goal").is_some_and(|d| !d.is_empty()));

    // Claude: 支持嵌套 commands/git/ship.md -> git:ship 及描述提取
    let claude_cat = initial_project_slash_catalog(&project_str, "claude", None).expect("应生成 Claude 初始目录");
    assert!(claude_cat.slash_commands.contains(&"git:ship".to_string()));
    assert_eq!(
        claude_cat.descriptions.get("git:ship").map(String::as_str),
        Some("自动检查并提交发布变更"),
    );

    // Codex: 支持 .codex/skills/.system/<name>/SKILL.md 扫描与 skills/list 描述解析
    let mut codex_cat = parse_codex_skills_catalog(&json!({
        "data": [{
            "skills": [{
                "name": "imagegen",
                "enabled": true,
                "interface": { "shortDescription": "生成与编辑位图素材" }
            }]
        }]
    }));
    merge_project_skills(&mut codex_cat, &project_str, "codex");
    assert!(codex_cat.skills.contains(&"sys-helper".to_string()));
    assert_eq!(
        codex_cat.descriptions.get("sys-helper").map(String::as_str),
        Some("Codex 系统内置辅助技能"),
    );
    assert_eq!(
        codex_cat.descriptions.get("imagegen").map(String::as_str),
        Some("生成与编辑位图素材"),
    );

    let _ = fs::remove_dir_all(&temp);
}

fn handoff_test_guard(name: &str) -> (std::sync::MutexGuard<'static, ()>, PathBuf) {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let guard = LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|e| e.into_inner());
    let dir = std::env::temp_dir().join(format!("tb-handoff-{name}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    crate::services::PathService::set_test_data_dir(Some(dir.clone()));
    (guard, dir)
}

fn cleanup_test_session(id: &str, owner: &str, dir: &Path) {
    let path = dir.join("AiSessions").join(format!("{id}.json"));
    registry().lock().unwrap().remove(&path);
    crate::services::PathService::set_test_data_dir(None);
    let _ = fs::remove_dir_all(dir);
    let _ = owner;
}

fn append_plain_msg(data: &mut AiSession, id: &str, role: &str, text: &str) {
    data.messages.push(AiMessage { tool_running: false, id: id.into(), role: role.into(), text: text.into(),
        created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, subagent: None, subagent_key: None,
        model_switch: None, images: Vec::new(), todo: false, system_notice: None, agent_provider: if role == "assistant" { Some(data.provider.clone()) } else { None } });
}

#[test]
fn handoff_preserves_provider_threads_and_builds_delta_on_return() {
    let (_guard, dir) = handoff_test_guard("delta");
    let owner = "handoff-owner";
    let created = create(owner, CreateAiSession {
        provider: "claude".into(), provider_id: Some("default:claude".into()), project_path: dir.to_string_lossy().into_owned(),
        model: None, reasoning_effort: None, resume_session_id: None,
        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
    }).unwrap();
    let id = created.id.clone();
    {
        let cell = load(&id, owner).unwrap();
        let mut data = cell.data.lock().unwrap();
        data.thread_id = Some("claude-thread-orig".into());
        append_plain_msg(&mut data, "m1", "user", "最初需求：实现用户登录");
        append_plain_msg(&mut data, "m2", "assistant", "Claude 给出登录方案");
        append_plain_msg(&mut data, "m3", "tool", "Edit\nsrc/auth.rs");
        persist_data(&cell, &data).unwrap();
    }
    let agy = handoff_provider(&id, owner, "antigravity", "", "").unwrap();
    assert_eq!(agy.provider, "antigravity");
    assert_eq!(agy.thread_id, None);
    let saved_claude = agy.provider_threads.get("claude").unwrap();
    assert_eq!(saved_claude.thread_id.as_deref(), Some("claude-thread-orig"));
    assert_eq!(saved_claude.last_seen_msg_count, 3);
    {
        let cell = load(&id, owner).unwrap();
        let data = cell.data.lock().unwrap();
        assert!(data.pending_handoff_context.as_deref().unwrap_or("").contains("最初需求：实现用户登录"));
        drop(data);
        let mut data = cell.data.lock().unwrap();
        data.thread_id = Some("agy-thread-1".into());
        append_plain_msg(&mut data, "m5", "user", "按方案实施登录模块");
        append_plain_msg(&mut data, "m6", "assistant", "Antigravity 已修改 src/login.rs 并完成接线");
        persist_data(&cell, &data).unwrap();
    }
    let back = handoff_provider(&id, owner, "claude", "", "").unwrap();
    assert_eq!(back.provider, "claude");
    assert_eq!(back.thread_id.as_deref(), Some("claude-thread-orig"));
    let saved_agy = back.provider_threads.get("antigravity").unwrap();
    assert_eq!(saved_agy.thread_id.as_deref(), Some("agy-thread-1"));
    let delta_ctx = {
        let cell = load(&id, owner).unwrap();
        let ctx = cell.data.lock().unwrap().pending_handoff_context.clone().unwrap_or_default();
        ctx
    };
    assert!(delta_ctx.contains("增量"), "切回应走增量交接：{delta_ctx}");
    assert!(delta_ctx.contains("Antigravity 已修改 src/login.rs 并完成接线"), "{delta_ctx}");
    assert!(!delta_ctx.contains("最初需求：实现用户登录"), "增量上下文不应重复全量原始需求：{delta_ctx}");
    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn handoff_sanitizes_slash_commands_for_antigravity() {
    let raw = "先执行 /compact 再 /plan\n参考 src/a/b.rs 与 /usr/local/bin 路径，保留 ./x";
    let clean = sanitize_slash_commands_for_acp(raw);
    assert!(clean.contains("/\u{2060}compact"), "{clean}");
    assert!(clean.contains("/\u{2060}plan"), "{clean}");
    assert!(clean.contains("src/a/b.rs"), "{clean}");
    assert!(clean.contains("/usr/local/bin"), "{clean}");

    let (_guard, dir) = handoff_test_guard("sanitize");
    let owner = "handoff-owner";
    let created = create(owner, CreateAiSession {
        provider: "claude".into(), provider_id: Some("default:claude".into()), project_path: dir.to_string_lossy().into_owned(),
        model: None, reasoning_effort: None, resume_session_id: None,
        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
    }).unwrap();
    let id = created.id.clone();
    {
        let cell = load(&id, owner).unwrap();
        let mut data = cell.data.lock().unwrap();
        append_plain_msg(&mut data, "u1", "user", "请不要执行 /compact，先看 src/a/b.rs");
        persist_data(&cell, &data).unwrap();
    }
    handoff_provider(&id, owner, "antigravity", "", "").unwrap();
    let ctx = {
        let cell = load(&id, owner).unwrap();
        let ctx = cell.data.lock().unwrap().pending_handoff_context.clone().unwrap_or_default();
        ctx
    };
    assert!(ctx.contains("/\u{2060}compact"), "{ctx}");
    assert!(ctx.contains("src/a/b.rs"), "{ctx}");
    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn clear_and_rewind_reset_provider_threads() {
    let (_guard, dir) = handoff_test_guard("clear-rewind");
    let owner = "handoff-owner";
    let created = create(owner, CreateAiSession {
        provider: "claude".into(), provider_id: Some("default:claude".into()), project_path: dir.to_string_lossy().into_owned(),
        model: None, reasoning_effort: None, resume_session_id: None,
        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
    }).unwrap();
    let id = created.id.clone();
    {
        let cell = load(&id, owner).unwrap();
        let mut data = cell.data.lock().unwrap();
        data.provider_threads.insert("codex".into(), ProviderThreadState {
            thread_id: Some("cx-1".into()), provider_id: None, model: None, last_seen_msg_count: 1,
        });
        append_plain_msg(&mut data, "u1", "user", "第一条");
        append_plain_msg(&mut data, "u2", "user", "第二条");
        persist_data(&cell, &data).unwrap();
    }
    let cleared = run_command(&id, owner, "clear").unwrap();
    assert!(cleared.provider_threads.is_empty());
    {
        let cell = load(&id, owner).unwrap();
        let mut data = cell.data.lock().unwrap();
        data.provider_threads.insert("codex".into(), ProviderThreadState {
            thread_id: Some("cx-1".into()), provider_id: None, model: None, last_seen_msg_count: 1,
        });
        persist_data(&cell, &data).unwrap();
    }
    let rewound = rewind(&id, owner, "u2", false).unwrap();
    assert!(rewound.provider_threads.is_empty(), "rewind 必须清空 provider_threads");
    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn send_with_target_handoff_switches_atomically_and_rejects_when_busy() {
    let (_guard, dir) = handoff_test_guard("send-handoff");
    // 指向立即退出的假 agy，避免单测拉起真实 CLI。
    let fake_agy = dir.join("fake-agy.cmd");
    fs::write(&fake_agy, b"@echo off\r\nexit /b 0\r\n").unwrap();
    let prev_bin = std::env::var_os("TERMINAL_BUDDY_ANTIGRAVITY_BIN");
    std::env::set_var("TERMINAL_BUDDY_ANTIGRAVITY_BIN", &fake_agy);

    let owner = "handoff-owner";
    let created = create(owner, CreateAiSession {
        provider: "claude".into(), provider_id: Some("default:claude".into()), project_path: dir.to_string_lossy().into_owned(),
        model: None, reasoning_effort: None, resume_session_id: None,
        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None,
    }).unwrap();
    let id = created.id.clone();

    // 运行中：拒绝行首 @ 交接，引擎不变。
    {
        let cell = load(&id, owner).unwrap();
        cell.data.lock().unwrap().status = "running".into();
    }
    let busy_err = send(&id, owner, SendAiMessage {
        text: "执行".into(), request_id: Uuid::new_v4().to_string(), steer: false, images: Vec::new(),
        target_handoff: Some(TurnHandoffTarget { agent: "antigravity".into(), provider_id: None, model: None, use_default_selection: false }), agent_selections: Vec::new(),
    }).err().expect("运行中应拒绝交接");
    assert!(busy_err.contains("当前回合仍在运行"), "{busy_err}");
    assert_eq!(get(&id, owner).unwrap().provider, "claude");
    {
        let cell = load(&id, owner).unwrap();
        cell.data.lock().unwrap().status = "idle".into();
    }

    // 空闲：原子切换 + 正文投递。
    let sent = send(&id, owner, SendAiMessage {
        text: "按方案实施".into(), request_id: Uuid::new_v4().to_string(), steer: false, images: Vec::new(),
        target_handoff: Some(TurnHandoffTarget { agent: "antigravity".into(), provider_id: None, model: None, use_default_selection: false }), agent_selections: Vec::new(),
    }).unwrap();
    assert_eq!(sent.provider, "antigravity");
    assert!(sent.messages.iter().any(|m| m.role == "user" && m.text == "按方案实施"), "{:?}", sent.messages.iter().map(|m| (&m.role, &m.text)).collect::<Vec<_>>());

    if let Some(v) = prev_bin { std::env::set_var("TERMINAL_BUDDY_ANTIGRAVITY_BIN", v); } else { std::env::remove_var("TERMINAL_BUDDY_ANTIGRAVITY_BIN"); }
    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn acp_cache_entry_keeps_legacy_json_compat_without_expiry() {
    let legacy: AcpConfigCacheEntry = serde_json::from_value(json!({
        "options": [{
            "id": "model",
            "name": "Model",
            "category": "model",
            "currentValue": "gemini-helium",
            "options": [
                { "value": "gemini-helium", "name": "Gemini Helium" }
            ]
        }],
        "updatedAtMs": 1_000
    })).unwrap();
    assert_eq!(legacy.slash_probed_at_ms, 0);
    assert!(legacy.model_options.is_empty());
    assert_eq!(extract_antigravity_models_from_entry(&legacy).len(), 1);
    assert_eq!(extract_antigravity_models_from_entry(&legacy)[0].id, "gemini-helium");
}

#[test]
fn acp_cache_models_are_exact_per_account_and_preserve_model_options() {
    let key = format!("antigravity:test-{}", Uuid::new_v4());
    let missing_key = format!("antigravity:missing-{}", Uuid::new_v4());
    let default_opts = vec![
        AiConfigOption {
            id: "model".into(),
            name: "Model".into(),
            category: Some("model".into()),
            current_value: "m-default".into(),
            options: vec![
                AiConfigOptionChoice { value: "m-default".into(), name: "Default Model".into(), description: None },
                AiConfigOptionChoice { value: "m-alt".into(), name: "Alt Model".into(), description: None },
            ],
        },
        AiConfigOption {
            id: "thought_level".into(),
            name: "Effort".into(),
            category: Some("thought_level".into()),
            current_value: "medium".into(),
            options: vec![
                AiConfigOptionChoice { value: "low".into(), name: "Low".into(), description: None },
                AiConfigOptionChoice { value: "medium".into(), name: "Medium".into(), description: None },
            ],
        },
    ];
    let alt_opts = vec![
        default_opts[0].clone(),
        AiConfigOption {
            id: "thought_level".into(),
            name: "Effort".into(),
            category: Some("thought_level".into()),
            current_value: "high".into(),
            options: vec![
                AiConfigOptionChoice { value: "high".into(), name: "High".into(), description: None },
            ],
        },
    ];

    let now_ms = 1_700_000_000_000_i64;
    let mut entry = AcpConfigCacheEntry::default();
    assert!(apply_config_options_to_entry(&mut entry, &default_opts, now_ms));
    entry.model_options.insert(
        "m-alt".into(),
        AcpModelOptionsCacheEntry {
            options: alt_opts.clone(),
            updated_at_ms: now_ms,
        },
    );

    // 模型列表提取保留展示名，且仅从目标账号条目读取。
    let models = extract_antigravity_models_from_entry(&entry);
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "m-default");
    assert_eq!(models[0].label, "Default Model");
    assert_eq!(models[1].id, "m-alt");
    assert!(extract_antigravity_models_from_entry(&AcpConfigCacheEntry::default()).is_empty());

    // 按模型缓存不得覆盖账号默认选项。
    assert_eq!(acp::current_model_from_options(&entry.options).as_deref(), Some("m-default"));
    assert_eq!(entry.model_options.get("m-alt").unwrap().options[1].current_value, "high");

    // 序列化再反序列化可保留 modelOptions 与 slashProbedAtMs。
    entry.slash_probed_at_ms = now_ms;
    let roundtrip: AcpConfigCacheEntry = serde_json::from_value(serde_json::to_value(&entry).unwrap()).unwrap();
    assert_eq!(roundtrip.slash_probed_at_ms, now_ms);
    assert_eq!(roundtrip.model_options.get("m-alt").unwrap().options[1].current_value, "high");

    // 失败退避键区分默认探测与指定模型探测。
    assert_eq!(acp_failure_key(&key, None), key);
    assert_eq!(acp_failure_key(&key, Some("m-alt")), format!("{key}#m-alt"));
    assert_ne!(acp_failure_key(&key, Some("m-alt")), acp_failure_key(&missing_key, Some("m-alt")));
}

#[test]
fn same_provider_empty_handoff_preserves_provider_model_and_reasoning_effort() {
    let (_guard, dir) = handoff_test_guard("same-provider-noop");
    let owner = "handoff-same-owner";
    let created = create(owner, CreateAiSession {
        provider: "codex".into(),
        provider_id: Some("default:codex".into()),
        project_path: dir.to_string_lossy().into_owned(),
        model: None,
        reasoning_effort: None,
        resume_session_id: None,
        plan_mode: false,
        use_worktree: false,
        worktree_branch: None,
        permission_mode: None,
    }).unwrap();
    let id = created.id.clone();
    let cell = load(&id, owner).unwrap();
    let (worker_tx, worker_rx) = mpsc::channel();
    {
        let mut control = cell.control.lock().unwrap();
        *control = Some(WorkerHandle { id: 42, tx: Arc::new(worker_tx), signal: Arc::new(WorkerSignal::default()) });
        let mut data = cell.data.lock().unwrap();
        data.provider_id = Some("custom:codex-work".into());
        data.provider_name = Some("自定义工作供应商".into());
        data.model = Some("pinned-codex-model".into());
        data.reasoning_effort = Some("high".into());
        persist_data(&cell, &data).unwrap();
    }
    let rev_before = cell.data.lock().unwrap().revision;
    apply_turn_handoff(&id, owner, &TurnHandoffTarget {
        agent: "codex".into(),
        provider_id: None,
        model: None,
        use_default_selection: false,
    }).unwrap();
    let after = get(&id, owner).unwrap();
    assert_eq!(after.provider, "codex");
    assert_eq!(after.provider_id.as_deref(), Some("custom:codex-work"));
    assert_eq!(after.provider_name.as_deref(), Some("自定义工作供应商"));
    assert_eq!(after.model.as_deref(), Some("pinned-codex-model"));
    assert_eq!(after.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(after.revision, rev_before);
    assert!(after.messages.is_empty());
    assert!(worker_rx.try_recv().is_err(), "同引擎空配置 handoff 不得退休常驻进程");

    // 未固化 model（None）且仅设置了 reasoning_effort 时，同引擎空配置 handoff 也必须保持原样不回落到首个模型。
    {
        let mut data = cell.data.lock().unwrap();
        data.model = None;
        data.reasoning_effort = Some("high".into());
        persist_data(&cell, &data).unwrap();
    }
    let rev_none = cell.data.lock().unwrap().revision;
    apply_turn_handoff(&id, owner, &TurnHandoffTarget {
        agent: "codex".into(),
        provider_id: None,
        model: None,
        use_default_selection: false,
    }).unwrap();
    let after_none = get(&id, owner).unwrap();
    assert_eq!(after_none.model, None);
    assert_eq!(after_none.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(after_none.revision, rev_none);
    assert!(worker_rx.try_recv().is_err());

    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn cross_provider_handoff_restores_saved_selection_when_use_default_is_false() {
    let (_guard, dir) = handoff_test_guard("cross-provider-restore");
    let owner = "handoff-restore-owner";
    let created = create(owner, CreateAiSession {
        provider: "claude".into(),
        provider_id: Some("default:claude".into()),
        project_path: dir.to_string_lossy().into_owned(),
        model: None,
        reasoning_effort: None,
        resume_session_id: None,
        plan_mode: false,
        use_worktree: false,
        worktree_branch: None,
        permission_mode: None,
    }).unwrap();
    let id = created.id.clone();

    // 切到 Antigravity 并指定具体模型，随后切回 Claude 存档 Antigravity 线程配置。
    let agy = handoff_provider(&id, owner, "antigravity", "default:antigravity", "gemini-4-neon").unwrap();
    assert_eq!(agy.provider, "antigravity");
    assert_eq!(agy.model.as_deref(), Some("gemini-4-neon"));
    let back_claude = handoff_provider(&id, owner, "claude", "", "").unwrap();
    assert_eq!(back_claude.provider, "claude");

    // 再次跨引擎交接回 Antigravity（use_default_selection = false）：必须恢复存档模型，而非强制清空为默认。
    apply_turn_handoff(&id, owner, &TurnHandoffTarget {
        agent: "antigravity".into(),
        provider_id: None,
        model: None,
        use_default_selection: false,
    }).unwrap();
    let restored = get(&id, owner).unwrap();
    assert_eq!(restored.provider, "antigravity");
    assert_eq!(restored.provider_id.as_deref(), Some("default:antigravity"));
    assert_eq!(restored.model.as_deref(), Some("gemini-4-neon"));

    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn acp_runtime_config_updates_do_not_overwrite_locked_model() {
    let (_guard, dir) = handoff_test_guard("acp-locked-model");
    let owner = "acp-lock-owner";
    let account_id = format!("antigravity:lock-{}", Uuid::new_v4());
    let created = create(owner, CreateAiSession {
        provider: "antigravity".into(),
        provider_id: Some("default:antigravity".into()),
        project_path: dir.to_string_lossy().into_owned(),
        model: Some("gemini-4-neon".into()),
        reasoning_effort: None,
        resume_session_id: None,
        plan_mode: true,
        use_worktree: false,
        worktree_branch: None,
        permission_mode: None,
    }).unwrap();
    let id = created.id.clone();
    let cell = load(&id, owner).unwrap();
    let (ctrl_tx, controls) = mpsc::channel();
    let ctrl_tx = Arc::new(ctrl_tx);
    {
        let mut control = cell.control.lock().unwrap();
        *control = Some(WorkerHandle { id: 88, tx: ctrl_tx.clone(), signal: Arc::new(WorkerSignal::default()) });
        let mut data = cell.data.lock().unwrap();
        data.provider_id = Some(account_id.clone());
        persist_data(&cell, &data).unwrap();
    }
    let session = cell.data.lock().unwrap().clone();
    let (out_tx, output) = mpsc::channel();

    struct ScriptInput {
        bytes: Vec<u8>,
        output: mpsc::Sender<Result<Value>>,
        controls: Arc<mpsc::Sender<Control>>,
        cell: Arc<Cell>,
        stage: usize,
    }
    impl Write for ScriptInput {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.bytes.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            let line = self.bytes.split(|b| *b == b'\n').rfind(|l| !l.is_empty()).unwrap();
            let value: Value = serde_json::from_slice(line).unwrap();
            match value["method"].as_str() {
                Some("session/new") => {
                    self.output.send(Ok(json!({
                        "id": value["id"],
                        "result": {
                            "sessionId": "acp-lock-sid",
                            "configOptions": [
                                {
                                    "id": "model", "name": "Model", "category": "model",
                                    "currentValue": "gemini-4-neon",
                                    "options": [
                                        {"value": "gemini-4-neon", "name": "Neon"},
                                        {"value": "gemini-3-flash", "name": "Flash"},
                                        {"value": "gemini-4-pro", "name": "Pro"}
                                    ]
                                },
                                {
                                    "id": "mode", "name": "Mode", "category": "mode",
                                    "currentValue": "agent",
                                    "options": [
                                        {"value": "agent", "name": "Agent"},
                                        {"value": "plan", "name": "Plan"}
                                    ]
                                }
                            ]
                        }
                    }))).unwrap();
                }
                Some("session/set_config_option") => {
                    let req_id = value["id"].clone();
                    let cfg_id = value["params"]["configId"].as_str().unwrap();
                    let cfg_val = value["params"]["value"].as_str().unwrap();
                    if cfg_id == "mode" && cfg_val == "plan" {
                        // 1) 非 startup_config 的 Plan 模式配置回包夹带了不同 model currentValue：不得覆写已锁定 model。
                        self.output.send(Ok(json!({
                            "id": req_id,
                            "result": {
                                "configOptions": [
                                    {
                                        "id": "model", "name": "Model", "category": "model",
                                        "currentValue": "gemini-3-flash",
                                        "options": [
                                            {"value": "gemini-4-neon", "name": "Neon"},
                                            {"value": "gemini-3-flash", "name": "Flash"},
                                            {"value": "gemini-4-pro", "name": "Pro"}
                                        ]
                                    },
                                    {
                                        "id": "mode", "name": "Mode", "category": "mode",
                                        "currentValue": "plan",
                                        "options": [
                                            {"value": "agent", "name": "Agent"},
                                            {"value": "plan", "name": "Plan"}
                                        ]
                                    }
                                ]
                            }
                        }))).unwrap();
                        // 2) 运行期自发推送 config_option_update 企图改写 model：不得覆写已锁定 model。
                        self.output.send(Ok(json!({
                            "method": "session/update",
                            "params": {
                                "sessionId": "acp-lock-sid",
                                "update": {
                                    "sessionUpdate": "config_option_update",
                                    "configOptions": [
                                        {
                                            "id": "model", "name": "Model", "category": "model",
                                            "currentValue": "gemini-3-flash",
                                            "options": [
                                                {"value": "gemini-4-neon", "name": "Neon"},
                                                {"value": "gemini-3-flash", "name": "Flash"},
                                                {"value": "gemini-4-pro", "name": "Pro"}
                                            ]
                                        },
                                        {
                                            "id": "mode", "name": "Mode", "category": "mode",
                                            "currentValue": "plan",
                                            "options": [
                                                {"value": "agent", "name": "Agent"},
                                                {"value": "plan", "name": "Plan"}
                                            ]
                                        }
                                    ]
                                }
                            }
                        }))).unwrap();
                        self.output.send(Ok(json!({"id": "check-locked", "method": "test/check"}))).unwrap();
                    } else if cfg_id == "model" && cfg_val == "gemini-4-pro" {
                        // 3) 响应用户显式发起的 model 切换请求：应允许更新 data.model。
                        self.output.send(Ok(json!({
                            "id": req_id,
                            "result": {
                                "configOptions": [
                                    {
                                        "id": "model", "name": "Model", "category": "model",
                                        "currentValue": "gemini-4-pro",
                                        "options": [
                                            {"value": "gemini-4-neon", "name": "Neon"},
                                            {"value": "gemini-3-flash", "name": "Flash"},
                                            {"value": "gemini-4-pro", "name": "Pro"}
                                        ]
                                    },
                                    {
                                        "id": "mode", "name": "Mode", "category": "mode",
                                        "currentValue": "plan",
                                        "options": [
                                            {"value": "agent", "name": "Agent"},
                                            {"value": "plan", "name": "Plan"}
                                        ]
                                    }
                                ]
                            }
                        }))).unwrap();
                        self.output.send(Ok(json!({"id": "check-explicit", "method": "test/check"}))).unwrap();
                    }
                }
                _ if value["id"] == "check-locked" => {
                    assert_eq!(self.stage, 0);
                    self.stage = 1;
                    let data = self.cell.data.lock().unwrap();
                    assert_eq!(data.model.as_deref(), Some("gemini-4-neon"), "非启动回包与 config_option_update 不得篡改已锁定模型");
                    assert!(data.plan_mode, "plan_mode 应同步更新");
                    assert_eq!(acp::current_model_from_options(&data.config_options).as_deref(), Some("gemini-4-neon"));
                    drop(data);
                    self.controls.send(Control::SetConfigOption {
                        config_id: "model".into(),
                        value: "gemini-4-pro".into(),
                    }).unwrap();
                }
                _ if value["id"] == "check-explicit" => {
                    assert_eq!(self.stage, 1);
                    self.stage = 2;
                    let data = self.cell.data.lock().unwrap();
                    assert_eq!(data.model.as_deref(), Some("gemini-4-pro"), "用户显式 model SetConfigOption 回包应更新模型");
                    drop(data);
                    self.controls.send(Control::Retire).unwrap();
                }
                _ => {}
            }
            Ok(())
        }
    }

    out_tx.send(Ok(json!({"id": 1, "result": {"protocolVersion": 1}}))).unwrap();
    let mut input = ScriptInput { bytes: Vec::new(), output: out_tx, controls: ctrl_tx, cell: cell.clone(), stage: 0 };
    let mut permissions = super::super::ai_permission_service::NativePermissions::default();
    permissions.antigravity_bypass = true;
    let exit = run_acp(
        &cell, &session, None, &permissions, &[], false,
        &mut input, controls, output, Arc::new(Mutex::new(String::new())), 88, &WorkerSignal::default(),
    ).unwrap();
    assert!(matches!(exit, WorkerExit::Retired));
    assert_eq!(input.stage, 2);
    if let Ok(mut guard) = acp_config_cache_state().lock() {
        guard.entries.remove(&account_id);
    }
    cleanup_test_session(&id, owner, &dir);
}

#[test]
fn delegated_acp_child_does_not_pollute_shared_account_cache_or_parent_probe() {
    let (_guard, dir) = handoff_test_guard("acp-child-cache-iso");
    let owner = "acp-cache-iso-owner";
    let account_id = format!("antigravity:iso-{}", Uuid::new_v4());
    let parent_opts = vec![AiConfigOption {
        id: "model".into(),
        name: "Model".into(),
        category: Some("model".into()),
        current_value: "parent-default-model".into(),
        options: vec![
            AiConfigOptionChoice { value: "parent-default-model".into(), name: "Parent Default".into(), description: None },
            AiConfigOptionChoice { value: "child-custom-model".into(), name: "Child Custom".into(), description: None },
        ],
    }];
    let child_opts = vec![AiConfigOption {
        id: "model".into(),
        name: "Model".into(),
        category: Some("model".into()),
        current_value: "child-custom-model".into(),
        options: vec![
            AiConfigOptionChoice { value: "parent-default-model".into(), name: "Parent Default".into(), description: None },
            AiConfigOptionChoice { value: "child-custom-model".into(), name: "Child Custom".into(), description: None },
        ],
    }];

    // 先写入账号级共享缓存，模拟同账号已有默认模型。
    cache_acp_config_options(Some(&account_id), &parent_opts);

    // 创建同账号委派子会话并收到 child-custom-model 的 ACP 配置更新：不得覆盖账号级共享缓存。
    let child_created = create(owner, CreateAiSession {
        provider: "antigravity".into(),
        provider_id: Some("default:antigravity".into()),
        project_path: dir.to_string_lossy().into_owned(),
        model: Some("child-custom-model".into()),
        reasoning_effort: None,
        resume_session_id: None,
        plan_mode: false,
        use_worktree: false,
        worktree_branch: None,
        permission_mode: None,
    }).unwrap();
    let child_cell = load(&child_created.id, owner).unwrap();
    {
        let mut data = child_cell.data.lock().unwrap();
        data.provider_id = Some(account_id.clone());
        data.delegated_from = Some(AiDelegationOrigin {
            parent_session_id: "parent-placeholder".into(),
            parent_session_title: None,
            task_id: "task-child-iso".into(),
            role: "research".into(),
            wake_mode: "async".into(),
            result_acked: false,
            client_request_id: None,
            orchestration_id: None,
            logical_task_id: None,
            attempt_id: None,
            attempt_no: None,
        });
        persist_data(&child_cell, &data).unwrap();
    }
    apply_acp_session_ready(&child_cell, "child-acp-sid", &child_opts);
    apply_acp_runtime_config_options(&child_cell, &child_opts, false);

    let cached_after_child = cached_acp_config_options(Some(&account_id));
    assert_eq!(
        acp::current_model_from_options(&cached_after_child).as_deref(),
        Some("parent-default-model"),
        "委派子会话不得覆写已有账号级共享 ACP 缓存"
    );

    // 同账号未固化模型的父会话调用 probe_config_options：读取缓存时不得被子会话模型污染。
    let parent_created = create(owner, CreateAiSession {
        provider: "antigravity".into(),
        provider_id: Some("default:antigravity".into()),
        project_path: dir.to_string_lossy().into_owned(),
        model: None,
        reasoning_effort: None,
        resume_session_id: None,
        plan_mode: false,
        use_worktree: false,
        worktree_branch: None,
        permission_mode: None,
    }).unwrap();
    {
        let parent_cell = load(&parent_created.id, owner).unwrap();
        let mut data = parent_cell.data.lock().unwrap();
        data.provider_id = Some(account_id.clone());
        data.config_options.clear();
        data.model = None;
        persist_data(&parent_cell, &data).unwrap();
    }
    let probed = probe_config_options(&parent_created.id, owner, false).unwrap();
    assert_eq!(probed.model.as_deref(), Some("parent-default-model"));

    // 清理测试账号缓存条目，避免残留影响其他测试。
    if let Ok(mut guard) = acp_config_cache_state().lock() {
        guard.entries.remove(&account_id);
    }
    cleanup_test_session(&child_created.id, owner, &dir);
    cleanup_test_session(&parent_created.id, owner, &dir);
}
