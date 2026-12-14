//! 会话历史索引通用存储层：供 Codex / Antigravity 等同构历史表共享
//! Schema 初始化、列表、全文检索、重命名、收藏/归档标记、索引行删除与导出逻辑。

use super::atomic_file::atomic_write;
use super::claude_config_service::normalized_dir_expr;
use super::claude_history_service::render_markdown_for_assistant;
use crate::models::session_history::{SessionHistoryItem, SessionReplayPage, SessionSearchHit};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

pub(crate) struct HistoryTableConfig {
    pub label: &'static str,
    pub sessions_table: &'static str,
    pub meta_table: &'static str,
    pub messages_table: &'static str,
    pub state_table: &'static str,
    pub updated_index: &'static str,
    pub starred_first: bool,
}

fn excerpt_chars(content: &str, max_chars: usize) -> String {
    let trimmed = content.trim();
    let mut chars = trimmed.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

pub(crate) fn snippet(content: &str, query: &str) -> String {
    let lowered = content.to_lowercase();
    let Some(byte) = lowered.find(&query.to_lowercase()) else {
        return excerpt_chars(content, 100);
    };
    // 先按字符计算位置，中文命中不能把 UTF-8 字节偏移当成字符数量。
    let position = lowered[..byte].chars().count();
    let start = position.saturating_sub(24);
    let text: String = content
        .chars()
        .skip(start)
        .take(query.chars().count() + 72)
        .collect();
    format!("{}{}", if start > 0 { "…" } else { "" }, text)
}

impl HistoryTableConfig {
    pub fn init_schema(&self, conn: &Connection) -> Result<(), String> {
        let sql = format!(
            "CREATE TABLE IF NOT EXISTS {sessions} (
                session_id TEXT PRIMARY KEY,
                file_path TEXT NOT NULL,
                file_mtime INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                project_dir TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                item_json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS {meta} (
                session_id TEXT PRIMARY KEY,
                custom_title TEXT,
                starred INTEGER NOT NULL DEFAULT 0,
                archived INTEGER,
                auto_archive_mark INTEGER
             );
             CREATE TABLE IF NOT EXISTS {messages} (
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                content TEXT NOT NULL,
                timestamp INTEGER,
                PRIMARY KEY (session_id, seq)
             );
             CREATE TABLE IF NOT EXISTS {state} (
                key TEXT PRIMARY KEY,
                value INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS {idx} ON {sessions} (updated_at DESC);",
            sessions = self.sessions_table,
            meta = self.meta_table,
            messages = self.messages_table,
            state = self.state_table,
            idx = self.updated_index,
        );
        conn.execute_batch(&sql)
            .map_err(|error| format!("创建 {} 历史索引失败: {error}", self.label))
    }

    pub fn read_item(
        &self,
        row: &rusqlite::Row<'_>,
        fallback_titles: Option<&HashMap<String, String>>,
    ) -> rusqlite::Result<SessionHistoryItem> {
        let json: String = row.get(0)?;
        let mut item: SessionHistoryItem = serde_json::from_str(&json).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?;
        item.custom_title = row.get(1)?;
        item.starred = row.get::<_, i64>(2)? != 0;
        item.archived = row.get::<_, Option<bool>>(3)?.unwrap_or(item.archived);
        let custom = item
            .custom_title
            .as_ref()
            .filter(|t| !t.trim().is_empty());
        if let Some(title) = custom.or_else(|| fallback_titles.and_then(|m| m.get(&item.session_id)))
        {
            item.title = title.clone();
        }
        Ok(item)
    }

    pub fn list(
        &self,
        conn: &Connection,
        fallback_titles: Option<&HashMap<String, String>>,
        include_archived: bool,
        project_dir: Option<&str>,
    ) -> Result<Vec<SessionHistoryItem>, String> {
        let order_by = if self.starred_first {
            "COALESCE(m.starred, 0) DESC, s.updated_at DESC"
        } else {
            "s.updated_at DESC"
        };
        let sql = format!(
            "SELECT s.item_json, m.custom_title, COALESCE(m.starred, 0), m.archived
             FROM {sessions} s
             LEFT JOIN {meta} m ON m.session_id = s.session_id
             WHERE (?1 IS NULL OR {indexed} = {wanted} OR substr({indexed}, 1, length({wanted}) + 1) = {wanted} || '/')
             ORDER BY {order_by}",
            sessions = self.sessions_table,
            meta = self.meta_table,
            indexed = normalized_dir_expr("s.project_dir"),
            wanted = normalized_dir_expr("?1"),
            order_by = order_by,
        );
        let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([project_dir], |row| self.read_item(row, fallback_titles))
            .map_err(|error| error.to_string())?;
        let mut result = Vec::new();
        for item in rows {
            let item = item.map_err(|error| format!("读取 {} 会话失败: {error}", self.label))?;
            if include_archived || !item.archived {
                result.push(item);
            }
        }
        Ok(result)
    }

    pub fn search(
        &self,
        conn: &Connection,
        fallback_titles: Option<&HashMap<String, String>>,
        query: &str,
        project_dir: Option<&str>,
    ) -> Result<Vec<SessionSearchHit>, String> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let pattern = format!(
            "%{}%",
            query
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        let sql = format!(
            "SELECT s.item_json, m.custom_title, COALESCE(m.starred, 0), m.archived, msg.seq, msg.content, msg.timestamp
             FROM {messages} msg
             JOIN {sessions} s ON s.session_id = msg.session_id
             LEFT JOIN {meta} m ON m.session_id = s.session_id
             WHERE msg.content LIKE ?1 ESCAPE '\\'
               AND (?2 IS NULL OR {indexed} = {wanted} OR substr({indexed}, 1, length({wanted}) + 1) = {wanted} || '/')
             ORDER BY s.updated_at DESC, msg.seq LIMIT 100",
            messages = self.messages_table,
            sessions = self.sessions_table,
            meta = self.meta_table,
            indexed = normalized_dir_expr("s.project_dir"),
            wanted = normalized_dir_expr("?2"),
        );
        let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![pattern, project_dir], |row| {
                let item = self.read_item(row, fallback_titles)?;
                let content: String = row.get(5)?;
                Ok(SessionSearchHit {
                    session_id: item.session_id,
                    title: item.title,
                    project_dir: item.project_dir,
                    snippet: snippet(&content, query),
                    seq: row.get(4)?,
                    timestamp: row.get(6)?,
                    updated_at: item.updated_at,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("搜索 {} 会话失败: {error}", self.label))
    }

    pub fn get_item(
        &self,
        conn: &Connection,
        fallback_titles: Option<&HashMap<String, String>>,
        session_id: &str,
    ) -> Result<SessionHistoryItem, String> {
        let sql = format!(
            "SELECT s.item_json, m.custom_title, COALESCE(m.starred, 0), m.archived
             FROM {sessions} s
             LEFT JOIN {meta} m ON m.session_id = s.session_id
             WHERE s.session_id = ?1",
            sessions = self.sessions_table,
            meta = self.meta_table,
        );
        conn.query_row(&sql, [session_id], |row| {
            self.read_item(row, fallback_titles)
        })
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("{} 会话记录不存在（可能已被删除）", self.label))
    }

    pub fn rename(&self, conn: &Connection, session_id: &str, title: &str) -> Result<(), String> {
        self.get_item(conn, None, session_id)?;
        let title = title.trim();
        let sql = format!(
            "INSERT INTO {meta} (session_id, custom_title) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET custom_title = excluded.custom_title",
            meta = self.meta_table,
        );
        conn.execute(
            &sql,
            params![
                session_id,
                if title.is_empty() { None } else { Some(title) }
            ],
        )
        .map(|_| ())
        .map_err(|error| format!("重命名 {} 会话失败: {error}", self.label))
    }

    pub fn set_flags(
        &self,
        conn: &Connection,
        session_id: &str,
        starred: Option<bool>,
        archived: Option<bool>,
    ) -> Result<(), String> {
        self.get_item(conn, None, session_id)?;
        let sql = format!(
            "INSERT INTO {meta} (session_id, starred, archived) VALUES (?1, COALESCE(?2, 0), ?3)
             ON CONFLICT(session_id) DO UPDATE SET
             starred = COALESCE(?2, {meta}.starred),
             archived = COALESCE(?3, {meta}.archived)",
            meta = self.meta_table,
        );
        conn.execute(&sql, params![session_id, starred, archived])
            .map(|_| ())
            .map_err(|error| format!("更新 {} 会话标记失败: {error}", self.label))?;
        // 手动取消归档时同步记下当前版本，避免下一轮自动归档立刻把同一版本又归档回去。
        if archived == Some(false) {
            let mark_sql = format!(
                "UPDATE {meta}
                 SET auto_archive_mark = COALESCE(
                     (SELECT updated_at FROM {sessions} WHERE session_id = ?1),
                     auto_archive_mark)
                 WHERE session_id = ?1",
                meta = self.meta_table,
                sessions = self.sessions_table,
            );
            conn.execute(&mark_sql, [session_id])
                .map_err(|error| format!("更新 {} 自动归档标记失败: {error}", self.label))?;
        }
        Ok(())
    }

    pub fn delete_rows(
        &self,
        conn: &Connection,
        session_id: &str,
        metadata: bool,
    ) -> Result<(), String> {
        conn.execute(
            &format!(
                "DELETE FROM {} WHERE session_id = ?1",
                self.messages_table
            ),
            [session_id],
        )
        .map_err(|error| error.to_string())?;
        conn.execute(
            &format!(
                "DELETE FROM {} WHERE session_id = ?1",
                self.sessions_table
            ),
            [session_id],
        )
        .map_err(|error| error.to_string())?;
        if metadata {
            conn.execute(
                &format!("DELETE FROM {} WHERE session_id = ?1", self.meta_table),
                [session_id],
            )
            .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub fn export<F>(
        &self,
        item: &SessionHistoryItem,
        format: &str,
        dest_path: &str,
        load_replay: F,
    ) -> Result<(), String>
    where
        F: FnOnce() -> Result<SessionReplayPage, String>,
    {
        if Path::new(dest_path)
            .canonicalize()
            .ok()
            .is_some_and(|dest| Some(dest) == Path::new(&item.file_path).canonicalize().ok())
        {
            return Err("导出路径不能与原始会话文件相同".to_string());
        }
        match format {
            "jsonl" => {
                let bytes = fs::read(&item.file_path)
                    .map_err(|error| format!("读取 {} 会话失败: {error}", self.label))?;
                atomic_write(Path::new(dest_path), &bytes)
                    .map_err(|error| format!("导出 {} 会话失败: {error}", self.label))
            }
            "markdown" => {
                let page = load_replay()?;
                let content = render_markdown_for_assistant(
                    &page.title,
                    &page.project_dir,
                    page.model.as_deref(),
                    page.total as usize,
                    &page.messages,
                    self.label,
                );
                atomic_write(Path::new(dest_path), content.as_bytes())
                    .map_err(|error| format!("导出 {} 会话失败: {error}", self.label))
            }
            _ => Err("不支持的导出格式".to_string()),
        }
    }
}
