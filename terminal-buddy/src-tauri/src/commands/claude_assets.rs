//! Claude 资产库查询命令（供 Android 端读取 skills / agents / commands 列表）。
//! 业务逻辑在 `services::claude_assets_service`，这里只做参数转接。

use super::claude_task;
use crate::services::claude_assets_service::{self, AssetEntry, ImportableAsset};

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_claude_assets(
    project_dir: Option<String>,
) -> Result<Vec<AssetEntry>, String> {
    claude_task(move || claude_assets_service::list_assets(project_dir.as_deref())).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_importable_claude_assets(
    scope: String,
    project_dir: Option<String>,
) -> Result<Vec<ImportableAsset>, String> {
    claude_task(move || {
        claude_assets_service::list_importable(&scope, project_dir.as_deref())
    })
    .await
}
