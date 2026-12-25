use super::*;

fn sample_transcript_lines() -> String {
    // 逐行拼出 JSONL（json! 数组序列化不是 JSONL，测试直接拼行）
    let lines = [
        r#"{"type":"summary","summary":"给侧边栏加重构计划","leafUuid":"u0"}"#,
        r#"{"type":"user","sessionId":"s1","cwd":"D:\\gitee\\TerminalBuddy","timestamp":"2026-09-24T06:00:00.000Z","message":{"role":"user","content":"给侧边栏加上重构计划"}}"#,
        r#"{"type":"assistant","sessionId":"s1","timestamp":"2026-09-24T06:00:05.000Z","message":{"role":"assistant","model":"claude-opus-4","content":[{"type":"text","text":"我先看现有布局。"},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"cargo check"}}],"usage":{"input_tokens":100,"output_tokens":20}}}"#,
        r#"{"type":"user","sessionId":"s1","timestamp":"2026-09-24T06:00:10.000Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"error: could not compile"}]}}"#,
        r#"{"type":"user","sessionId":"s1","timestamp":"2026-09-24T06:01:00.000Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"ok"}]}}"#,
        r#"{"type":"user","sessionId":"s1","timestamp":"2026-09-24T06:02:00.000Z","isSidechain":true,"message":{"role":"user","content":"子代理提问"}}"#,
        r#"{"type":"assistant","sessionId":"s1","timestamp":"2026-09-24T06:02:05.000Z","message":{"role":"assistant","model":"claude-opus-4","content":[{"type":"tool_use","id":"t2","name":"Edit","input":{"file_path":"src/App.tsx"}}],"usage":{"input_tokens":5,"output_tokens":5}}}"#,
        r#"{"type":"system","content":"忽略我"}"#,
        "not-json",
    ];
    lines.join("\n")
}

#[test]
fn analyze_counts_and_title() {
    let analysis = analyze_transcript(&sample_transcript_lines());
    assert_eq!(analysis.project_dir, "D:\\gitee\\TerminalBuddy");
    assert_eq!(analysis.title.as_deref(), Some("给侧边栏加重构计划"));
    assert_eq!(analysis.first_prompt.as_deref(), Some("给侧边栏加上重构计划"));
    assert_eq!(analysis.message_count, 6); // user/assistant 行数（system 与坏行不计）
    assert_eq!(analysis.input_tokens, 105);
    assert_eq!(analysis.output_tokens, 25);
    assert_eq!(analysis.model.as_deref(), Some("claude-opus-4"));
    assert!(analysis.started_at.is_some());
    assert!(analysis.updated_at.is_some());
}

#[test]
fn analyze_indexes_tool_results_and_tools() {
    let analysis = analyze_transcript(&sample_transcript_lines());
    // user 文本 1 + assistant 2 + tool 结果 2 + sidechain user 1
    assert_eq!(analysis.messages.len(), 6);
    let roles: Vec<&str> = analysis.messages.iter().map(|m| m.role.as_str()).collect();
    assert_eq!(roles, vec!["user", "assistant", "tool", "tool", "user", "assistant"]);
    // 工具名与文件路径进入索引内容
    assert!(analysis.messages[1].content.contains("[tool] Bash cargo check"));
    assert!(analysis.messages[5].content.contains("src/App.tsx"));
}

#[test]
fn analyze_title_follows_official_resume_sources() {
    // AI 摘要标题优先于旧版 summary 条目
    let with_ai = [
        r#"{"type":"summary","summary":"旧版摘要标题"}"#,
        r#"{"type":"ai-title","aiTitle":"更新内容整理与版本号+1"}"#,
    ]
    .join("\n");
    assert_eq!(
        analyze_transcript(&with_ai).title.as_deref(),
        Some("更新内容整理与版本号+1")
    );

    // 用户在 claude 里改过名则以最后一次为准
    let renamed = [
        r#"{"type":"ai-title","aiTitle":"AI 起的标题"}"#,
        r#"{"type":"custom-title","customTitle":"Claude 增强"}"#,
        r#"{"type":"custom-title","customTitle":"Claude 增强-mutable-pumpkin"}"#,
    ]
    .join("\n");
    assert_eq!(
        analyze_transcript(&renamed).title.as_deref(),
        Some("Claude 增强-mutable-pumpkin")
    );

    // 空值条目不覆盖已取到的标题
    let blank = [
        r#"{"type":"ai-title","aiTitle":"有效标题"}"#,
        r#"{"type":"ai-title","aiTitle":"   "}"#,
    ]
    .join("\n");
    assert_eq!(
        analyze_transcript(&blank).title.as_deref(),
        Some("有效标题")
    );
}

#[test]
fn analyzer_version_reset_drops_index_but_keeps_user_meta() {
    let conn = Connection::open_in_memory().expect("打开内存库");
    init_claude_schema(&conn).expect("建表");
    conn.execute(
        "INSERT INTO claude_sessions
            (session_id, project_dir, file_path, file_mtime, file_size, updated_at, indexed_at)
         VALUES ('s1', '', '', 0, 0, 0, 0)",
        [],
    )
    .expect("写入存量会话");
    conn.execute(
        "INSERT INTO claude_session_meta (session_id, starred) VALUES ('s1', 1)",
        [],
    )
    .expect("写入存量元数据");

    ensure_analyzer_version(&conn).expect("首次对齐版本");

    let sessions: i64 = conn
        .query_row("SELECT COUNT(*) FROM claude_sessions", [], |row| row.get(0))
        .expect("统计会话");
    assert_eq!(sessions, 0, "存量索引应按新规则重建");
    let starred: i64 = conn
        .query_row(
            "SELECT starred FROM claude_session_meta WHERE session_id = 's1'",
            [],
            |row| row.get(0),
        )
        .expect("读取元数据");
    assert_eq!(starred, 1, "改名/收藏/归档不能随索引一起丢");

    // 版本已对齐后再次调用不得清库
    conn.execute(
        "INSERT INTO claude_sessions
            (session_id, project_dir, file_path, file_mtime, file_size, updated_at, indexed_at)
         VALUES ('s2', '', '', 0, 0, 0, 0)",
        [],
    )
    .expect("写入新会话");
    ensure_analyzer_version(&conn).expect("二次调用幂等");
    let sessions: i64 = conn
        .query_row("SELECT COUNT(*) FROM claude_sessions", [], |row| row.get(0))
        .expect("统计会话");
    assert_eq!(sessions, 1);
}

#[test]
fn analyze_skips_bad_lines_and_resilient_to_missing_fields() {
    let analysis = analyze_transcript("{\"type\":\"user\",\"message\":{\"content\":\"hi\"}}\n{{{\n");
    assert_eq!(analysis.message_count, 1);
    assert_eq!(analysis.messages.len(), 1);
    assert_eq!(analysis.project_dir, "");
}

#[test]
fn first_prompt_prefers_non_sidechain() {
    let content = concat!(
        "{\"type\":\"user\",\"isSidechain\":true,\"message\":{\"role\":\"user\",\"content\":\"子代理\"}}\n",
        "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"真正提问\"}}",
    );
    let analysis = analyze_transcript(content);
    assert_eq!(analysis.first_prompt.as_deref(), Some("真正提问"));
}

#[test]
fn replay_pairs_tool_result_with_tool_name() {
    let messages = parse_replay_messages(&sample_transcript_lines());
    // 6 条 user/assistant 行全部产出（空文本行被丢弃的除外）
    assert_eq!(messages.len(), 6);
    let tool_messages: Vec<&ClaudeReplayMessage> =
        messages.iter().filter(|m| m.role == "tool").collect();
    assert_eq!(tool_messages.len(), 2);
    assert_eq!(tool_messages[0].tool_name.as_deref(), Some("Bash"));
    assert!(tool_messages[0].text.contains("could not compile"));
    // seq 与行序一致：user=0 … assistant=5
    let seqs: Vec<i64> = messages.iter().map(|m| m.seq).collect();
    assert_eq!(seqs, vec![0, 1, 2, 3, 4, 5]);
    // assistant 消息带工具摘要
    assert_eq!(messages[1].tools.len(), 1);
    assert_eq!(messages[1].tools[0].name, "Bash");
    assert_eq!(messages[1].tools[0].summary, "cargo check");
}

#[test]
fn replay_marks_skill_expansion_instead_of_user_bubble() {
    // 真实 transcript 形态：user 发斜杠命令 → CLI 回一条 isMeta 的技能全文。
    let content = [
        r#"{"type":"user","sessionId":"s1","timestamp":"2026-09-24T06:00:00.000Z","message":{"role":"user","content":"<command-name>/code-review</command-name>\n<command-message>code-review</command-message>\n<command-args>src</command-args>"}}"#,
        r#"{"type":"user","sessionId":"s1","isMeta":true,"timestamp":"2026-09-24T06:00:01.000Z","message":{"role":"user","content":"Base directory for this skill: /home/u/.claude/skills/code-review\n\n# Code Review\n\n逐文件审查。"}}"#,
        r#"{"type":"assistant","sessionId":"s1","timestamp":"2026-09-24T06:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"开始审查"}]}}"#,
    ]
    .join("\n");
    let messages = parse_replay_messages(&content);
    assert_eq!(messages.len(), 3, "三条都应保留");
    // 斜杠命令本身仍是用户消息
    assert_eq!(messages[0].role, "user");
    assert_eq!(messages[0].skill_name, None);
    // 技能全文标记为 Skill 条目，名字取自同一回合的 <command-name>
    assert_eq!(messages[1].skill_name.as_deref(), Some("code-review"));
    assert!(messages[1].text.starts_with("Base directory for this skill:"));
    // 名称缺失时用技能目录名兜底
    let fallback = parse_replay_messages(
        r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"Base directory for this skill: /tmp/x/bundled-skills/dataviz\n\n# Data"}}"#,
    );
    assert_eq!(fallback[0].skill_name.as_deref(), Some("dataviz"));
}

#[test]
fn replay_drops_non_skill_meta_injections() {
    // isMeta 的 hook 条件、系统提醒不属于用户发言，不能当气泡渲染。
    let content = [
        r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"A session-scoped Stop hook is now active with condition: \"x\""}}"#,
        r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"[Your previous response had no visible output.]"}}"#,
        r#"{"type":"user","timestamp":"2026-09-24T06:00:00.000Z","message":{"role":"user","content":"真正提问"}}"#,
    ]
    .join("\n");
    let messages = parse_replay_messages(&content);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "真正提问");
    assert_eq!(messages[0].skill_name, None);
}

#[test]
fn analyze_ignores_meta_injection_for_first_prompt_and_index() {
    let content = [
        r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"A session-scoped Stop hook is now active"}}"#,
        r#"{"type":"user","message":{"role":"user","content":"真正提问"}}"#,
    ]
    .join("\n");
    let analysis = analyze_transcript(&content);
    assert_eq!(analysis.first_prompt.as_deref(), Some("真正提问"));
    assert_eq!(analysis.messages.len(), 1);
}

#[test]
fn compact_tool_input_prefers_path_fields() {
    assert_eq!(
        compact_tool_input(&serde_json::json!({"file_path": "src/a.rs", "old_string": "x"})),
        "src/a.rs"
    );
    assert_eq!(
        compact_tool_input(&serde_json::json!({"command": "ls -la"})),
        "ls -la"
    );
    let long = compact_tool_input(&serde_json::json!({"note": "长文本".repeat(100)}));
    assert!(long.chars().count() <= TOOL_INPUT_SUMMARY_LIMIT);
}

#[test]
fn display_title_fallbacks() {
    assert_eq!(
        display_title(Some("自定义"), Some("summary"), Some("prompt"), "id"),
        "自定义"
    );
    assert_eq!(display_title(None, Some("summary"), Some("prompt"), "id"), "summary");
    assert_eq!(display_title(None, None, Some("prompt"), "id"), "prompt");
    assert_eq!(display_title(None, None, None, "id"), "id");
}

#[test]
fn display_title_prefers_command_args_over_raw_tags() {
    let raw = "<command-message>guide-deck</command-message>\n\
               <command-name>/guide-deck</command-name>\n\
               <command-args>为新版\n本重新生成\n一份演示。</command-args>";
    assert_eq!(
        display_title(None, None, Some(raw), "id"),
        "为新版 本重新生成 一份演示。"
    );
    // 参数为空时退回命令名
    assert_eq!(
        display_title(
            None,
            None,
            Some("<command-message>x</command-message><command-name>/help</command-name><command-args>  </command-args>"),
            "id"
        ),
        "/help"
    );
    // 自定义标题仍优先
    assert_eq!(display_title(Some("自定义"), None, Some(raw), "id"), "自定义");
    // 不含标签块的普通提问不受影响
    assert_eq!(display_title(None, None, Some("普通提问"), "id"), "普通提问");
}

#[test]
fn render_markdown_contains_dialog_and_tools() {
    let messages = parse_replay_messages(&sample_transcript_lines());
    let md = render_markdown("标题", "D:\\proj", Some("claude-opus-4"), 6, &messages);
    assert!(md.contains("# 标题"));
    assert!(md.contains("## 你"));
    assert!(md.contains("## Claude"));
    assert!(md.contains("`Bash` cargo check"));
    assert!(md.contains("D:\\proj"));
}

#[test]
fn schema_and_scan_and_search_roundtrip() {
    let conn = Connection::open_in_memory().expect("打开内存库");
    init_claude_schema(&conn).expect("建表");

    let root = std::env::temp_dir().join(format!("tb-claude-hist-{}", uuid::Uuid::new_v4()));
    let project_dir = root.join("D--gitee-TerminalBuddy");
    fs::create_dir_all(&project_dir).expect("创建临时项目目录");
    let file = project_dir.join("s1.jsonl");
    fs::write(&file, sample_transcript_lines()).expect("写入临时 transcript");

    let result = scan_projects_dir(&conn, &root, usize::MAX).expect("扫描");
    assert_eq!(result.scanned, 1);
    assert_eq!(result.updated, 1);
    assert_eq!(result.total, 1);
    assert_eq!(result.pending, 0);

    // 再扫一遍：文件未变则跳过
    let again = scan_projects_dir(&conn, &root, usize::MAX).expect("再扫描");
    assert_eq!(again.updated, 0);

    let items = {
        let mut statement = conn
            .prepare("SELECT session_id, project_dir, title FROM claude_sessions")
            .expect("查询");
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0).unwrap(),
                    row.get::<_, String>(1).unwrap(),
                    row.get::<_, String>(2).unwrap(),
                ))
            })
            .expect("映射");
        rows.collect::<Vec<_>>()
    };
    assert_eq!(items.len(), 1);
    let row = items[0].as_ref().unwrap();
    assert_eq!(row.0, "s1");
    assert_eq!(row.1, "D:\\gitee\\TerminalBuddy");
    assert_eq!(row.2, "给侧边栏加重构计划");

    // 中文子串搜索应命中（这正是不用 FTS5 的原因）
    let hits = search_in(&conn, "布局", None).expect("搜索");
    assert!(!hits.is_empty(), "应命中「布局」");
    assert_eq!(hits[0].session_id, "s1");
    assert!(hits[0].snippet.contains("布局"), "snippet={}", hits[0].snippet);

    // 删除文件后重扫应清掉索引
    fs::remove_file(&file).expect("删除临时 transcript");
    let after = scan_projects_dir(&conn, &root, usize::MAX).expect("清扫");
    assert_eq!(after.total, 0);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn batched_scan_reports_pending_and_completes_on_next_pass() {
    let conn = Connection::open_in_memory().expect("打开内存库");
    init_claude_schema(&conn).expect("建表");

    let root = std::env::temp_dir().join(format!("tb-claude-batch-{}", uuid::Uuid::new_v4()));
    let project_dir = root.join("D--gitee-TerminalBuddy");
    fs::create_dir_all(&project_dir).expect("创建临时项目目录");
    for name in ["old", "new"] {
        fs::write(
            project_dir.join(format!("{}.jsonl", name)),
            sample_transcript_lines(),
        )
        .expect("写入临时 transcript");
    }

    // 一批一个：首扫只索引最近的一个，剩下的报为 pending
    let first = scan_projects_dir(&conn, &root, 1).expect("首批扫描");
    assert_eq!(first.scanned, 2);
    assert_eq!(first.updated, 1);
    assert_eq!(first.pending, 1);

    // pending 递减到 0 即补齐完成，total 覆盖全部会话
    let second = scan_projects_dir(&conn, &root, 1).expect("次批扫描");
    assert_eq!(second.updated, 1);
    assert_eq!(second.pending, 0);
    assert_eq!(second.total, 2);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn list_sessions_filters_project_dir_regardless_of_case_and_separator() {
    let conn = Connection::open_in_memory().expect("打开内存库");
    init_claude_schema(&conn).expect("建表");
    let root = std::env::temp_dir().join(format!("tb-claude-scope-{}", uuid::Uuid::new_v4()));
    let project_dir = root.join("D--gitee-TerminalBuddy");
    fs::create_dir_all(&project_dir).expect("创建临时项目目录");
    fs::write(project_dir.join("s1.jsonl"), sample_transcript_lines())
        .expect("写入临时 transcript");
    scan_projects_dir(&conn, &root, usize::MAX).expect("扫描");

    // transcript 里的 cwd 是 `D:\gitee\TerminalBuddy`，前端推算出的目录在大小写、
    // 分隔符与结尾斜杠上都可能不同，仍须命中
    for candidate in [
        r"D:\gitee\TerminalBuddy",
        "d:/gitee/terminalbuddy/",
        r"D:\gitee\TerminalBuddy\",
    ] {
        let items = list_sessions_in(&conn, false, Some(candidate)).expect("按项目过滤");
        assert_eq!(items.len(), 1, "候选 {} 应命中", candidate);
    }
    assert!(list_sessions_in(&conn, false, Some(r"D:\other"))
        .expect("其他项目")
        .is_empty());
    // 不传目录 = 全局视图
    assert_eq!(list_sessions_in(&conn, false, None).expect("全局").len(), 1);

    conn.execute(
        "INSERT INTO claude_sessions (session_id, project_dir, file_path, file_mtime, file_size, updated_at, indexed_at)
         VALUES ('child', 'D:\\gitee\\TerminalBuddy\\src', 'child.jsonl', 0, 0, 0, 0),
                ('sibling', 'D:\\gitee\\TerminalBuddyExtra', 'sibling.jsonl', 0, 0, 0, 0)",
        [],
    ).expect("插入子目录和同名前缀目录");
    let scoped = list_sessions_in(&conn, false, Some(r"D:\gitee\TerminalBuddy"))
        .expect("按项目包含子目录");
    assert_eq!(scoped.len(), 2);
    assert!(scoped.iter().any(|item| item.session_id == "child"));
    assert!(scoped.iter().all(|item| item.session_id != "sibling"));
    conn.execute(
        "INSERT INTO claude_messages (session_id, seq, role, content)
         VALUES ('child', 0, 'user', 'scope-check'),
                ('sibling', 0, 'user', 'scope-check')",
        [],
    ).expect("插入检索消息");
    let hits = search_in(&conn, "scope-check", Some(r"D:\gitee\TerminalBuddy"))
        .expect("全文检索按项目过滤");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, "child");

    let _ = fs::remove_dir_all(&root);
}


#[test]
fn get_replay_indexes_unindexed_session_on_demand() {
    let conn = Connection::open_in_memory().expect("打开内存库");
    init_claude_schema(&conn).expect("建表");
    ensure_analyzer_version(&conn).expect("对齐索引版本");

    let root = std::env::temp_dir().join(format!("tb-claude-lazy-{}", uuid::Uuid::new_v4()));
    let sid = "11111111-2222-3333-4444-555555555555";
    let project_dir = root.join("D--gitee-TerminalBuddy");
    fs::create_dir_all(&project_dir).expect("创建临时项目目录");
    fs::write(project_dir.join(format!("{sid}.jsonl")), sample_transcript_lines()).expect("写入 transcript");

    // 尚未做任何全量扫描，claude_sessions 中不存在该会话：回放应触发单文件补索引。
    let page = get_replay_with(&conn, sid, 0, 100, |c| {
        index_session_in_projects_dir(c, &root, sid)
    })
    .expect("按需补索引后回放成功");
    assert_eq!(page.project_dir, "D:\\gitee\\TerminalBuddy");
    assert_eq!(page.total, 6);

    // 已入索引后再次读取不再调用补索引回调。
    let cached = get_replay_with(&conn, sid, 0, 1, |_| panic!("已入索引不应重复补索引"))
        .expect("已入索引直接回放");
    assert_eq!(cached.total, 6);

    // 不存在的会话仍报原错误，路径穿越参数被拒绝。
    let missing = get_replay_with(&conn, "does-not-exist", 0, 10, |c| {
        index_session_in_projects_dir(c, &root, "does-not-exist")
    });
    assert!(missing.unwrap_err().contains("会话记录不存在"));
    assert!(!index_session_in_projects_dir(&conn, &root, "../outside").unwrap());
    let _ = fs::remove_dir_all(&root);
}
