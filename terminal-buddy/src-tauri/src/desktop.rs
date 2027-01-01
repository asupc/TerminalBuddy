
// Tauri 命令同时导出函数与注册宏，迁移到子模块后需要一并引入。
use crate::web::handlers::claude_hook_handler::*;
use crate::commands::{self, *};
use crate::models::{CloseBehavior, LaunchWindowMode};
use crate::services::{SettingsService, WebServiceState};
use std::fs::OpenOptions;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Instant;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::Emitter;
use tauri::Manager;

#[cfg(windows)]
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    CallWindowProcW, DefWindowProcW, GetWindowLongPtrW, SetWindowLongPtrW, GWLP_WNDPROC,
    WM_ENDSESSION, WM_QUERYENDSESSION, WNDPROC,
};

pub use crate::hook_client::{is_claude_hook_client_process, run_claude_hook_client};

/// 进程启动时间锚点；全链路启动日志统一以此为 0 点。
static BOOT_START: OnceLock<Instant> = OnceLock::new();
static MAIN_WINDOW_REVEALED: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
static MAIN_WINDOW_PROC: OnceLock<WNDPROC> = OnceLock::new();

fn boot_ms() -> u128 {
    BOOT_START
        .get()
        .map(|b| b.elapsed().as_millis())
        .unwrap_or(0)
}

/// 启动日志：同时输出到 stderr 和临时文件（temp_dir/terminalbuddy_boot.log），
/// 便于自动化启动后读取分析（不依赖终端重定向，dev/release 均生效）。
pub(crate) fn boot_log(msg: impl AsRef<str>) {
    let line = format!("[boot] rust+{}ms {}", boot_ms(), msg.as_ref());
    eprintln!("{}", line);
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("terminalbuddy_boot.log"))
    {
        let _ = writeln!(f, "{}", line);
    }
}

/// 前端通过 invoke 调用，把 JS 侧启动日志转发过来（与 Rust 日志并排写入同一文件，统一时间线）。
#[tauri::command]
fn log_boot(msg: String, ts: Option<f64>) {
    let js_ms = ts
        .map(|t| format!("{:.0}ms", t))
        .unwrap_or_else(|| "-".to_string());
    boot_log(format!("js+{} {}", js_ms, msg));
}

fn prepare_startup_window(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        boot_log("main window not found while preparing startup window");
        return;
    };

    let settings = SettingsService::get_settings();
    match settings.launch_window_mode {
        LaunchWindowMode::Windowed => {
            if let Err(e) = window.set_fullscreen(false) {
                boot_log(format!("set fullscreen false failed: {}", e));
            }
            if let Err(e) = window.unmaximize() {
                boot_log(format!("unmaximize failed: {}", e));
            }
            if let Err(e) = window.center() {
                boot_log(format!("center window failed: {}", e));
            }
            boot_log("startup window mode applied: windowed");
        }
        LaunchWindowMode::Maximized => {
            if let Err(e) = window.maximize() {
                boot_log(format!("maximize failed: {}", e));
            }
            boot_log("startup window mode applied: maximized");
        }
    }
}

/// 关闭 WebView2 的浏览器级快捷键与手势：F5 / Ctrl+R 刷新、Ctrl+F 查找栏、Ctrl+P 打印、
/// Ctrl±缩放、F12 / Ctrl+Shift+C DevTools、前进后退滑动等。
///
/// 刷新会重建整个前端页面，所有终端会话与未保存状态都会丢失，因此必须在 WebView2 层关掉；
/// 应用自身的快捷键（services/hotkeys.ts）由页面自行分发，不受该设置影响。
/// 微软文档指出该设置在「下一次导航后」生效，故前端另有 browserKeys.ts 做同页兜底拦截。
#[cfg(windows)]
fn disable_webview_browser_keys(app: &tauri::App) {
    #[cfg(not(debug_assertions))]
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings6;
    use windows::core::Interface;

    for (label, webview) in app.webview_windows() {
        let applied = webview.with_webview(|platform| {
            // SAFETY: controller 由 tauri 在 UI 线程交出，此处仅读写 WebView2 自身的设置项，
            // 不持有跨线程引用，也不释放任何对象。
            unsafe {
                let Ok(core) = platform.controller().CoreWebView2() else {
                    return;
                };
                let Ok(settings) = core.Settings() else {
                    return;
                };
                // Ctrl+滚轮 / 触控板捏合缩放
                let _ = settings.SetIsZoomControlEnabled(false);
                // DevTools（F12 / Ctrl+Shift+I）开发期还要用，故加速键只在发布版关闭；
                // 开发版的刷新键由前端 browserKeys.ts 拦截。
                #[cfg(not(debug_assertions))]
                if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                    let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
                }
                if let Ok(s6) = settings.cast::<ICoreWebView2Settings6>() {
                    let _ = s6.SetIsSwipeNavigationEnabled(false);
                }
            }
        });
        match applied {
            Ok(()) => boot_log(format!("webview browser keys disabled: {}", label)),
            Err(e) => boot_log(format!(
                "disable webview browser keys failed ({}): {}",
                label, e
            )),
        }
    }
}

/// WebView2 后台休眠代次与状态：隐藏到托盘或最小化超过 15 秒后自动挂起渲染进程并切至低内存目标，
/// 恢复窗口时立即唤醒，不影响 Rust 后端的终端 PTY、AI 会话与 HTTP 服务。
static WEBVIEW_SUSPEND_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static WEBVIEW_SUSPENDED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
fn suspend_main_webview(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, ICoreWebView2_3,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    };
    use windows::core::Interface;

    let result = window.with_webview(|platform| unsafe {
        let controller = platform.controller();
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
            // WebView2 要求先设为不可见再 TrySuspend，否则返回 E_INVALIDARG。
            let _ = controller.SetIsVisible(false);
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let _ = core3.TrySuspend(None);
            }
        }
    });
    if result.is_ok() {
        WEBVIEW_SUSPENDED.store(true, Ordering::Release);
        boot_log("main webview suspended for background memory saving");
    }
}

#[cfg(not(windows))]
fn suspend_main_webview(_window: &tauri::WebviewWindow) {}

#[cfg(windows)]
fn resume_main_webview(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, ICoreWebView2_3,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;

    let _ = window.with_webview(|platform| unsafe {
        let controller = platform.controller();
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let _ = core3.Resume();
            }
            let _ = controller.SetIsVisible(true);
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
        }
    });
    boot_log("main webview resumed");
}

#[cfg(not(windows))]
fn resume_main_webview(_window: &tauri::WebviewWindow) {}

fn cancel_and_resume_webview(window: &tauri::WebviewWindow) {
    WEBVIEW_SUSPEND_EPOCH.fetch_add(1, Ordering::AcqRel);
    if WEBVIEW_SUSPENDED.swap(false, Ordering::AcqRel) {
        resume_main_webview(window);
    }
}

fn schedule_webview_suspend(window: tauri::WebviewWindow) {
    let epoch = WEBVIEW_SUSPEND_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(15));
        if WEBVIEW_SUSPEND_EPOCH.load(Ordering::Acquire) != epoch {
            return;
        }
        let hidden = !window.is_visible().unwrap_or(true);
        let minimized = window.is_minimized().unwrap_or(false);
        if hidden || minimized {
            suspend_main_webview(&window);
        }
    });
}

/// 展示主窗口：取消最小化 + 显示 + 聚焦（托盘/单实例/默认终端 handoff 共用）。
pub(crate) fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        cancel_and_resume_webview(&window);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn reveal_main_window(webview: &tauri::Webview) {
    if MAIN_WINDOW_REVEALED
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let window = webview.window();
    if let Err(e) = window.show() {
        MAIN_WINDOW_REVEALED.store(false, Ordering::Release);
        boot_log(format!("show window after page load failed: {}", e));
        return;
    }
    if let Err(e) = window.set_focus() {
        boot_log(format!("focus window after page load failed: {}", e));
    }
    boot_log("main window revealed after page load");
}

#[cfg(windows)]
unsafe extern "system" fn main_window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_QUERYENDSESSION {
        commands::git::stop_git_commands();
    } else if message == WM_ENDSESSION {
        if wparam.0 == 0 {
            commands::git::resume_git_commands();
        } else {
            commands::git::stop_git_commands();
        }
    }

    if let Some(window_proc) = MAIN_WINDOW_PROC.get().and_then(|proc| *proc) {
        unsafe { CallWindowProcW(Some(window_proc), hwnd, message, wparam, lparam) }
    } else {
        unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
    }
}

#[cfg(windows)]
fn install_system_shutdown_handler(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        boot_log("main window not found while installing shutdown handler");
        return;
    };
    let Ok(hwnd) = window.hwnd() else {
        boot_log("main window handle unavailable while installing shutdown handler");
        return;
    };

    let previous_proc = unsafe { GetWindowLongPtrW(hwnd, GWLP_WNDPROC) };
    if previous_proc == 0 {
        boot_log("main window procedure unavailable while installing shutdown handler");
        return;
    }

    let previous_proc: WNDPROC = unsafe { std::mem::transmute(previous_proc) };
    if MAIN_WINDOW_PROC.set(previous_proc).is_err() {
        boot_log("shutdown handler was already installed");
        return;
    }

    unsafe {
        SetWindowLongPtrW(
            hwnd,
            GWLP_WNDPROC,
            main_window_proc as *const () as usize as isize,
        );
    }
    boot_log("system shutdown handler installed");
}

/// 托盘是否构建成功。`closeBehavior=tray` 的关闭行为在运行时据此降级。
static TRAY_AVAILABLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn tray_available() -> bool {
    TRAY_AVAILABLE.load(std::sync::atomic::Ordering::Relaxed)
}

/// 构建系统托盘：菜单（打开窗口/退出）+ 双击展示主窗口。
///
/// 托盘是辅助功能：任何一步失败只记 boot log 并返回 false，**不得**阻止
/// 主窗口启动。`closeBehavior=tray` 的设置在关闭时检测到托盘不可用会降级
/// 为直接退出，避免应用隐藏到无法恢复。
fn bootstrap_tray(app: &tauri::App) -> bool {
    use std::sync::atomic::Ordering;
    // 图标缺失时不能把「跳过托盘」当成构建成功，否则 closeBehavior=tray 会把窗口
    // 隐藏到并不存在的托盘里。用 built 标记区分成功与提前返回。
    let mut built = false;
    let result = (|| -> tauri::Result<()> {
        let show_item = MenuItemBuilder::with_id("show", "打开窗口").build(app)?;
        let quit_item = MenuItemBuilder::with_id("quit", "退出").build(app)?;
        let menu = MenuBuilder::new(app)
            .item(&show_item)
            .item(&quit_item)
            .build()?;

        // default_window_icon 缺失不该 panic：没有图标就跳过托盘并记录
        let Some(icon) = app.default_window_icon().cloned() else {
            boot_log("tray skipped: default window icon unavailable");
            return Ok(());
        };
        let _tray = TrayIconBuilder::new()
            .icon(icon)
            .menu(&menu)
            .tooltip("TerminalBuddy")
            .on_menu_event(|app, event| match event.id().as_ref() {
                "show" => show_main_window(app),
                "quit" => {
                    show_main_window(app);
                    let _ = app.emit("tray-exit-requested", ());
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                    show_main_window(tray.app_handle());
                }
            })
            .build(app)?;
        built = true;
        Ok(())
    })();

    match result {
        Ok(()) if built => {
            TRAY_AVAILABLE.store(true, Ordering::Relaxed);
            boot_log("tray built");
            true
        }
        Ok(()) => false,
        Err(error) => {
            boot_log(format!("tray build failed, continuing without tray: {error}"));
            false
        }
    }
}

/// 启用 Web API 时启动统一 HTTP 服务。
fn bootstrap_http_server(app: &tauri::AppHandle) -> std::io::Result<()> {
    let settings = SettingsService::get_settings();
    if settings.web_api_enabled
    {
        boot_log(format!(
            "starting HTTP server on port {}",
            settings.web_api_port
        ));
        crate::commands::web::sync_http_server(app.clone()).map_err(std::io::Error::other)?;
        boot_log("HTTP server task spawned");
    }
    Ok(())
}

/// 清理用户级 settings.json 的旧版 Claude hooks 并启动本地 HTTP 服务
/// （失败仅记录日志，不阻塞启动）。Hook 现已随模型终端的一次性 `--settings`
/// 临时文件注入；用户级残留会与临时注入合并执行、同一事件触发两次，
/// 启动时清理（幂等，无残留时不写文件）。
fn bootstrap_claude_hook(app: &tauri::AppHandle) {
    match crate::services::uninstall_claude_http_hooks_at(None) {
        Ok(_) => boot_log("legacy user-level claude hooks cleanup done"),
        Err(error) => boot_log(format!("legacy claude hooks cleanup failed: {}", error)),
    }
    match crate::web::claude_hook_server::bind() {
        Ok(listener) => {
            let port = crate::services::ClaudeHookService::server_port();
            tauri::async_runtime::spawn(crate::web::claude_hook_server::run(
                app.clone(),
                listener,
            ));
            boot_log(format!(
                "Claude hook HTTP server task spawned on port {}",
                port
            ));
        }
        Err(error) => boot_log(format!("Claude hook HTTP server disabled: {}", error)),
    }
    match crate::web::orchestrator_mcp_server::bind() {
        Ok(listener) => {
            tauri::async_runtime::spawn(crate::web::orchestrator_mcp_server::run(listener));
            boot_log("Orchestrator MCP HTTP server task spawned".to_string());
        }
        Err(error) => boot_log(format!("Orchestrator MCP HTTP server disabled: {}", error)),
    }
}

pub fn run(context: tauri::Context) {
    let _ = BOOT_START.set(Instant::now());
    boot_log("=== TerminalBuddy process start ===");
    let settings = SettingsService::get_settings();
    boot_log(format!(
        "settings loaded (single_instance={}, web_api_enabled={}, launch_window_mode={:?})",
        settings.single_instance, settings.web_api_enabled, settings.launch_window_mode
    ));

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(crate::runtime::EventBus::default())
        .manage(TerminalService::new())
        .manage(WebServiceState::new())
        .manage(crate::services::remote_workspace_service::RemoteWorkspaceService::new());

    // COM 激活冷启动（LocalServer32 传 -Embedding）不能走单实例转发：转发后本进程
    // 立即退出会令 COM 激活失败。已运行实例靠 REGCLS_MULTIPLEUSE 直连，不拉新进程。
    if settings.single_instance && !crate::services::handoff_server::is_embedding_launch() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app);
        }));
    }

    builder
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                match webview.label() {
                    "main" => {
                        boot_log(format!("main page load finished: {}", payload.url()));
                        reveal_main_window(webview);
                    }
                    _ => {}
                }
            }
        })
        .setup(|app| {
            boot_log("setup enter");
            #[cfg(windows)]
            install_system_shutdown_handler(app);
            // 托盘构建失败只降级，不阻止主窗口启动
            bootstrap_tray(app);
            prepare_startup_window(app);
            #[cfg(windows)]
            disable_webview_browser_keys(app);

            // 默认终端 handoff：注册 COM 类对象（注册 ≠ 生效，是否被委派由注册表
            // 决定）。失败只记日志——未被委派时无影响，被委派则 conhost 自动回退。
            // 原生 AI 会话的实时推送需要全局 AppHandle（桌面 webview + 浏览器事件通道）。
            crate::services::ai_chat_service::set_app_handle(app.handle().clone());
            crate::services::handoff_server::set_app_handle(app.handle().clone());
            // 定时任务调度器：随应用进程运行，退出即停止；7×24 请使用 Docker 服务端。
            crate::services::scheduled_task_service::start(app.handle().clone());
            match crate::services::handoff_server::bootstrap_com_server() {
                Ok(()) => boot_log("default-terminal COM server registered"),
                Err(error) => boot_log(format!("default-terminal COM server failed: {}", error)),
            }

            // Sync launch_at_login setting with Windows Registry
            let _ = commands::sync_launch_at_login();
            boot_log("after sync_launch_at_login");

            // Web 服务启动失败（jwt.key 损坏 / 数据盘不可用）不应让整个桌面应用
            // 无法启动：降级为「Web 不可用」，本地终端照常使用。
            if let Err(error) = bootstrap_http_server(app.handle()) {
                boot_log(format!("HTTP server bootstrap failed, continuing without Web API: {error}"));
            }
            bootstrap_claude_hook(app.handle());
            crate::services::codex_activity_service::start(app.handle().clone());
            // Agent 历史会话自动归档：启动后延时执行，之后每 6 小时按设置检查一次。
            crate::services::session_auto_archive_service::start(app.handle().clone());
            // 模型终端残留的临时 --settings 文件：上次异常退出可能没清掉，
            // 启动时按落盘小表精确删除 + 24h 兜底（后台线程，不阻塞窗口）。
            let _cleanup_task = crate::runtime::async_runtime::spawn_blocking(|| {
                crate::services::llm_provider_service::cleanup_stale_temp_settings();
            });

            boot_log("setup done — waiting for WebView page load before showing window");
            Ok(())
        })
                .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // 主窗口：根据设置决定"关闭到托盘"或真正退出
                if window.label() == "main" {
                    let settings = SettingsService::get_settings();
                    if settings.close_behavior == CloseBehavior::Tray && tray_available() {
                        api.prevent_close();
                        window.hide().ok();
                        if let Some(main_webview) = window.app_handle().get_webview_window("main") {
                            schedule_webview_suspend(main_webview);
                        }
                    }
                    // closeBehavior=tray 但托盘不可用：直接放行关闭（真退出），
                    // 避免应用被隐藏后用户无法找回。
                    // 若从未提示过，向前端发一次通知让用户知道行为变更。
                    else if settings.close_behavior == CloseBehavior::Tray {
                        use std::sync::atomic::Ordering;
                        static TRAY_FALLBACK_NOTIFIED: std::sync::atomic::AtomicBool =
                            std::sync::atomic::AtomicBool::new(false);
                        if !TRAY_FALLBACK_NOTIFIED.swap(true, Ordering::Relaxed) {
                            boot_log("close-to-tray requested but tray unavailable; exiting instead");
                            let _ = window.emit("tray-unavailable-exit", ());
                        }
                    }
                }
            } else if window.label() == "main" {
                match event {
                    tauri::WindowEvent::Focused(true) => {
                        if let Some(main_webview) = window.app_handle().get_webview_window("main") {
                            cancel_and_resume_webview(&main_webview);
                        }
                    }
                    tauri::WindowEvent::Resized(_) => {
                        if let Some(main_webview) = window.app_handle().get_webview_window("main") {
                            if window.is_minimized().unwrap_or(false) {
                                schedule_webview_suspend(main_webview);
                            } else {
                                cancel_and_resume_webview(&main_webview);
                            }
                        }
                    }
                    _ => {}
                }
            }
        })

        .invoke_handler(tauri::generate_handler![
            // 原生 AI 会话（桌面端，owner 固定为 web_api_username）
            ai_session_list, ai_session_get, ai_session_create, ai_session_send,
            ai_session_stop, ai_session_force_stop, ai_session_switch_model, ai_session_set_config_option, ai_session_probe_config_options, ai_dispatch_config_options, ai_session_warmup, ai_session_release_process,
            ai_session_set_plan_mode, ai_session_set_permission_mode, ai_session_handoff, ai_session_worktree_diff, ai_session_worktree_merge, ai_session_command, ai_session_rewind, ai_session_fork,
            ai_session_answer, ai_session_delete,
            ai_session_pending_update, ai_session_pending_delete, ai_session_flush, ai_session_flush_all,
            ai_orchestration_get, ai_orchestration_gate_answer, ai_orchestration_task_retry,
            ai_orchestration_task_cancel, ai_orchestration_inbox, ai_orchestration_worktree_cleanup,
            ai_catalog, ai_session_history, ai_session_resume_history, set_desktop_open_sessions,
            get_all_profiles, get_projects, save_projects,
            get_profile,
            create_profile,
            update_profile,
            delete_profile,
            update_profile_last_used,
            start_terminal,
            start_mstsc,
            get_claude_sessions_for_terminals,
            get_agent_sessions_for_terminals,
            terminal_agent_usage,
            usage_analytics_report,
            claim_web_session_restore,
            release_web_session_restore,
            get_terminal_task_summaries,
            // 终端 Agent 会话接力（桌面 Pc 身份；浏览器走 desktop_dispatch 的 Web 分支）
            terminal_agent_list, terminal_agent_messages, terminal_agent_reply,
            terminal_agent_subscribe, terminal_agent_unsubscribe, terminal_agent_heartbeat,
            save_show_task_summary,
            save_agent_commands,
            get_agent_cli_environment, get_agent_cli_status, install_agent_cli, update_agent_cli,
            save_agent_download_source,
            clear_default_llm_provider,
            claude_history_rescan, claude_history_list, claude_history_search,
            claude_history_get_replay, claude_history_rename, claude_history_set_flags,
            claude_history_delete, claude_history_delete_many, claude_history_export,
            codex_history_rescan, codex_history_list, codex_history_search,
            codex_history_get_replay, codex_history_rename, codex_history_set_flags,
            codex_history_delete, codex_history_delete_many, codex_history_export,
            antigravity_history_rescan, antigravity_history_list, antigravity_history_search,
            antigravity_history_get_replay, antigravity_history_rename, antigravity_history_set_flags,
            antigravity_history_delete, antigravity_history_delete_many, antigravity_history_export,
            // Claude 设置与资产库查询
            read_claude_settings, write_claude_settings,
            list_claude_settings_backups, restore_claude_settings_backup,
            list_llm_providers, save_llm_provider, delete_llm_provider,
            set_default_llm_provider, update_llm_provider_order,
            fetch_llm_provider_models, list_claude_launch_targets,
            get_codex_provider_state, save_codex_provider, activate_codex_provider,
            clear_default_codex_provider,
            get_codex_account_signed_in, start_codex_login, get_codex_login_status, cancel_codex_login,
            delete_codex_provider, import_codex_provider, fetch_codex_provider_models,
            get_antigravity_account_state, save_antigravity_account_token,
            import_local_antigravity_account, set_default_antigravity_account,
            rename_antigravity_account, delete_antigravity_account,
            start_antigravity_oauth_login, complete_antigravity_oauth_login,
            cancel_antigravity_oauth_login, get_antigravity_account_quota,
            list_claude_assets, list_importable_claude_assets,
            show_claude_code_notification,
            check_app_update,
            answer_claude_hook_decision,
            continue_claude_hook_in_terminal,
            get_pending_claude_hook_decisions,
            get_terminal_loading_mode,
            update_terminal_display_name,
            report_session_directory,
            write_to_terminal,
            resize_terminal,
            acknowledge_terminal_output,
            close_terminal,
            start_blank_terminal,
            drain_terminal_output,
            list_terminals,
            list_directory,
            search_workspace_files,
            open_path,
            open_in_explorer,
            delete_path,
            rename_path,
            get_git_repository_status,
            git_list_branches,
            git_checkout_branch,
            git_pull,
            git_preview_push,
            git_push_with_options,
            git_get_changed_files,
            git_get_history_files,
            git_get_history_file_diff,
            git_get_worktree_file_diff,
            git_commit_paths,
            git_get_history,
            git_fetch,
            git_pull_with_options,
            git_create_branch,
            git_commit_paths_with_options,
            git_revert_paths,
            git_reset,
            git_cherry_pick,
            git_revert_commit,
            git_list_stashes,
            git_stash_save,
            git_stash_action,
            write_clipboard_text,
            read_clipboard_file_paths,
            read_clipboard_image_as_file,
            save_clipboard_image_to_claude_cache,
            get_app_settings,
            get_default_terminal_status,
            set_default_terminal_enabled,
            get_vscode_terminal_support,
            save_close_behavior,
            save_launch_window_mode,
            save_terminal_loading_mode,
            get_data_path,
            get_data_path_status,
            set_data_path,
            save_tab_sidebar_width,
            save_config_nav_width,
            save_file_nav_width,
            save_enable_tab_navigation,
            save_single_instance,
            // 以下三个命令桌面端有真实调用（DataSettings 导入/导出全部数据）
            export_all_data,
            ensure_dir,
            import_all_data,
            get_windows_build_number,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_exit_app,
            fetch_qianfan_usage,
            fetch_deepseek_usage,
            fetch_minimax_usage,
            fetch_ark_usage,
            save_web_api_settings,
            save_web_api_share_sessions,
            save_native_chat_sessions,
            save_agent_auto_archive,
            save_agent_idle_recycle,
            run_agent_auto_archive,
            get_web_api_status,
            change_web_admin_password,
            save_web_page_title,
            restart_web_server,
            get_web_server_address,
            get_web_quick_access_url,
            read_file_content,
            read_file_base64,
            write_file_content,
            write_file_bytes,
            get_file_size,
            get_file_meta,
            read_client_data,
            write_client_data,
            get_system_resources,
            save_launch_at_login,
            sync_launch_at_login,
            // 定时任务（桌面端与浏览器模式共用服务层）
            scheduled_task_list, scheduled_task_save, scheduled_task_delete,
            scheduled_task_set_enabled, scheduled_task_run_now, scheduled_task_stop,
            scheduled_task_runs, scheduled_task_options, scheduled_task_preview,
            get_remote_workspace_state,
            get_remote_workspace_proxy,
            connect_remote_workspace,
            authenticate_remote_workspace,
            set_remote_workspace_active,
            activate_remote_workspace,
            disconnect_remote_workspace,
            remove_remote_workspace_connection,
            get_remote_workspace_quick_access_url,
            upload_remote_workspace_files,
            download_remote_workspace_file,
            log_boot,
        ])
        .run(context)
        .expect("error while running tauri application");
}
