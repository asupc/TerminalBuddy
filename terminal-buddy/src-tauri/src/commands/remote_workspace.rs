use crate::services::remote_workspace_service::{
    ConnectRemoteWorkspaceInput, RemoteLoginInput, RemoteWorkspaceService, RemoteWorkspaceState,
};
use crate::runtime::{AppHandle, Emitter, State};

#[tauri::command]
pub fn get_remote_workspace_state(service: State<'_, RemoteWorkspaceService>) -> RemoteWorkspaceState {
    service.state()
}

#[tauri::command]
pub async fn get_remote_workspace_proxy(service: State<'_, RemoteWorkspaceService>) -> Result<String, String> {
    service.start_proxy().await?;
    service.proxy_origin()
}

#[tauri::command]
pub async fn connect_remote_workspace(
    input: ConnectRemoteWorkspaceInput,
    service: State<'_, RemoteWorkspaceService>,
) -> Result<RemoteWorkspaceState, String> {
    service.connect(input).await
}

#[tauri::command]
pub async fn authenticate_remote_workspace(
    input: RemoteLoginInput,
    service: State<'_, RemoteWorkspaceService>,
) -> Result<RemoteWorkspaceState, String> {
    service.authenticate(input).await
}

/// 进入远程工作区并校验令牌；`id` 为空时进入当前选中的连接，否则先切换再校验。
#[tauri::command]
pub async fn activate_remote_workspace(
    id: Option<String>,
    service: State<'_, RemoteWorkspaceService>,
) -> Result<RemoteWorkspaceState, String> {
    service.activate(id).await
}

#[tauri::command]
pub fn set_remote_workspace_active(active: bool, service: State<'_, RemoteWorkspaceService>) -> Result<(), String> {
    service.set_active(active)
}

#[tauri::command]
pub fn disconnect_remote_workspace(service: State<'_, RemoteWorkspaceService>) -> Result<(), String> {
    service.disconnect()
}

/// 从列表删除一个已保存的远程连接。
#[tauri::command]
pub fn remove_remote_workspace_connection(
    id: String,
    service: State<'_, RemoteWorkspaceService>,
) -> Result<RemoteWorkspaceState, String> {
    service.remove(&id)
}

#[tauri::command]
pub fn get_remote_workspace_quick_access_url(service: State<'_, RemoteWorkspaceService>) -> Result<String, String> {
    service.quick_access_url()
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteWorkspaceUploadProgress {
    transfer_id: String,
    total_bytes: u64,
    uploaded_bytes: u64,
}

/// 文件传输全程使用 tokio 异步流，进度事件只在本机窗口发布。
#[tauri::command]
pub async fn upload_remote_workspace_files(
    app: AppHandle,
    paths: Vec<String>,
    transfer_id: Option<String>,
    service: State<'_, RemoteWorkspaceService>,
) -> Result<Vec<String>, String> {
    service.upload(paths, move |total_bytes, uploaded_bytes| {
        if let Some(transfer_id) = &transfer_id {
            let _ = app.emit("remote-workspace-upload-progress", RemoteWorkspaceUploadProgress {
                transfer_id: transfer_id.clone(), total_bytes, uploaded_bytes,
            });
        }
    }).await
}

#[tauri::command]
pub async fn download_remote_workspace_file(
    path: String,
    destination: String,
    service: State<'_, RemoteWorkspaceService>,
) -> Result<(), String> {
    service.download(path, destination).await
}
