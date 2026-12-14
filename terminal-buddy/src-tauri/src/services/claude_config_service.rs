//! Claude 项目发现与 frontmatter/路径工具。
//!
//! 项目编码目录 ↔ 真实路径的映射复用一期会话索引（claude_sessions 表：
//! file_path 落在 <projects>/<enc>/ 下、project_dir 是 JSONL 里的真实 cwd）。

use crate::services::DatabaseService;
use rusqlite::OptionalExtension;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeProjectInfo {
    pub dir: String,
    pub label: String,
    pub has_memory: bool,
    pub has_claude_md: bool,
    pub has_dot_claude: bool,
}

/// 简易 frontmatter 解析：只取 type / description 两个字段（够徽章展示用）
pub fn parse_frontmatter(content: &str) -> (Option<String>, Option<String>) {
    let mut lines = content.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    let mut memory_type = None;
    let mut description = None;
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            break;
        }
        let pick = |key: &str| -> Option<String> {
            let rest = trimmed.strip_prefix(key)?.strip_prefix(':')?.trim();
            let unquoted = rest
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .unwrap_or(rest);
            Some(unquoted.trim().to_string()).filter(|value| !value.is_empty())
        };
        if memory_type.is_none() {
            memory_type = pick("type");
        }
        if description.is_none() {
            description = pick("description");
        }
    }
    (memory_type, description)
}

/// 文件名白名单：字母数字 _ - .，防路径穿越
pub fn is_safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 120
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
        && !name.starts_with('.')
        && !name.contains("..")
}

fn claude_projects_root() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|home| home.join(".claude").join("projects"))
        .ok_or_else(|| "无法获取用户主目录".to_string())
}

/// 项目目录的归一化 SQL 表达式。
pub(crate) fn normalized_dir_expr(input: &str) -> String {
    format!("rtrim(replace(lower({}), '\\', '/'), '/')", input)
}

/// `normalized_dir_expr` 的内存版，规则必须保持一致。
pub fn dir_key(path: &str) -> String {
    path.replace('\\', "/").to_lowercase().trim_end_matches('/').to_string()
}

/// 编码目录名 → 真实项目路径（借会话索引；找不到返回 None）
fn encoded_to_real_dir(conn: &rusqlite::Connection, projects_root: &Path, encoded: &str) -> Option<String> {
    let prefix = format!("{}{}", projects_root.join(encoded).to_string_lossy(), std::path::MAIN_SEPARATOR);
    let escaped = prefix.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    conn.query_row(
        "SELECT project_dir FROM claude_sessions WHERE file_path LIKE ?1 ESCAPE '\\' AND project_dir != '' LIMIT 1",
        [format!("{}%", escaped)],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
}

/// 真实项目路径 → memory 目录（借会话索引反查编码目录）
fn memory_dir_of(conn: &rusqlite::Connection, project_dir: &str) -> Option<PathBuf> {
    let file_path: String = conn
        .query_row(
            &format!(
                "SELECT file_path FROM claude_sessions WHERE {indexed} = {wanted} LIMIT 1",
                indexed = normalized_dir_expr("project_dir"),
                wanted = normalized_dir_expr("?1"),
            ),
            [project_dir],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()?;
    let session_file = PathBuf::from(file_path);
    let encoded_dir = session_file.parent()?.to_path_buf();
    let memory = encoded_dir.join("memory");
    memory.is_dir().then_some(memory)
}

/// 已知 Claude 项目列表：会话索引 distinct project_dir ∪ 存在 memory 的编码目录
pub fn list_projects() -> Vec<ClaudeProjectInfo> {
    let conn = match DatabaseService::open() {
        Ok(conn) => conn,
        Err(_) => return Vec::new(),
    };
    let projects_root = match claude_projects_root() {
        Ok(root) => root,
        Err(_) => return Vec::new(),
    };

    let mut dirs: Vec<String> = Vec::new();
    if let Ok(mut statement) = conn.prepare(
        "SELECT DISTINCT project_dir FROM claude_sessions WHERE project_dir != ''",
    ) {
        if let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) {
            for row in rows.flatten() {
                if !dirs.iter().any(|dir| dir.eq_ignore_ascii_case(&row)) {
                    dirs.push(row);
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(&projects_root) {
        for entry in entries.flatten() {
            if !entry.path().join("memory").is_dir() {
                continue;
            }
            let encoded = entry.file_name().to_string_lossy().to_string();
            match encoded_to_real_dir(&conn, &projects_root, &encoded) {
                Some(real) => {
                    if !dirs.iter().any(|dir| dir.eq_ignore_ascii_case(&real)) {
                        dirs.push(real);
                    }
                }
                None => dirs.push(projects_root.join(encoded).to_string_lossy().to_string()),
            }
        }
    }

    let mut result: Vec<ClaudeProjectInfo> = Vec::new();
    for dir in dirs {
        let path = PathBuf::from(&dir);
        let has_memory = memory_dir_of(&conn, &dir)
            .or_else(|| {
                fs::read_dir(&path).ok().and_then(|entries| {
                    entries
                        .flatten()
                        .find(|entry| entry.file_name() == "memory" && entry.path().is_dir())
                        .map(|_| path.join("memory"))
                })
            })
            .is_some();
        result.push(ClaudeProjectInfo {
            label: path
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_else(|| dir.clone()),
            has_claude_md: path.join("CLAUDE.md").is_file(),
            has_dot_claude: path.join(".claude").is_dir(),
            has_memory,
            dir,
        });
    }
    result.sort_by(|a, b| {
        b.has_claude_md
            .cmp(&a.has_claude_md)
            .then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
    });
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn frontmatter_parses_type_and_description() {
        let content = "---\nname: x\ndescription: \"一条记忆\"\nmetadata:\n  type: feedback\n---\n\n正文";
        let (memory_type, description) = parse_frontmatter(content);
        assert_eq!(memory_type.as_deref(), Some("feedback"));
        assert_eq!(description.as_deref(), Some("一条记忆"));
    }

    #[test]
    fn frontmatter_missing_or_unterminated() {
        assert_eq!(parse_frontmatter("无 frontmatter"), (None, None));
        assert_eq!(parse_frontmatter("---\ntype: user"), (Some("user".to_string()), None));
    }

    #[test]
    fn safe_name_rejects_traversal() {
        assert!(is_safe_name("paste-newline-must-be-cr.md"));
        assert!(!is_safe_name("../evil.md"));
        assert!(!is_safe_name("a/b.md"));
        assert!(!is_safe_name(""));
        assert!(!is_safe_name(".hidden"));
    }

    #[test]
    fn memory_dir_sits_beside_session_file() {
        use crate::services::claude_history_service::init_claude_schema;

        let conn = Connection::open_in_memory().expect("打开内存库");
        init_claude_schema(&conn).expect("建表");

        let root =
            std::env::temp_dir().join(format!("tb-claude-memory-{}", uuid::Uuid::new_v4()));
        let encoded_dir = root.join("D--gitee-TerminalBuddy");
        fs::create_dir_all(encoded_dir.join("memory")).expect("创建 memory 目录");
        let session_file = encoded_dir.join("s1.jsonl");
        fs::write(&session_file, "{}\n").expect("写入会话文件");

        conn.execute(
            "INSERT INTO claude_sessions (session_id, project_dir, file_path, file_mtime, file_size, updated_at, indexed_at)
             VALUES ('s1', 'D:\\gitee\\TerminalBuddy', ?1, 0, 0, 0, 0)",
            [session_file.to_string_lossy().as_ref()],
        )
        .expect("插入索引记录");

        let resolved = memory_dir_of(&conn, r"D:\gitee\TerminalBuddy")
            .expect("应解析出 memory 目录");
        assert_eq!(resolved, encoded_dir.join("memory"));
        assert_ne!(resolved, root.join("memory"));

        let _ = fs::remove_dir_all(&root);
    }
}
