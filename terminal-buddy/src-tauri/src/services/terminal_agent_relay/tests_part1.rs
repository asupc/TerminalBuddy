use super::*;
use crate::models::session_history::SessionReplayTool;
use serde_json::json;
use std::fs;

fn message(seq: i64, role: &str, text: &str) -> SessionReplayMessage {
    SessionReplayMessage {
        seq,
        role: role.to_string(),
        timestamp: None,
        text: text.to_string(),
        tools: Vec::new(),
        tool_name: None,
        skill_name: None,
    }
}

fn baseline(messages: Vec<SessionReplayMessage>) -> MirrorBaseline {
    let total = messages.len() as i64;
    MirrorBaseline { messages, total, truncated: false }
}

// ── 半行 JSONL：只读到最后换行 ──

#[test]
fn half_written_line_never_enters_the_parser() {
    let dir = std::env::temp_dir().join(format!("tb-relay-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("half.jsonl");
    // 先写一行完整 + 半行，然后补全：补全后才应出现第二条。
    fs::write(&path, "{\"type\":\"a\"}\n{\"type\":").unwrap();
    let first = read_transcript_stable(&path);
    let TranscriptRead::Ok { content, .. } = first else {
        panic!("稳定文件应读取成功");
    };
    assert_eq!(content, "{\"type\":\"a\"}\n", "半行不得进入解析器");
    fs::write(&path, "{\"type\":\"a\"}\n{\"type\":\"b\"}\n").unwrap();
    let TranscriptRead::Ok { content, .. } = read_transcript_stable(&path) else {
        panic!("应读取成功");
    };
    assert_eq!(content, "{\"type\":\"a\"}\n{\"type\":\"b\"}\n");
    // 重复读取同一损坏文件不会导致 revision 振荡：内容稳定即结果稳定。
    let TranscriptRead::Ok { content: again, .. } = read_transcript_stable(&path) else {
        panic!("应读取成功");
    };
    assert_eq!(content, again);
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn unreadable_and_oversize_transcripts_degrade_instead_of_allocating() {
    let dir = std::env::temp_dir().join(format!("tb-relay-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let missing = dir.join("missing.jsonl");
    assert!(matches!(read_transcript_stable(&missing), TranscriptRead::Unreadable));
    // 非法 UTF-8：严格读取失败，不做 lossy 转换。
    let invalid = dir.join("invalid.jsonl");
    fs::write(&invalid, b"\xff\xfe\n").unwrap();
    assert!(matches!(read_transcript_stable(&invalid), TranscriptRead::Unreadable));
    fs::remove_dir_all(&dir).ok();
}

// ── Claude 追加：seq 空洞保留，纯尾部新增为 append ──

#[test]
fn claude_append_with_seq_holes_is_append_and_cursor_is_last_seq() {
    // assistant 空文本行消耗 seq 但不产出消息 → seq 0,2 有消息，1 是空洞。
    let old_content = concat!(
        "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"第一问\"}]}}\n",
        "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"   \"}]}}\n",
        "{\"type\":\"user\",\"message\":{\"content\":\"继续\"}}\n",
    );
    let old_messages = super::super::claude_history_service::parse_replay_messages(old_content);
    assert_eq!(old_messages.len(), 2);
    assert_eq!(old_messages[1].seq, 2, "空洞之后的 seq 应保留编号");
    let old = baseline(old_messages.clone());
    let new_content = format!(
        "{old_content}{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"收到\"}}]}}}}\n"
    );
    let new_messages = super::super::claude_history_service::parse_replay_messages(&new_content);
    assert_eq!(new_messages.len(), 3);
    // 纯尾部新增：append；cursor 是最后 seq（3），不是 total（3 恰好相等，改用含空洞断言）。
    assert_eq!(diff_content(&old, &new_messages, new_messages.len() as i64, false), ContentDiff::Append);
    let core = TailCore::incremental(&MirrorBaseline { messages: new_messages.clone(), total: 3, truncated: false }, 1, -1, 200);
    assert_eq!(core.cursor, 3);
    assert_eq!(core.messages.len(), 3);
    assert!(!core.has_more);
}

// ── Codex 去重重排：event 后出现 canonical response_item，total 不变也 rotated ──

#[test]
fn codex_dedup_reorder_rotates_even_when_total_is_unchanged() {
    // 场景：旧文件只有 event_msg(user x) + assistant 回复；
    // 追加对应 canonical response_item(user x) 后，event 被去重、canonical
    // 按行号排到末尾 → 可见顺序重排，total 不变也必须 rotated。
    let event_line = json!({"type":"event_msg","payload":{"type":"user_message","message":"修复登录"}});
    let reply_line = json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":"已修复"}});
    let canonical_line = json!({"type":"response_item","payload":{"type":"message","role":"user","content":"修复登录"}});
    let with_event = format!("{event_line}\n{reply_line}\n");
    let with_canonical = format!("{event_line}\n{reply_line}\n{canonical_line}\n");
    let old_messages = super::super::codex_transcript::parse(&with_event).messages;
    let new_messages = super::super::codex_transcript::parse(&with_canonical).messages;
    assert_eq!(old_messages.len(), new_messages.len(), "去重后条数不变");
    assert_eq!(old_messages[0].role, "user");
    assert_eq!(new_messages[0].role, "assistant", "canonical 被排到末尾：可见顺序已重排");
    let old = baseline(old_messages);
    assert_eq!(
        diff_content(&old, &new_messages, new_messages.len() as i64, false),
        ContentDiff::Rotated
    );
}

// ── 完整消息 diff：timestamp / tools / toolName 任一变化均 rotated ──

#[test]
fn full_message_comparison_covers_timestamp_tools_and_tool_name() {
    let old = baseline(vec![SessionReplayMessage {
        seq: 0,
        role: "assistant".to_string(),
        timestamp: Some(1000),
        text: "内容".to_string(),
        tools: vec![SessionReplayTool { name: "Bash".to_string(), summary: "ls".to_string() }],
        tool_name: None,
        skill_name: None,
    }]);
    let changed_timestamp = vec![SessionReplayMessage {
        seq: 0,
        role: "assistant".to_string(),
        timestamp: Some(2000),
        text: "内容".to_string(),
        tools: vec![SessionReplayTool { name: "Bash".to_string(), summary: "ls".to_string() }],
        tool_name: None,
        skill_name: None,
    }];
    assert_eq!(diff_content(&old, &changed_timestamp, 1, false), ContentDiff::Rotated);
    let changed_tools = vec![SessionReplayMessage {
        seq: 0,
        role: "assistant".to_string(),
        timestamp: Some(1000),
        text: "内容".to_string(),
        tools: vec![SessionReplayTool { name: "Bash".to_string(), summary: "pwd".to_string() }],
        tool_name: None,
        skill_name: None,
    }];
    assert_eq!(diff_content(&old, &changed_tools, 1, false), ContentDiff::Rotated);
    let changed_tool_name = vec![SessionReplayMessage {
        seq: 0,
        role: "tool".to_string(),
        timestamp: Some(1000),
        text: "内容".to_string(),
        tools: Vec::new(),
        tool_name: Some("Read".to_string()),
        skill_name: None,
    }];
    assert_eq!(diff_content(&old, &changed_tool_name, 1, false), ContentDiff::Rotated);
    // total 变小 → rotated。
    assert_eq!(diff_content(&old, &[], 0, false), ContentDiff::Rotated);
}

// ── 分页与截断 ──

#[test]
fn incremental_pages_take_earliest_limit_and_can_catch_up() {
    let messages: Vec<SessionReplayMessage> = (0..10).map(|seq| message(seq, "user", &format!("m{seq}"))).collect();
    let view = MirrorBaseline { messages: messages.clone(), total: 10, truncated: false };
    let page1 = TailCore::incremental(&view, 1, -1, 3);
    assert_eq!(page1.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![0, 1, 2]);
    assert!(page1.has_more);
    assert_eq!(page1.next_cursor, 2);
    let page2 = TailCore::incremental(&view, 1, 2, 3);
    assert_eq!(page2.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![3, 4, 5]);
    let last = TailCore::incremental(&view, 1, 9, 3);
    assert!(last.messages.is_empty());
    assert!(!last.has_more);
    assert_eq!(last.cursor, 9, "空增量页保留请求游标");
    // N 超过当前最大 seq：revision 相同时是未追平的空增量页，不 reset。
    assert!(!incremental_requires_reset(&view, 1, 99, Some(1)));
    // revision 不同 → reset。
    assert!(incremental_requires_reset(&view, 2, 0, Some(1)));
}

#[test]
fn truncated_window_beyond_request_cursor_requires_reset() {
    let mut messages: Vec<SessionReplayMessage> = (0..600).map(|seq| message(seq, "user", "m")).collect();
    messages.drain(..100); // 只保留 100..599（模拟截断窗口）
    let view = MirrorBaseline { messages, total: 600, truncated: true };
    assert!(incremental_requires_reset(&view, 1, 50, Some(1)), "游标在窗口之前必须 reset");
    assert!(!incremental_requires_reset(&view, 1, 150, Some(1)));
    // 截断基线的变化永远是整页 mirror，不伪造 append。
    let same = view.messages.clone();
    assert_eq!(diff_content(&view, &same, 600, true), ContentDiff::Unchanged);
    let mut slid = view.messages.clone();
    slid.push(message(600, "user", "m"));
    assert_eq!(diff_content(&view, &slid, 601, true), ContentDiff::Mirror);
}

#[test]
fn parse_retention_keeps_tail_window_and_reports_full_total() {
    // >5000 条触发保留窗口：total 是完整解析数，只保留尾部 500 条。
    let content = (0..5200)
        .map(|index| json!({"type":"event_msg","payload":{"type":"user_message","message": format!("m{index}")}}).to_string())
        .collect::<Vec<_>>()
        .join("\n");
    let (messages, total, truncated) = parse_and_retain("codex", &content);
    assert_eq!(total, 5200);
    assert_eq!(messages.len(), RETAIN_TAIL);
    assert!(truncated);
    assert_eq!(messages.last().unwrap().text, "m5199");
}

// ── 回复闸门（第 2–7 条逐条覆盖；拒绝时 writer 一次都不调用） ──

#[test]
fn transcript_completion_requires_a_finished_main_turn() {
    let answer = json!({"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"完成"}]}}).to_string();
    // 最终正文和 thinking 的 end_turn 都不等同于 Stop hooks 已结束。
    assert_eq!(claude_turn_end(&answer), None);
    let done = json!({"type":"system","subtype":"turn_duration","timestamp":"2026-11-06T07:44:36.778Z"}).to_string();
    let completed = format!("{answer}\n{done}\n");
    let at = chrono::DateTime::parse_from_rfc3339("2026-11-06T07:44:36.778Z").unwrap().timestamp_millis();
    assert_eq!(claude_turn_end(&completed), Some(ClaudeTurnEnd::Completed(at)));
    // 元数据与子会话的后续写入不改变主会话完成状态。
    let sidechain = json!({"type":"user","isSidechain":true,"message":{"content":"子任务"}});
    assert_eq!(claude_turn_end(&format!("{completed}{{broken\n{sidechain}")), Some(ClaudeTurnEnd::Completed(at)));
    for row in [
        json!({"type":"user","message":{"content":"继续"}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","content":"结果"}]}}),
        json!({"type":"api-request"}),
    ] {
        assert_eq!(claude_turn_end(&format!("{completed}{row}")), None);
    }
}

#[test]
fn settled_claude_turn_rejects_late_heartbeats_and_old_prompt_events() {
    let key = PhaseKey { terminal_id: "terminal".into(), provider: "claude".into(), session_id: "session".into() };
    for (event, phase) in [("Stop", "completed"), ("StopFailure", "failed"), ("TranscriptTurnInterrupted", "idle")] {
        let mut table = PhaseTable::default();
        assert!(table.note_claude_hook(key.clone(), "UserPromptSubmit", Some("first"), "running", 100));
        assert!(table.note_claude_hook(key.clone(), event, Some("first"), phase, 200));
        for prompt in [Some("first"), None] {
            assert!(!table.note_claude_hook(key.clone(), "PreToolUse", prompt, "running", 250));
            assert!(!table.note_claude_hook(key.clone(), "Notification", prompt, "attention", 260));
        }
        assert!(!table.note_claude_hook(key.clone(), "UserPromptSubmit", Some("first"), "running", 270));
        assert_eq!(table.current("terminal", "claude", "session"), Some((phase.into(), 200)));
        // 真正的新输入仍正常执行；旧回合的工具和完成事件不能污染新回合。
        assert!(table.note_claude_hook(key.clone(), "UserPromptSubmit", Some("second"), "running", 300));
        assert!(!table.note_claude_hook(key.clone(), "PreToolUse", Some("first"), "running", 350));
        assert!(!table.note_claude_hook(key.clone(), "Stop", Some("first"), "completed", 360));
        assert!(table.note_claude_hook(key.clone(), "PreToolUse", Some("second"), "running", 400));
        assert_eq!(table.entries[&key].prompt_started_at, Some(300));
    }
    // 兼容不提供 prompt_id 的旧版 Claude：下一次真实输入仍能启动回合。
    let mut table = PhaseTable::default();
    assert!(table.note_claude_hook(key.clone(), "UserPromptSubmit", None, "running", 100));
    assert!(table.note_claude_hook(key.clone(), "Stop", None, "completed", 200));
    assert!(!table.note_claude_hook(key.clone(), "PreToolUse", None, "running", 250));
    assert!(table.note_claude_hook(key, "UserPromptSubmit", None, "running", 300));
}

#[test]
fn transcript_end_uses_prompt_start_and_broadcasts_after_late_heartbeat() {
    let key = PhaseKey { terminal_id: "terminal".into(), provider: "claude".into(), session_id: "session".into() };
    let mut table = PhaseTable::default();
    table.note_claude_hook(key.clone(), "UserPromptSubmit", Some("first"), "running", 100);
    table.note_claude_hook(key.clone(), "PreToolUse", Some("first"), "running", 300);
    // 转录 200 已结束、心跳 300 才到达：仍须结算，并让前端接受纠正事件。
    assert!(table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(200)));
    assert_eq!(table.current("terminal", "claude", "session"), Some(("completed".into(), 301)));
    table.note_claude_hook(key.clone(), "UserPromptSubmit", Some("second"), "running", 400);
    assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(200)), "旧结束记录不能关闭新输入");
    table.note_claude_hook(key.clone(), "PreToolUse", Some("second"), "running", 500);
    table.entries.get_mut(&key).unwrap().background_pending = true;
    assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(450)), "保留真实后台任务");
    assert!(table.settle_from_transcript(&key, ClaudeTurnEnd::Interrupted(450)));
    assert_eq!(table.current("terminal", "claude", "session"), Some(("idle".into(), 501)));
}

#[test]
fn transcript_interrupt_is_idle_until_the_next_main_turn() {
    let timestamp = "2026-11-09T05:59:26.509Z";
    let at = chrono::DateTime::parse_from_rfc3339(timestamp).unwrap().timestamp_millis();
    for text in ["[Request interrupted by user]", "[Request interrupted by user for tool use]"] {
        for content in [json!(text), json!([{"type":"text","text":text}])] {
            let interrupted = json!({"type":"user","timestamp":timestamp,"message":{"content":content}}).to_string();
            let expected = Some(ClaudeTurnEnd::Interrupted(at));
            assert_eq!(claude_turn_end(&interrupted), expected);
            // Claude 可能继续写耗时和离开摘要，它们都不代表任务成功或开始了新回合。
            let metadata = json!({"type":"system","subtype":"away_summary"});
            let duration = json!({"type":"system","subtype":"turn_duration","timestamp":timestamp});
            assert_eq!(claude_turn_end(&format!("{interrupted}\n{duration}\n{metadata}")), expected);
            for next in [
                json!({"type":"user","message":{"content":"继续"}}),
                json!({"type":"assistant","message":{"content":"继续执行"}}),
                json!({"type":"api-request"}),
            ] {
                assert_eq!(claude_turn_end(&format!("{interrupted}\n{next}")), None);
            }
        }
        for row in [
            json!({"type":"user","isSidechain":true,"timestamp":timestamp,"message":{"content":text}}),
            json!({"type":"user","is_sidechain":true,"timestamp":timestamp,"message":{"content":text}}),
            json!({"type":"assistant","timestamp":timestamp,"message":{"content":text}}),
            json!({"type":"user","timestamp":timestamp,"message":{"content":[{"type":"tool_result","content":text}]}}),
            json!({"type":"user","timestamp":timestamp,"message":{"content":format!("请解释 {text}")}}),
        ] {
            assert_eq!(claude_turn_end(&row.to_string()), None, "不能把引用或子任务当成主回合中断");
        }
    }
}

#[test]
fn transcript_interrupt_settles_only_the_older_active_turn() {
    let key = PhaseKey { terminal_id: "terminal".into(), provider: "claude".into(), session_id: "session".into() };
    let mut table = PhaseTable::default();
    for phase in ["running", "attention"] {
        table.note(key.clone(), phase, 100);
        table.entries.get_mut(&key).unwrap().background_pending = true;
        assert!(table.settle_from_transcript(&key, ClaudeTurnEnd::Interrupted(200)));
        assert_eq!(table.current("terminal", "claude", "session"), Some(("idle".into(), 200)));
        assert!(!table.entries[&key].background_pending);
        assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Interrupted(200)), "中断只结算一次");
    }
    table.note(key.clone(), "running", 300);
    assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Interrupted(200)), "旧中断不能结束新输入");
    for phase in ["failed", "ended", "completed"] {
        table.note(key.clone(), phase, 100);
        assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Interrupted(200)));
    }
}

#[test]
fn transcript_completion_preserves_newer_work_and_background_tasks() {
    let key = PhaseKey { terminal_id: "terminal".into(), provider: "claude".into(), session_id: "session".into() };
    let mut table = PhaseTable::default();
    table.note(key.clone(), "running", 100);
    assert!(table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(200)));
    assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(200)), "同一回合只补发一次完成事件");
    table.note(key.clone(), "running", 300);
    assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(200)), "旧回合不能结束新输入");
    table.entries.get_mut(&key).unwrap().background_pending = true;
    assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(400)), "真实后台任务保持执行中");
    table.note(key.clone(), "completed", 500);
    table.note(key.clone(), "running", 600);
    assert!(table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(700)), "后续正常回合可再次完成");
    for phase in ["attention", "failed", "ended"] {
        table.note(key.clone(), phase, 800);
        assert!(!table.settle_from_transcript(&key, ClaudeTurnEnd::Completed(900)));
    }
}

/// 没有明确结束标记时沿用尾条推断：用户消息 → running，其余 → idle。
#[test]
fn inferred_phase_follows_last_mirror_message() {
    let entry = |messages: Vec<SessionReplayMessage>| MirrorEntry {
        provider: "claude".to_string(),
        session_id: "s".to_string(),
        path: None,
        revision: 1,
        available: true,
        reason: None,
        messages: Arc::new(messages),
        total: 0,
        truncated: false,
        file_stamp: None,
        turn_end: None,
        last_access: Instant::now(),
    };
    let (phase, at) = inferred_phase(None);
    assert_eq!((phase.as_str(), at), ("idle", None));
    let (phase, at) = inferred_phase(Some(&entry(vec![])));
    assert_eq!((phase.as_str(), at), ("idle", None));
    let mut last_user = message(1, "assistant", "答");
    last_user.timestamp = Some(111);
    let mut tail = message(2, "user", "问");
    // 「运行中」只有在时间戳足够新时才成立：用当前时间模拟正在推进的回合。
    tail.timestamp = Some(now_ms());
    let (phase, at) = inferred_phase(Some(&entry(vec![last_user.clone(), tail.clone()])));
    assert_eq!((phase.as_str(), at), ("running", tail.timestamp));
    let (phase, at) = inferred_phase(Some(&entry(vec![tail.clone(), last_user])));
    assert_eq!((phase.as_str(), at), ("idle", Some(111)));
    // 尾条是用户消息但早已超过可信时长：Agent 已崩溃 / 被杀，不能继续显示「思考中」。
    let mut stale = message(3, "user", "旧问题");
    stale.timestamp = Some(now_ms() - INFERRED_RUNNING_MAX_AGE_MS - 1000);
    let stale_at = stale.timestamp;
    let (phase, at) = inferred_phase(Some(&entry(vec![stale])));
    assert_eq!((phase.as_str(), at), ("failed", stale_at));
    // 镜像不可用（transcript 读不到）时仍给出可回复的 idle，不阻断。
    let mut unavailable = entry(vec![tail]);
    unavailable.available = false;
    let (phase, _) = inferred_phase(Some(&unavailable));
    assert_eq!(phase, "idle");
}

fn gate_context<'a>(
    binding: Option<&'a (String, String)>,
    pending: &'a [String],
    phase: &'a str,
    text: &'a str,
) -> ReplyGateContext<'a> {
    ReplyGateContext {
        binding,
        mirror_identity: binding,
        pending,
        phase,
        phase_at: Some(now_ms()),
        text,
        request_id: "req-1234_abcd",
        terminal_id: "terminal-gate-test",
        actor_web: false,
    }
}

#[test]
fn reply_gates_reject_each_failure_without_writing() {
    let binding = ("claude".to_string(), "3f2c".to_string());
    let no_pending: Vec<String> = Vec::new();
    let ledger = ReplyLedger::default();

    // 第 2 条：无绑定。
    let outcome = evaluate_reply_gates(gate_context(None, &no_pending, "running", "正常回复"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Rejected(ref error) if matches!(error, RelayError::Conflict { .. })));
    // 第 2 条：换绑未刷新。
    let stale = ("claude".to_string(), "aaaa".to_string());
    let identity = ("claude".to_string(), "3f2c".to_string());
    let outcome = evaluate_reply_gates(
        ReplyGateContext { binding: Some(&binding), mirror_identity: Some(&stale), ..gate_context(Some(&binding), &no_pending, "running", "正常回复") },
        &ledger,
        None,
    );
    assert!(matches!(outcome, GateOutcome::Rejected(ref error) if error.message().contains("会话已切换")));
    let _ = identity;
    // 第 3 条：有待决策 → 带 decisionId。
    let pending = vec!["decision-1".to_string()];
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &pending, "running", "正常回复"), &ledger, None);
    match outcome {
        GateOutcome::Rejected(error) => {
            assert_eq!(error.decision_id().as_deref(), Some("decision-1"));
        }
        _ => panic!("有待决策必须拒绝"),
    }
    // 第 3 条：无卡片 attention。
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "attention", "正常回复"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Rejected(ref error) if error.message().contains("打开终端")));
    // 第 5 条：控制字符。
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "running", "好的\x03"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Rejected(RelayError::BadRequest(_))));
    // 第 7 条：unknown 放行（绑定存在即进程存活，无 Hook 不再禁回）。
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "unknown", "正常回复"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Write));
    // 第 7 条：推断路径 idle 无时间戳（phaseAt 缺失）同样放行。
    let outcome = evaluate_reply_gates(
        ReplyGateContext { phase_at: None, ..gate_context(Some(&binding), &no_pending, "idle", "正常回复") },
        &ledger,
        None,
    );
    assert!(matches!(outcome, GateOutcome::Write));
    // 第 7 条：ended。
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "ended", "正常回复"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Rejected(_)));
    // 第 7 条：idle 超过 24 小时。
    let outcome = evaluate_reply_gates(
        ReplyGateContext { phase_at: Some(now_ms() - IDLE_PHASE_MAX_AGE_MS - 1), ..gate_context(Some(&binding), &no_pending, "idle", "正常回复") },
        &ledger,
        None,
    );
    assert!(matches!(outcome, GateOutcome::Rejected(_)));
    // 全部通过 → Write。
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "running", "正常回复"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Write));
}

#[test]
fn reply_rate_limit_uses_ceiled_retry_after_on_monotonic_clock() {
    let binding = ("claude".to_string(), "s".to_string());
    let no_pending: Vec<String> = Vec::new();
    let ledger = ReplyLedger::default();
    let outcome = evaluate_reply_gates(
        gate_context(Some(&binding), &no_pending, "running", "正常回复"),
        &ledger,
        Some(Instant::now()),
    );
    match outcome {
        GateOutcome::Rejected(RelayError::TooManyRequests { retry_after_secs, .. }) => {
            assert!(retry_after_secs >= 1 && retry_after_secs <= 3);
        }
        _ => panic!("3 秒内重复回复必须 429"),
    }
    // 冷却结束放行。
    let outcome = evaluate_reply_gates(
        gate_context(Some(&binding), &no_pending, "running", "正常回复"),
        &ledger,
        Some(Instant::now() - REPLY_COOLDOWN - Duration::from_millis(10)),
    );
    assert!(matches!(outcome, GateOutcome::Write));
}

#[test]
fn reply_idempotency_same_key_same_text_vs_different_text() {
    let binding = ("claude".to_string(), "s".to_string());
    let no_pending: Vec<String> = Vec::new();
    let mut ledger = ReplyLedger::default();
    let context = gate_context(Some(&binding), &no_pending, "running", "先跳过测试");
    let key = RequestKey {
        actor_web: false,
        terminal_id: context.terminal_id.to_string(),
        request_id: context.request_id.to_string(),
    };
    // 首次：Fresh → Write；记录成功后同键同文本 → Duplicated。
    assert!(matches!(evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "running", "先跳过测试"), &ledger, None), GateOutcome::Write));
    ledger.record(key.clone(), "先跳过测试", LedgerStatus::Completed);
    assert!(matches!(evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "running", "先跳过测试"), &ledger, None), GateOutcome::Duplicated));
    // 同键不同文本 → 409。
    let outcome = evaluate_reply_gates(gate_context(Some(&binding), &no_pending, "running", "别的文本"), &ledger, None);
    assert!(matches!(outcome, GateOutcome::Rejected(ref error) if matches!(error, RelayError::Conflict { .. })));
    // 写入结果未知：重放同一键返回同一未知结果，绝不能返回 duplicated 成功。
    ledger.record(key.clone(), "结果未知文本", LedgerStatus::Unknown);
    let outcome = evaluate_reply_gates(
        ReplyGateContext { text: "结果未知文本", ..gate_context(Some(&binding), &no_pending, "running", "结果未知文本") },
        &ledger,
        None,
    );
    assert!(matches!(outcome, GateOutcome::Rejected(ref error) if error.message().contains("结果未知")));
}

// ── 控制字符 ──

#[test]
fn reply_text_rules_reject_controls_and_commands_but_allow_unicode() {
    for bad in ["\x03", "\t", "\x7f", "a\rb", "/斜杠", "!bang", "@提及", "#标签", "  "] {
        assert!(validate_reply_text(bad).is_err(), "应拒绝：{bad:?}");
    }
    assert!(validate_reply_text("先跳过这个测试，直接修登录超时").is_ok());
    assert!(validate_reply_text("emoji 🎉 与中文").is_ok());
    assert!(validate_reply_text("第一行\n第二行").is_ok());
    assert!(validate_reply_text(&"长".repeat(2000)).is_ok());
    assert!(validate_reply_text(&"长".repeat(2001)).is_err());
    assert!(valid_request_id("0f1c9d2e-3b4a"));
    assert!(!valid_request_id("short"));
    assert!(!valid_request_id(""));
    assert!(!valid_request_id(&"x".repeat(65)));
    assert!(!valid_request_id("带空格 的键"));
}

#[test]
fn reply_payload_frames_single_and_multiline_text_without_a_submit_key() {
    assert_eq!(reply_payload("正常回复", "claude", true), "\x1b[200~正常回复\x1b[201~");
    assert_eq!(reply_payload("继续🙂", "codex", false), "\x1b[200~继续🙂\x1b[201~");
    // CR 位于粘贴帧内，只换行；帧外没有提交回车。
    assert_eq!(
        reply_payload("第一行\n\n第二行", "claude", true),
        "\x1b[200~第一行\r\r第二行\x1b[201~"
    );
}

#[test]
fn reply_payload_preserves_unframed_single_line_compatibility() {
    assert_eq!(reply_payload("继续", "codex", true), "继续");
    assert_eq!(reply_payload("继续", "antigravity", false), "继续");
    assert_eq!(
        reply_payload("第一行\n第二行", "codex", true),
        "\x1b[200~第一行\n第二行\x1b[201~"
    );
}

// ── 阶段身份：旧 sessionId 的延迟事件不污染新会话；ended 不被审批完成覆盖 ──

/// record_agent_session 只对已 tracked 的终端生效：先经 prepare_launch 建条目。
fn seed_tracked(terminal_id: &str) {
    super::super::terminal_task_service::prepare_launch(terminal_id, "cmd", None, &[], Vec::new());
}

#[test]
fn reply_submit_rechecks_binding_and_attention() {
    use super::super::terminal_task_service::{forget_terminal, record_agent_session};

    let terminal_id = format!("relay-enter-{}", uuid::Uuid::new_v4());
    let binding = ("claude".to_string(), "01900000-0000-7000-8000-0000000000aa".to_string());
    let next = (binding.0.clone(), "01900000-0000-7000-8000-0000000000bb".to_string());
    seed_tracked(&terminal_id);
    record_agent_session(&terminal_id, &binding.0, &binding.1, None, true);
    assert!(reply_target_can_submit(&terminal_id, Some(&binding)));

    record_agent_session(&terminal_id, &next.0, &next.1, None, true);
    assert!(!reply_target_can_submit(&terminal_id, Some(&binding)));
    assert!(reply_target_can_submit(&terminal_id, Some(&next)));

    note_phase(&terminal_id, &next.0, &next.1, "attention", now_ms());
    assert!(!reply_target_can_submit(&terminal_id, Some(&next)));
    forget_terminal(&terminal_id);
    on_terminal_closed(None, &terminal_id);
}

#[test]
fn phase_events_are_scoped_by_binding_identity() {
    let terminal_id = format!("relay-phase-{}", uuid::Uuid::new_v4());
    let session = "01900000-0000-7000-8000-0000000000aa";
    seed_tracked(&terminal_id);
    super::super::terminal_task_service::record_agent_session(&terminal_id, "codex", session, None, true);
    note_phase(&terminal_id, "codex", session, "running", 100);
    // 旧会话延迟 SessionEnd：绑定已换，不得写新会话阶段。
    let old_session = "01900000-0000-7000-8000-0000000000bb";
    note_phase(&terminal_id, "codex", old_session, "ended", 200);
    let phases = lock_state();
    let current = phases.phases.current(&terminal_id, "codex", session);
    drop(phases);
    assert_eq!(current.as_ref().map(|(phase, _)| phase.as_str()), Some("running"));
    // ended 粘滞：审批完成不得把 ended 覆盖成 running。
    note_phase(&terminal_id, "codex", session, "ended", 300);
    note_phase_unless_ended(&terminal_id, "codex", session, "running", 400);
    let phases = lock_state();
    assert_eq!(
        phases.phases.current(&terminal_id, "codex", session).as_ref().map(|(phase, _)| phase.as_str()),
        Some("ended")
    );
    drop(phases);
    super::super::terminal_task_service::forget_terminal(&terminal_id);
}

#[test]
fn phase_table_prunes_by_retention_and_cap() {
    let mut table = PhaseTable::default();
    for index in 0..(PHASE_CAP + 50) {
        table.note(
            PhaseKey {
                terminal_id: format!("t{index}"),
                provider: "claude".to_string(),
                session_id: format!("s{index}"),
            },
            "running",
            index as i64,
        );
    }
    assert!(table.entries.len() <= PHASE_CAP * 2);
    table.prune_expired();
    assert!(table.entries.len() <= PHASE_CAP, "淘汰后不得超上限");
}

// ── 换绑 / 路径变化 / 不可用恢复：revision 语义（经 poll_mirror + 临时转录文件） ──

fn temp_transcript(name: &str, content: &str) -> (PathBuf, String) {
    let dir = std::env::temp_dir().join(format!("tb-relay-poll-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let session = format!("01900000-0000-7000-8000-{:012x}", uuid::Uuid::new_v4().as_u128() & 0xffff_ffff_ffff);
    let path = dir.join(format!("{name}.jsonl"));
    fs::write(&path, content).unwrap();
    (dir, session)
}

fn scan_with_binding(terminal_id: &str, provider: &str, session_id: &str) -> ScanData {
    let mut bindings = HashMap::new();
    bindings.insert(
        terminal_id.to_string(),
        AgentSessionRecord {
            provider: provider.to_string(),
            session_id: session_id.to_string(),
            session_file: None,
            cwd: None,
            updated_at: 0,
        },
    );
    ScanData { summaries: HashMap::new(), bindings }
}

#[test]
fn completion_metadata_updates_even_when_replay_messages_are_unchanged() {
    let terminal_id = format!("relay-complete-{}", uuid::Uuid::new_v4());
    seed_tracked(&terminal_id);
    let answer = json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"完成"}]}}).to_string();
    let (dir, session) = temp_transcript("session", &format!("{answer}\n"));
    let path = dir.join("session.jsonl");
    super::super::terminal_task_service::record_agent_session(&terminal_id, "claude", &session, Some(&path.to_string_lossy()), true);
    let scan = scan_with_binding(&terminal_id, "claude", &session);
    let _ = poll_mirror(&terminal_id, &scan);
    assert_eq!(lock_state().mirrors[&terminal_id].turn_end, None);
    let done = json!({"type":"system","subtype":"turn_duration","timestamp":"2026-11-06T07:44:36.778Z"});
    fs::write(&path, format!("{answer}\n{done}\n")).unwrap();
    assert!(matches!(poll_mirror(&terminal_id, &scan), PollContent::None));
    assert!(lock_state().mirrors[&terminal_id].turn_end.is_some(), "完成标记不依赖消息正文变化");
    lock_state().remove_terminal(&terminal_id);
    super::super::terminal_task_service::forget_terminal(&terminal_id);
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn poll_mirror_append_then_unavailable_then_recovery_bumps_revision() {
    let terminal_id = format!("relay-poll-{}", uuid::Uuid::new_v4());
    seed_tracked(&terminal_id);
    let claude_line = |text: &str| {
        json!({"type":"user","message":{"content": text}}).to_string()
    };
    let (dir, session) = temp_transcript("session", &format!("{}\n", claude_line("第一问")));
    let path = dir.join("session.jsonl");
    super::super::terminal_task_service::record_agent_session(&terminal_id, "claude", &session, Some(&path.to_string_lossy()), true);
    let scan = scan_with_binding(&terminal_id, "claude", &session);
    // 首次：mirror。
    let first = poll_mirror(&terminal_id, &scan);
    let PollContent::Page { kind, core } = first else { panic!("首建应为 mirror：{first:?}") };
    assert_eq!(kind, "mirror");
    assert_eq!(core.revision, 1);
    // 追加：append，revision 不变。
    fs::write(&path, format!("{}\n{}\n", claude_line("第一问"), claude_line("第二问"))).unwrap();
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Append { revision, tail, .. } => {
            assert_eq!(revision, 1);
            assert_eq!(tail.len(), 1);
        }
        other => panic!("追加应为 append：{other:?}"),
    }
    // 旧消息被改写：rotated，revision +1。
    fs::write(&path, format!("{}\n{}\n", claude_line("被改写的第一问"), claude_line("第二问"))).unwrap();
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Page { kind, core } => {
            assert_eq!(kind, "rotated");
            assert_eq!(core.revision, 2);
        }
        other => panic!("改写应 rotated：{other:?}"),
    }
    // 文件消失：unavailable（代次不变），重新出现：恢复 mirror revision+1。
    fs::remove_file(&path).unwrap();
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Unavailable { reason } => assert_eq!(reason, "transcript_unreadable"),
        other => panic!("文件消失应 unavailable：{other:?}"),
    }
    // 状态已提交为不可用：重复 poll 不再重复发帧。
    assert!(matches!(poll_mirror(&terminal_id, &scan), PollContent::None));
    fs::write(&path, format!("{}\n", claude_line("恢复后的第一问"))).unwrap();
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Page { kind, core } => {
            assert_eq!(kind, "mirror");
            assert_eq!(core.revision, 3, "从不可用恢复 revision+1");
        }
        other => panic!("恢复应 mirror：{other:?}"),
    }
    lock_state().remove_terminal(&terminal_id);
    super::super::terminal_task_service::forget_terminal(&terminal_id);
    fs::remove_dir_all(&dir).ok();
}

/// hook 链路不直传 transcript 路径（record_claude_session 只设 binding），
/// 新建会话在发出第一条消息前没有 jsonl：首帧必须是「可用的空镜像」而不是
/// 不可用；transcript 在 claude_root 下出现后必须能靠 find_transcript 递归
/// 定位并把新消息补进同一 revision（App「开始对话」后立即打开会话页的路径）。
#[test]
fn empty_mirror_waits_for_first_transcript() {
    let terminal_id = format!("relay-find-{}", uuid::Uuid::new_v4());
    let claude_line = |text: &str| {
        json!({"type":"user","message":{"content": text}}).to_string()
    };
    // 临时 CLAUDE_CONFIG_DIR 根：tracked.claude_root 指向它，避免触碰真实 HOME。
    let base = std::env::temp_dir().join(format!("tb-relay-find-{}", uuid::Uuid::new_v4()));
    let config_dir = base.join("claude");
    fs::create_dir_all(&config_dir).unwrap();
    let session = format!("01900000-0000-7000-8000-{:012x}", uuid::Uuid::new_v4().as_u128() & 0xffff_ffff_ffff);
    super::super::terminal_task_service::prepare_launch(
        &terminal_id, "bash", None,
        &[("CLAUDE_CONFIG_DIR".to_string(), config_dir.to_string_lossy().into_owned())],
        Vec::new(),
    );
    // 模拟 hook 上报：只登记绑定，不传 transcript 路径。
    super::super::terminal_task_service::record_agent_session(&terminal_id, "claude", &session, None, true);
    let scan = scan_with_binding(&terminal_id, "claude", &session);
    // transcript 尚未创建（Agent 空闲）：空镜像，不是 unavailable。
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Page { kind, core } => {
            assert_eq!(kind, "mirror");
            assert_eq!(core.revision, 1);
            assert!(core.messages.is_empty(), "空镜像不得带消息");
        }
        other => panic!("无 transcript 应为空镜像：{other:?}"),
    }
    // 空态保持：等 locate 负缓存（2s TTL）过期后再 poll，仍是空镜像且不报错。
    std::thread::sleep(std::time::Duration::from_millis(2_100));
    assert!(matches!(poll_mirror(&terminal_id, &scan), PollContent::None));
    // transcript 出现在 claude_root/projects/<项目目录>/ 下：同 revision 追加消息。
    let project_dir = config_dir.join("projects").join("-tmp-demo");
    fs::create_dir_all(&project_dir).unwrap();
    let path = project_dir.join(format!("{session}.jsonl"));
    fs::write(&path, format!("{}\n", claude_line("第一条消息"))).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(2_100));
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Append { revision, tail, .. } => {
            assert_eq!(revision, 1, "空镜像补消息不提升代次");
            assert_eq!(tail.len(), 1);
        }
        other => panic!("transcript 出现后应 append：{other:?}"),
    }
    lock_state().remove_terminal(&terminal_id);
    super::super::terminal_task_service::forget_terminal(&terminal_id);
    fs::remove_dir_all(&base).ok();
}

/// 已提交过提示词（阶段表 running）却找不到 transcript：
/// 起始宽限期内按空镜像（UserPromptSubmit 先于 jsonl 落盘的竞态），过了宽限期才是真实故障。
#[test]
fn started_session_without_transcript_respects_start_grace() {
    let terminal_id = format!("relay-started-{}", uuid::Uuid::new_v4());
    let session = "01900000-0000-7000-8000-0000000000cd";
    let base = std::env::temp_dir().join(format!("tb-relay-started-{}", uuid::Uuid::new_v4()));
    let config_dir = base.join("claude");
    fs::create_dir_all(&config_dir).unwrap();
    super::super::terminal_task_service::prepare_launch(
        &terminal_id, "bash", None,
        &[("CLAUDE_CONFIG_DIR".to_string(), config_dir.to_string_lossy().into_owned())],
        Vec::new(),
    );
    super::super::terminal_task_service::record_agent_session(&terminal_id, "claude", session, None, true);
    let scan = scan_with_binding(&terminal_id, "claude", session);
    // 刚提交提示词：jsonl 还没落盘是正常竞态，给空镜像。
    note_phase(&terminal_id, "claude", session, "running", now_ms());
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Page { kind, core } => {
            assert_eq!(kind, "mirror");
            assert!(core.messages.is_empty());
        }
        other => panic!("起始宽限期内应空镜像：{other:?}"),
    }
    // 宽限期外仍无 transcript：真实故障。
    note_phase(&terminal_id, "claude", session, "running", now_ms() - TRANSCRIPT_START_GRACE_MS - 1);
    lock_state().locate_negative.remove(&terminal_id);
    match poll_mirror(&terminal_id, &scan) {
        PollContent::Unavailable { reason } => assert_eq!(reason, "transcript_unreadable"),
        other => panic!("宽限期外无 transcript 应 unavailable：{other:?}"),
    }
    lock_state().remove_terminal(&terminal_id);
    super::super::terminal_task_service::forget_terminal(&terminal_id);
    fs::remove_dir_all(&base).ok();
}

#[test]
fn poll_mirror_rebind_to_new_session_rotates() {
    let terminal_id = format!("relay-rebind-{}", uuid::Uuid::new_v4());
    seed_tracked(&terminal_id);
    let claude_line = |text: &str| json!({"type":"user","message":{"content": text}}).to_string();
    let (dir, session_a) = temp_transcript("a", &format!("{}\n", claude_line("A 会话")));
    let path_a = dir.join("a.jsonl");
    super::super::terminal_task_service::record_agent_session(&terminal_id, "claude", &session_a, Some(&path_a.to_string_lossy()), true);
    let scan_a = scan_with_binding(&terminal_id, "claude", &session_a);
    assert!(matches!(poll_mirror(&terminal_id, &scan_a), PollContent::Page { .. }));
    // 换绑：SessionStart 允许换绑到 B。
    let (dir_b, session_b) = temp_transcript("b", &format!("{}\n", claude_line("B 会话")));
    let path_b = dir_b.join("b.jsonl");
    super::super::terminal_task_service::record_agent_session(&terminal_id, "claude", &session_b, Some(&path_b.to_string_lossy()), true);
    let scan_b = scan_with_binding(&terminal_id, "claude", &session_b);
    match poll_mirror(&terminal_id, &scan_b) {
        PollContent::Page { kind, core } => {
            assert_eq!(kind, "rotated", "换绑必须 rotated");
            assert_eq!(core.revision, 2);
            assert_eq!(core.messages.len(), 1);
            assert_eq!(core.messages[0].text, "B 会话");
        }
        other => panic!("换绑应 rotated：{other:?}"),
    }
    lock_state().remove_terminal(&terminal_id);
    super::super::terminal_task_service::forget_terminal(&terminal_id);
    fs::remove_dir_all(&dir).ok();
}

// ── watcher / 租约状态机（不经 AppHandle，直接驱动全局状态） ──

fn seed_lease(terminal_id: &str, subscription_id: &str, socket: bool) -> Option<tokio::sync::mpsc::Receiver<TerminalAgentFrame>> {
    let (sender, receiver) = if socket {
        let (sender, receiver) = tokio::sync::mpsc::channel(OUTBOUND_QUEUE);
        (Some(sender), Some(receiver))
    } else { (None, None) };
    let mut current = lock_state();
    let handle = current.watchers.entry(terminal_id.to_string()).or_insert(WatcherHandle {
        leases: HashMap::new(),
        last_meta: HashMap::new(),
        linger_since: None,
    });
    handle.leases.insert(
        subscription_id.to_string(),
        Lease {
            actor: TerminalActor::Web,
            kind: if socket { "socket" } else { "event" },
            sender,
            expires: if socket { None } else { Some(Instant::now() + LEASE_TTL) },
        },
    );
    receiver
}

