#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn start_terminal(
    profile_id: String,
    display_name: Option<String>,
    extra_startup_params: Option<String>,
    extra_startup_mode: Option<String>,
    initial_rows: u16,
    initial_cols: u16,
    startup_path: Option<String>,
    // 恢复历史会话时置 true：命令不带模型引用也能拿到 hooks 临时 settings。
    inject_claude_hooks: Option<bool>,
    app: AppHandle,
    terminal_service: State<'_, TerminalService>,
) -> Result<String, String> {
    let terminal_service = terminal_service.inner().clone();
    crate::runtime::async_runtime::spawn_blocking(move || {
        terminal_service.create_terminal(
            &profile_id,
            display_name.as_deref(),
            extra_startup_params.as_deref(),
            extra_startup_mode.as_deref(),
            initial_rows,
            initial_cols,
            startup_path.as_deref(),
            inject_claude_hooks.unwrap_or(false),
            app,
            TerminalOwner::Pc,
            TerminalCreator::Desktop,
        )
    })
    .await
    .map_err(|error| format!("终端后台启动失败：{}", error))?
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn update_terminal_display_name(
    id: String,
    display_name: String,
    terminal_service: State<TerminalService>,
) -> Result<(), String> {
    terminal_service.update_terminal_display_name(&id, &display_name, TerminalActor::Pc)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn write_to_terminal(
    id: String,
    data: String,
    terminal_service: State<TerminalService>,
) -> Result<(), String> {
    terminal_service.write_to_terminal(&id, &data, TerminalActor::Pc)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn resize_terminal(
    id: String,
    rows: u16,
    cols: u16,
    terminal_service: State<TerminalService>,
) -> Result<(), String> {
    // 是否接管由手机连接控制，普通网页查看不能阻止桌面调整尺寸。
    terminal_service.resize_terminal(&id, rows, cols, true, TerminalActor::Pc)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn acknowledge_terminal_output(
    id: String,
    char_count: u32,
    app: AppHandle,
    terminal_service: State<TerminalService>,
) -> Result<(), String> {
    terminal_service.acknowledge_terminal_output(&app, &id, char_count, TerminalActor::Pc)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_terminal_loading_mode(
    id: String,
    terminal_service: State<TerminalService>,
) -> Result<String, String> {
    terminal_service
        .terminal_loading_mode(&id, TerminalActor::Pc)
        .map(str::to_string)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn close_terminal(
    id: String,
    app: AppHandle,
    terminal_service: State<TerminalService>,
) -> Result<(), String> {
    match terminal_service.close_terminal(
        &app,
        &id,
        TerminalActor::Pc,
        TerminalCloseReason::DesktopClose,
    ) {
        // 关闭幂等：终端可能刚好自然退出，桌面端不需要看到错误。
        Ok(()) | Err(TerminalAccessError::NotFound) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn report_session_directory(
    id: String,
    directory: String,
    app: AppHandle,
    terminal_service: State<TerminalService>,
) -> Result<(), String> {
    terminal_service.set_session_directory(&app, &id, &directory, TerminalActor::Pc)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn drain_terminal_output(
    id: String,
    terminal_service: State<TerminalService>,
) -> Result<String, String> {
    terminal_service.drain_terminal_output(&id, TerminalActor::Pc)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn peek_terminal_output(
    id: String,
    terminal_service: State<TerminalService>,
) -> Result<String, String> {
    terminal_service.peek_terminal_output(&id, TerminalActor::Pc)
}

/// 列出桌面端可见的存活终端（含 profile 元数据）。非共享模式下也能只读看到
/// Web 端创建的终端，写操作由 `authorize` 单独拦截。
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn list_terminals(
    terminal_service: State<TerminalService>,
) -> Result<Vec<TerminalInfo>, String> {
    Ok(terminal_service.list_terminals_info_for(TerminalActor::Pc))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn start_blank_terminal(
    terminal_type: String,
    display_name: Option<String>,
    initial_rows: u16,
    initial_cols: u16,
    startup_path: Option<String>,
    initial_command: Option<String>,
    // 项目启动的空白终端需要把项目名写入后端分组，容器重启恢复后
    // 手机端 `GET /terminals` 才能继续按项目分组展示。
    group_override: Option<String>,
    // 恢复历史会话时置 true：命令不带模型引用也能拿到 hooks 临时 settings。
    inject_claude_hooks: Option<bool>,
    app: AppHandle,
    terminal_service: State<'_, TerminalService>,
) -> Result<String, String> {
    let terminal_service = terminal_service.inner().clone();
    crate::runtime::async_runtime::spawn_blocking(move || {
        terminal_service.create_blank_terminal(
            &terminal_type,
            display_name.as_deref(),
            group_override.as_deref(),
            initial_rows,
            initial_cols,
            startup_path.as_deref(),
            initial_command.as_deref(),
            inject_claude_hooks.unwrap_or(false),
            app,
            TerminalOwner::Pc,
            TerminalCreator::Desktop,
        )
    })
    .await
    .map_err(|error| format!("终端后台启动失败：{}", error))?
}


#[cfg(test)]
mod replay_tests {
    use super::*;

    #[test]
    fn history_preserves_grid_changes_and_coalesces_adjacent_output() {
        let mut buffer = TerminalOutputBuffer::new(30, 120);
        buffer.push(Arc::from("wide "));
        buffer.push(Arc::from("screen"));
        buffer.rows = 35;
        buffer.cols = 45;
        buffer.push(Arc::from("phone"));
        buffer.rows = 30;
        buffer.cols = 120;
        buffer.push(Arc::from("desktop again"));
        let frames = buffer.replay_frames();
        assert_eq!(frames.len(), 3);
        assert_eq!((&*frames[0].data, frames[0].rows, frames[0].cols), ("wide screen", 30, 120));
        assert_eq!((&*frames[1].data, frames[1].rows, frames[1].cols), ("phone", 35, 45));
        assert_eq!((&*frames[2].data, frames[2].rows, frames[2].cols), ("desktop again", 30, 120));
        // 旧协议和桌面端依旧得到原始输出，快照不受后续追加影响。
        assert_eq!(buffer.snapshot_and_attach(), "wide screenphonedesktop again");
        buffer.push(Arc::from("new output"));
        assert_eq!(frames[2].data, "desktop again");
    }

    #[test]
    fn bounded_history_retains_dimensions_of_remaining_chunks() {
        let mut buffer = TerminalOutputBuffer::new(30, 120);
        buffer.push(Arc::from("old wide screen"));
        buffer.rows = 35;
        buffer.cols = 45;
        for _ in 0..TERMINAL_OUTPUT_BUFFER_MAX_CHUNKS {
            buffer.push(Arc::from("x"));
        }
        let frames = buffer.replay_frames();
        assert_eq!(frames.len(), 1);
        assert_eq!((frames[0].rows, frames[0].cols), (35, 45));
        assert_eq!(frames[0].data.len(), TERMINAL_OUTPUT_BUFFER_MAX_CHUNKS);
        assert_eq!(buffer.bytes, TERMINAL_OUTPUT_BUFFER_MAX_CHUNKS);
    }
}

#[cfg(test)]
mod size_clamp_tests {
    use super::resolve_terminal_size;

    #[test]
    fn zero_uses_defaults_and_large_values_are_clamped() {
        assert_eq!(resolve_terminal_size(0, 0), (24, 80));
        assert_eq!(resolve_terminal_size(65535, 65535), (500, 500));
        assert_eq!(resolve_terminal_size(30, 100), (30, 100));
    }
}

#[cfg(test)]
mod default_cwd_tests {
    use super::default_terminal_cwd;

    /// Windows 桌面端必须给 PTY 一个显式主目录，避免继承启动方的 `C:\Windows`；
    /// 非 Windows 服务端保留进程工作目录（Docker 的 `/workspace`）。
    #[test]
    fn default_cwd_matches_platform_policy() {
        let cwd = default_terminal_cwd();
        #[cfg(not(windows))]
        assert!(cwd.is_none());
        #[cfg(windows)]
        if let Some(path) = cwd {
            assert!(path.is_dir(), "默认工作目录必须是可访问的目录");
        }
    }
}

#[cfg(test)]
mod output_flow_tests {
    use super::{
        OutputFlowControl, TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS,
        TERMINAL_DESKTOP_INFLIGHT_RESUME_CHARS,
    };
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};

    fn outstanding(flow: &OutputFlowControl) -> usize {
        flow.state.lock().unwrap().outstanding
    }

    /// 回执把在途字符降到低水位后，阻塞中的转发线程必须立刻被唤醒。
    #[test]
    fn acknowledge_releases_blocked_forwarder() {
        let flow = Arc::new(OutputFlowControl::new());
        assert!(flow.try_acquire_for_emit_with_timeout(
            TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1,
            Duration::from_millis(20),
        ));
        let waiter = {
            let flow = flow.clone();
            thread::spawn(move || flow.try_acquire_for_emit_with_timeout(64, Duration::from_secs(2)))
        };
        thread::sleep(Duration::from_millis(30));
        let started = Instant::now();
        assert!(!flow.acknowledge(TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1));
        assert!(waiter.join().unwrap());
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(outstanding(&flow), 64);
    }

    /// teardown 关闭流控后不能还让转发线程等满超时。
    #[test]
    fn close_releases_blocked_forwarder() {
        let flow = Arc::new(OutputFlowControl::new());
        assert!(flow.try_acquire_for_emit_with_timeout(
            TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1,
            Duration::from_millis(20),
        ));
        let waiter = {
            let flow = flow.clone();
            thread::spawn(move || flow.try_acquire_for_emit_with_timeout(64, Duration::from_secs(2)))
        };
        thread::sleep(Duration::from_millis(30));
        let started = Instant::now();
        flow.close();
        assert!(!waiter.join().unwrap());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    /// 重复回执或回执大于在途数时不能下溢成巨大值，否则流控会永久失效。
    #[test]
    fn acknowledge_saturates_at_zero() {
        let flow = OutputFlowControl::new();
        assert!(flow.try_acquire_for_emit_with_timeout(5, Duration::from_millis(20)));
        assert!(!flow.acknowledge(100));
        assert_eq!(outstanding(&flow), 0);
        assert!(flow.try_acquire_for_emit_with_timeout(
            TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS,
            Duration::from_millis(20),
        ));
        assert_eq!(outstanding(&flow), TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS);
        assert!(flow.try_acquire_for_emit_with_timeout(1, Duration::from_millis(20)));
        assert!(!flow.try_acquire_for_emit_with_timeout(1, Duration::from_millis(20)));
        assert!(flow.acknowledge(TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS));
        assert!(flow.try_acquire_for_emit_with_timeout(1, Duration::from_millis(20)));
    }

    /// 超时后标记 missed_output，后续仍饱和时立即跳过避免重复等 2s；
    /// 直到回执降回低水位才精确触发一次 resync。
    #[test]
    fn timeout_marks_missed_output_avoids_repeated_waits_and_triggers_resync_once() {
        let flow = OutputFlowControl::new();
        assert!(flow.try_acquire_for_emit_with_timeout(
            TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1,
            Duration::from_millis(20),
        ));
        assert!(!flow.try_acquire_for_emit_with_timeout(100, Duration::from_millis(30)));

        let started = Instant::now();
        assert!(!flow.try_acquire_for_emit_with_timeout(100, Duration::from_secs(2)));
        assert!(started.elapsed() < Duration::from_millis(500));

        let partial = TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS - TERMINAL_DESKTOP_INFLIGHT_RESUME_CHARS;
        assert!(!flow.acknowledge(partial));
        assert!(flow.acknowledge(10));
        assert!(!flow.acknowledge(10));
        assert!(flow.try_acquire_for_emit_with_timeout(100, Duration::from_millis(20)));
    }

    /// drain_terminal_output 重置流控后必须清除饱和态并唤醒等待者。
    #[test]
    fn reset_clears_saturation_and_wakes_waiter() {
        let flow = Arc::new(OutputFlowControl::new());
        assert!(flow.try_acquire_for_emit_with_timeout(
            TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1,
            Duration::from_millis(20),
        ));
        let waiter = {
            let flow = flow.clone();
            thread::spawn(move || flow.try_acquire_for_emit_with_timeout(128, Duration::from_secs(2)))
        };
        thread::sleep(Duration::from_millis(30));
        let started = Instant::now();
        flow.reset();
        assert!(waiter.join().unwrap());
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(outstanding(&flow), 128);
    }

    /// app.emit 失败时 release 回退在途数但不误清空 missed_output 标记。
    #[test]
    fn release_on_emit_error_does_not_trigger_resync() {
        let flow = OutputFlowControl::new();
        assert!(flow.try_acquire_for_emit_with_timeout(
            TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1,
            Duration::from_millis(20),
        ));
        assert!(!flow.try_acquire_for_emit_with_timeout(100, Duration::from_millis(10)));
        flow.release(TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS + 1);
        assert_eq!(outstanding(&flow), 0);
        assert!(flow.acknowledge(0));
        assert!(!flow.acknowledge(0));
    }
}
