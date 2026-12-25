use super::*;
use serde_json::json;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir()
            .join(format!("tb-agy-history-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn write_transcript(&self, id: &str, user_text: &str, assistant_text: &str) -> PathBuf {
        let path = self
            .0
            .join("brain")
            .join(id)
            .join(".system_generated")
            .join("logs")
            .join("transcript_full.jsonl");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let lines = [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "created_at": "2026-11-18T04:00:00Z",
                "content": format!("<USER_REQUEST>\n{user_text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>"),
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-11-18T04:00:10Z",
                "model": "gemini-3-pro-high",
                "input_tokens": 100,
                "output_tokens": 40,
                "content": assistant_text,
            }),
        ];
        fs::write(
            &path,
            lines
                .into_iter()
                .map(|l| l.to_string())
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        path
    }

    fn create_summaries_db(&self, rows: &[(&str, &str, &str, &str, i64)]) {
        let db_path = self.0.join("conversation_summaries.db");
        let conn = Connection::open(db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                last_modified_time TEXT NOT NULL DEFAULT '',
                workspace_uris TEXT NOT NULL DEFAULT '[]',
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        for (id, title, uris, parent, depth) in rows {
            conn.execute(
                "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth)
                 VALUES (?1, ?2, '2026-11-18 04:05:00+00:00', ?3, ?4, ?5)",
                params![id, title, uris, parent, depth],
            )
            .unwrap();
        }
    }

    fn connection(&self) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        init_antigravity_schema(&conn).unwrap();
        conn
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn converts_workspace_uris_to_local_paths() {
    let win = workspace_uri_to_path("file:///d%3A/terminal-buddy");
    let win_plain = workspace_uri_to_path("file:///D:/repo%20name/");
    let unix = workspace_uri_to_path("file:///home/user/my%20app/");
    if cfg!(windows) {
        assert_eq!(win.as_deref(), Some(r"D:\terminal-buddy"));
        assert_eq!(win_plain.as_deref(), Some(r"D:\repo name"));
    } else {
        assert_eq!(win.as_deref(), Some("D:/terminal-buddy"));
        assert_eq!(win_plain.as_deref(), Some("D:/repo name"));
    }
    assert_eq!(unix.as_deref(), Some("/home/user/my app"));
    assert_eq!(workspace_uri_to_path("https://example.com"), None);
}

#[test]
fn indexes_top_level_filters_subagents_searches_replays_exports_and_deletes_to_trash() {
    let fixture = Fixture::new();
    let mut conn = fixture.connection();

    let main_id = "11111111-1111-4111-8111-111111111111";
    let sub_id = "22222222-2222-4222-8222-222222222222";
    fixture.write_transcript(main_id, "如何优化终端渲染", "使用 WebGL 渲染器。");
    fixture.write_transcript(sub_id, "子代理内部任务", "子代理输出");

    let uri = if cfg!(windows) {
        r#"["file:///d%3A/terminal-buddy"]"#
    } else {
        r#"["file:///home/user/terminal-buddy"]"#
    };
    let expected_dir = if cfg!(windows) {
        r"D:\terminal-buddy"
    } else {
        "/home/user/terminal-buddy"
    };

    fixture.create_summaries_db(&[
        (main_id, "终端渲染优化", uri, "", 0),
        (sub_id, "子代理", uri, main_id, 1),
    ]);

    let scan = scan_root(&conn, &fixture.0, 20).unwrap();
    assert_eq!(scan.scanned, 1);
    assert_eq!(scan.updated, 1);

    let items = list_in(&conn, false, Some(expected_dir)).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].session_id, main_id);
    assert_eq!(items[0].title, "终端渲染优化");
    assert_eq!(items[0].project_dir, expected_dir);

    // 重命名 + 搜索 + 回放 + 星标/归档
    rename_in(&conn, main_id, "自定义标题").unwrap();
    let hits = search_in(&conn, "WebGL", Some(expected_dir)).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].title, "自定义标题");
    assert_eq!(hits[0].seq, 1);

    let replay = get_replay_in(&conn, main_id, 0, 50).unwrap();
    assert_eq!(replay.title, "自定义标题");
    assert_eq!(replay.messages.len(), 2);

    set_flags_in(&conn, main_id, Some(true), Some(true)).unwrap();
    assert_eq!(list_in(&conn, false, None).unwrap().len(), 0);
    let with_archived = list_in(&conn, true, None).unwrap();
    assert_eq!(with_archived.len(), 1);
    assert!(with_archived[0].starred);

    // 导出 Markdown 与 JSONL
    let md_dest = fixture.0.join("export.md");
    export_in(&conn, main_id, "markdown", md_dest.to_str().unwrap()).unwrap();
    let md_text = fs::read_to_string(&md_dest).unwrap();
    assert!(md_text.contains("## Antigravity"));
    assert!(md_text.contains("自定义标题"));

    let jsonl_dest = fixture.0.join("export.jsonl");
    export_in(&conn, main_id, "jsonl", jsonl_dest.to_str().unwrap()).unwrap();
    assert!(jsonl_dest.is_file());

    // 删除：移入回收目录并清库，不触碰 conversation_summaries.db
    let trash = fixture.0.join("Trash");
    delete_in(&mut conn, &fixture.0, &trash, &[main_id.to_string()]).unwrap();
    assert_eq!(list_in(&conn, true, None).unwrap().len(), 0);
    assert!(trash.exists());
    assert_eq!(fs::read_dir(&trash).unwrap().count(), 1);
    assert!(fixture.0.join("conversation_summaries.db").is_file());
}

#[test]
fn workspace_uri_to_path_handles_non_ascii_without_panicking() {
    assert_eq!(workspace_uri_to_path("中文项目名"), None);
    assert_eq!(workspace_uri_to_path("普通文本12345"), None);
    assert!(workspace_uri_to_path("file:///tmp/%E4%B8%AD%E6%96%87").is_some());
}


#[test]
fn get_replay_indexes_unindexed_conversation_on_demand() {
    let fixture = Fixture::new();
    let conn = fixture.connection();
    let id = "conv-lazy-1";
    fixture.write_transcript(id, "接管到终端", "已在终端接管");
    fixture.create_summaries_db(&[(id, "终端接管会话", r#"["file:///d:/proj"]"#, "", 0)]);
    let roots = [fixture.0.clone()];

    let page = get_replay_in_with(&conn, id, 0, 10, |c| index_session_in_roots(c, &roots, id))
        .expect("未全量扫描时按需补索引并回放成功");
    assert_eq!(page.project_dir, r"D:\proj");
    assert_eq!(page.title, "终端接管会话");

    let cached = get_replay_in_with(&conn, id, 0, 1, |_| panic!("不应重复补索引"))
        .expect("已入索引直接回放");
    assert_eq!(cached.total, page.total);

    let missing = get_replay_in_with(&conn, "missing-conv", 0, 1, |c| index_session_in_roots(c, &roots, "missing-conv"));
    assert!(missing.unwrap_err().contains("会话记录不存在"));
    assert!(!index_session_in_roots(&conn, &roots, ".hidden").unwrap());
}
