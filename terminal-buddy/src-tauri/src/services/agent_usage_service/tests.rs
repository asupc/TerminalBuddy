use super::*;
use serde_json::json;

fn jsonl(records: Vec<Value>) -> String {
    records.into_iter().map(|record| record.to_string()).collect::<Vec<_>>().join("\n")
}

#[test]
fn claude_usage_dedupes_messages_and_keeps_main_thread_context() {
    let content = jsonl(vec![
        json!({"type":"assistant","isSidechain":false,"message":{"id":"a","model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}),
        // 同一消息重复落盘：取高水位而不是累加。
        json!({"type":"assistant","isSidechain":false,"message":{"id":"a","model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":12,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}),
        json!({"type":"assistant","isSidechain":false,"message":{"id":"b","model":"claude-sonnet-4-5","usage":{"input_tokens":120,"output_tokens":8,"cache_read_input_tokens":1800,"cache_creation_input_tokens":0}}}),
        // 子代理的调用计入累计，但不覆盖主线程上下文与模型。
        json!({"type":"assistant","isSidechain":true,"message":{"id":"c","model":"claude-haiku-4-5","usage":{"input_tokens":30,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}),
    ]);
    let parsed = parse_claude(&content);
    assert_eq!(parsed.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(parsed.context_used, Some(1920));
    assert_eq!(parsed.total.input_tokens, Some(3000));
    assert_eq!(parsed.total.output_tokens, Some(25));
    assert_eq!(parsed.total.cache_read_input_tokens, Some(2700));
    assert_eq!(parsed.total.cache_creation_input_tokens, Some(50));
}

#[test]
fn codex_usage_uses_high_water_totals_and_last_turn_context() {
    let content = jsonl(vec![
        json!({"type":"turn_context","payload":{"model":"gpt-5-codex"}}),
        json!({"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":60,"output_tokens":10},"last_token_usage":{"input_tokens":40,"output_tokens":5,"total_tokens":45},"model_context_window":258400}}}),
        json!({"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":300,"cached_input_tokens":200,"output_tokens":25},"last_token_usage":{"input_tokens":60,"output_tokens":5,"total_tokens":65},"model_context_window":258400}}}),
    ]);
    let parsed = parse_codex(&content);
    assert_eq!(parsed.model.as_deref(), Some("gpt-5-codex"));
    assert_eq!(parsed.context_used, Some(65));
    assert_eq!(parsed.context_window, Some(258400));
    assert_eq!(parsed.total.input_tokens, Some(300));
    assert_eq!(parsed.total.output_tokens, Some(25));
    assert_eq!(parsed.total.cache_read_input_tokens, Some(200));
}

#[test]
fn tracked_terminal_transcript_returns_usage_snapshot() {
    let dir = std::env::temp_dir().join(format!("tb-usage-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("创建临时目录");
    let session_id = uuid::Uuid::new_v4().to_string();
    let path = dir.join(format!("{session_id}.jsonl"));
    fs::write(&path, jsonl(vec![
        json!({"type":"assistant","isSidechain":false,"message":{"id":"a","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":90,"cache_creation_input_tokens":0}}}),
    ])).expect("写入会话文件");
    let terminal_id = format!("usage-test-{}", uuid::Uuid::new_v4());
    terminal_task_service::prepare_launch(&terminal_id, "bash", None, &[], Vec::new());
    terminal_task_service::record_agent_session(
        &terminal_id,
        "claude",
        &session_id,
        Some(&path.to_string_lossy()),
        true,
    );
    let snapshot = usage(&terminal_id).expect("读取用量").expect("应返回快照");
    terminal_task_service::forget_terminal(&terminal_id);
    let _ = fs::remove_dir_all(&dir);
    assert_eq!(snapshot.provider, "claude");
    assert_eq!(snapshot.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(snapshot.context_used_tokens, Some(100));
    assert_eq!(snapshot.total.input_tokens, Some(100));
    assert_eq!(snapshot.total.cache_read_input_tokens, Some(90));
}

#[test]
fn antigravity_usage_sums_fresh_and_cached_and_dedupes_steps() {
    let content = jsonl(vec![
        json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"hi"}),
        json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-3.1-pro-low","input_tokens":100,"cache_read_tokens":900,"output_tokens":20}),
        // 同一步骤重复写入时按字段取高水位，不能重复累加。
        json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-3.1-pro-low","input_tokens":100,"cache_read_tokens":900,"output_tokens":25}),
        json!({"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"claude-opus-4-6-thinking","input_tokens":150,"cache_read_tokens":1850,"output_tokens":30}),
    ]);
    let parsed = parse_antigravity(&content);
    assert_eq!(parsed.model.as_deref(), Some("claude-opus-4-6-thinking"));
    assert_eq!(parsed.context_used, Some(2000));
    assert_eq!(parsed.total.input_tokens, Some(3000));
    assert_eq!(parsed.total.output_tokens, Some(55));
    assert_eq!(parsed.total.cache_read_input_tokens, Some(2750));
}

#[test]
fn antigravity_window_and_effort_resolution() {
    assert_eq!(default_antigravity_window(Some("gemini-3.1-pro-high"), None), Some(1_000_000));
    assert_eq!(default_antigravity_window(Some("claude-sonnet-4-6"), Some(50_000)), Some(200_000));
    assert_eq!(default_antigravity_window(Some("claude-opus-4-6-thinking"), Some(250_000)), Some(1_000_000));
    assert_eq!(default_antigravity_window(Some("gpt-oss-120b-medium"), None), None);

    assert_eq!(antigravity_model_effort_suffix(Some("gemini-3.1-pro-high")).as_deref(), Some("high"));
    assert_eq!(antigravity_model_effort_suffix(Some("gpt-oss-120b-medium")).as_deref(), Some("medium"));
    assert_eq!(antigravity_model_effort_suffix(Some("claude-opus-4-6-thinking")), None);

    assert_eq!(
        resolve_antigravity_effort(Some("MAX"), Some("gemini-3.1-pro-low")).as_deref(),
        Some("max")
    );
    assert_eq!(
        resolve_antigravity_effort(None, Some("gemini-3.1-pro-low")).as_deref(),
        Some("low")
    );
    assert_eq!(resolve_antigravity_effort(None, Some("claude-opus-4-6-thinking")), None);
}

#[test]
fn tracked_antigravity_terminal_returns_usage_snapshot() {
    let dir = std::env::temp_dir().join(format!("tb-agy-usage-{}", uuid::Uuid::new_v4()));
    let conv_id = uuid::Uuid::new_v4().to_string();
    let logs_dir = dir.join("brain").join(&conv_id).join(".system_generated").join("logs");
    fs::create_dir_all(&logs_dir).expect("创建临时日志目录");
    fs::write(
        logs_dir.join("transcript_full.jsonl"),
        jsonl(vec![json!({
            "step_index": 1,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "model": "gemini-3.1-pro-high",
            "input_tokens": 15000,
            "cache_read_tokens": 420000,
            "output_tokens": 800
        })]),
    )
    .expect("写入 Antigravity 转录");

    let terminal_id = format!("agy-usage-test-{}", uuid::Uuid::new_v4());
    terminal_task_service::prepare_launch(
        &terminal_id,
        "powershell",
        None,
        &[("ANTIGRAVITY_CLI_HOME".to_string(), dir.to_string_lossy().into_owned())],
        vec![format!(
            "agy --dangerously-skip-permissions --model gemini-3.1-pro-high --effort high --conversation {conv_id}"
        )],
    );
    let snapshot = usage(&terminal_id).expect("读取 Antigravity 用量").expect("应返回快照");
    terminal_task_service::forget_terminal(&terminal_id);
    let _ = fs::remove_dir_all(&dir);

    assert_eq!(snapshot.provider, "antigravity");
    assert_eq!(snapshot.model.as_deref(), Some("gemini-3.1-pro-high"));
    assert_eq!(snapshot.effort.as_deref(), Some("high"));
    assert_eq!(snapshot.context_used_tokens, Some(435_000));
    assert_eq!(snapshot.context_window_tokens, Some(1_000_000));
    assert_eq!(snapshot.total.input_tokens, Some(435_000));
    assert_eq!(snapshot.total.output_tokens, Some(800));
    assert_eq!(snapshot.total.cache_read_input_tokens, Some(420_000));
}

#[test]
fn incremental_parse_file_handles_append_partial_line_and_truncate() {
    let dir = std::env::temp_dir().join(format!("tb-usage-inc-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("创建临时目录");
    let path = dir.join("claude.jsonl");

    let line1 = json!({"type":"assistant","isSidechain":false,"message":{"id":"m1","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":90,"cache_creation_input_tokens":0}}}).to_string();
    let line2 = json!({"type":"assistant","isSidechain":false,"message":{"id":"m2","model":"claude-sonnet-4-5","usage":{"input_tokens":20,"output_tokens":8,"cache_read_input_tokens":180,"cache_creation_input_tokens":0}}}).to_string();
    let split_at = line2.len() / 2;

    // 写入首行与半行（无换行结尾）：应先统计 line1，保留半行到下一轮。
    fs::write(&path, format!("{line1}\n{}", &line2[..split_at])).unwrap();
    let first = parse_file(&path, "claude").unwrap();
    assert_eq!(first.total.input_tokens, Some(100));
    assert_eq!(first.total.output_tokens, Some(5));

    // 补全第二行（无换行结尾同样完整 JSON），再追加噪声行（确保走过预过滤分支）。
    let noise = json!({"type":"user","message":{"role":"user","content":"ping"}}).to_string();
    fs::write(&path, format!("{line1}\n{line2}\n{noise}\n")).unwrap();
    let appended = parse_file(&path, "claude").unwrap();
    let full = parse_claude(&format!("{line1}\n{line2}\n{noise}\n"));
    assert_eq!(appended.total.input_tokens, full.total.input_tokens);
    assert_eq!(appended.total.output_tokens, full.total.output_tokens);
    assert_eq!(appended.context_used, full.context_used);

    // 文件被截断缩小后应重置解析状态。
    fs::write(&path, format!("{line1}\n")).unwrap();
    let truncated = parse_file(&path, "claude").unwrap();
    assert_eq!(truncated.total.input_tokens, Some(100));
    assert_eq!(truncated.total.output_tokens, Some(5));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn antigravity_usage_includes_checkpoint_and_skips_generating() {
    let content = jsonl(vec![
        json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"GENERATING","model":"gemini-4-neon-xhigh","input_tokens":50,"cache_read_tokens":500,"output_tokens":5}),
        json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon-xhigh","input_tokens":100,"cache_read_tokens":900,"output_tokens":20}),
        json!({"step_index":2,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","input_tokens":200,"cache_read_tokens":800,"output_tokens":40}),
    ]);
    let parsed = parse_antigravity(&content);
    assert_eq!(parsed.model.as_deref(), Some("gemini-4-neon-xhigh"));
    // 上下文占用保持主线程 PLANNER_RESPONSE（1000），不被 CHECKPOINT 覆盖。
    assert_eq!(parsed.context_used, Some(1000));
    // 累计总量包含 CHECKPOINT。
    assert_eq!(parsed.total.input_tokens, Some(2000));
    assert_eq!(parsed.total.cache_read_input_tokens, Some(1700));
    assert_eq!(parsed.total.output_tokens, Some(60));
}

#[test]
fn antigravity_gen_metadata_protobuf_parses_all_fields() {
    // 构造一个最小的 protobuf：
    // usage(chat field 4):
    //   field 2 (input_tokens) = 120 (0x10 0x78)
    //   field 3 (output_tokens) = 80 (0x18 0x50)
    //   field 4 (cache_write) = 30 (0x20 0x1e)
    //   field 5 (cache_read) = 1000 (0x28 0xe8 0x07)
    //   field 9 (thinking) = 50 (0x48 0x32)
    //   field 11 (response_id) = "r1" (0x5a 0x02 'r' '1')
    let usage = [0x10u8, 0x78, 0x18, 0x50, 0x20, 0x1e, 0x28, 0xe8, 0x07, 0x48, 0x32, 0x5a, 0x02, b'r', b'1'];
    let mut chat = vec![0x22u8, usage.len() as u8];
    chat.extend_from_slice(&usage);
    let mut root = vec![0x0au8, chat.len() as u8];
    root.extend_from_slice(&chat);

    let (dedup_id, tokens) = parse_antigravity_gen_metadata_blob(&root).expect("应成功解析");
    assert_eq!(dedup_id.as_deref(), Some("r1"));
    assert_eq!(tokens.input_tokens, Some(1150)); // 120 + 1000 + 30
    assert_eq!(tokens.output_tokens, Some(80));
    assert_eq!(tokens.cache_read_input_tokens, Some(1000));
    assert_eq!(tokens.cache_creation_input_tokens, Some(30));
    assert_eq!(tokens.reasoning_output_tokens, Some(50));
}

#[test]
fn derive_antigravity_conversation_db_maps_isolated_profile_path() {
    let conv_id = "12345678-abcd-ef01-2345-6789abcdef01";
    let transcript = PathBuf::from(format!(
        "/data/antigravity-profiles/us/.gemini/antigravity-cli/brain/{conv_id}/.system_generated/logs/transcript_full.jsonl"
    ));
    let expected = PathBuf::from(format!(
        "/data/antigravity-profiles/us/.gemini/antigravity-cli/conversations/{conv_id}.db"
    ));
    assert_eq!(derive_antigravity_conversation_db(&transcript), Some(expected));
}
