//! Claude 默认配置文件管理命令。
//! 业务逻辑在 `services::claude_settings_service`，这里只做参数转接。

use super::claude_task;
use crate::services::claude_settings_service::{
    self, ClaudeSettingsBackup, ClaudeSettingsView, ClaudeSettingsWriteResult,
};

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn read_claude_settings() -> Result<ClaudeSettingsView, String> {
    claude_task(move || claude_settings_service::read_settings()).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn write_claude_settings(
    content: serde_json::Value,
) -> Result<ClaudeSettingsWriteResult, String> {
    claude_task(move || claude_settings_service::write_settings(&content)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_claude_settings_backups() -> Result<Vec<ClaudeSettingsBackup>, String> {
    claude_task(move || claude_settings_service::list_backups()).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn restore_claude_settings_backup(
    id: String,
) -> Result<ClaudeSettingsWriteResult, String> {
    claude_task(move || claude_settings_service::restore_backup(&id)).await
}
