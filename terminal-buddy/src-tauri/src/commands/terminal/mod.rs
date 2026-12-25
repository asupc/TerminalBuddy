use crate::models::web_api::{TerminalInfo, TerminalReplayFrame};
use crate::models::Profile;
use crate::models::TerminalCreator;
use crate::models::TerminalLoadingMode;
use crate::models::TerminalOwner;
use crate::models::{
    reject_control_chars,
};
use crate::models::{
    is_terminal_action_allowed, TerminalAccessError, TerminalAction, TerminalActor,
};
use crate::services::ClaudeHookService;
#[cfg(feature = "desktop")]
use crate::services::HandoffPty;
use crate::services::PathService;
use crate::services::ProfileService;
use crate::services::SettingsService;
#[cfg(feature = "desktop")]
use crate::services::VsCodeTerminalProcess;
use crate::services::WebServiceState;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use crate::runtime::{AppHandle, Emitter, Manager, State};
use tokio::sync::broadcast;
use uuid::Uuid;

const TERMINAL_DATA_IDLE_BUFFER_INTERVAL: Duration = Duration::from_millis(25);
const TERMINAL_DATA_MAX_BUFFER_INTERVAL: Duration = Duration::from_millis(50);
#[cfg(feature = "desktop")]
const VSCODE_TERMINAL_DATA_BUFFER_INTERVAL: Duration = Duration::from_millis(16);
const TERMINAL_DATA_CHANNEL_CAPACITY: usize = 32;
const TERMINAL_OUTPUT_BUFFER_MAX_CHUNKS: usize = 1000;
const TERMINAL_OUTPUT_BUFFER_MAX_BYTES: usize = 2 * 1024 * 1024;
/// 桌面端已下发但尚未收到渲染回执的字符上限。Tauri 2 在 Windows 上把每个
/// `emit` 拼成一段 JS 源码交给 WebView2 `ExecuteScript`：渲染进程一旦变慢或
/// 崩溃，未执行的脚本会无界堆积在浏览器进程里（实测涨到 10GB 后才随进程退出
/// 释放）。超过该上限时暂停读取 PTY，让子进程在管道上自然阻塞，从源头限流。
const TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS: usize = 512 * 1024;
/// 回执把在途字符降到该水位以下后恢复读取，避免在阈值附近反复启停。
const TERMINAL_DESKTOP_INFLIGHT_RESUME_CHARS: usize = 128 * 1024;
/// 等待回执的最长时间：渲染端异常（旧版本不回执、页面卸载）时不能把终端
/// 永久卡死，超时后继续读取，由环形缓冲自身的上限兜底。
const TERMINAL_DESKTOP_FLOW_WAIT_TIMEOUT: Duration = Duration::from_secs(2);

pub fn default_terminal_type() -> &'static str {
    if cfg!(windows) { "powershell" } else { "bash" }
}

fn base_shell() -> String {
    if cfg!(windows) { "cmd.exe".to_string() } else {
        std::env::var("TERMINAL_BUDDY_SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

fn default_shell_command() -> &'static str {
    if cfg!(windows) { "powershell.exe" } else { "bash" }
}

fn local_shell_command(shell: &str) -> String {
    if cfg!(windows) { shell.to_string() } else { format!("exec {}", shell) }
}

#[allow(dead_code)]
fn target_shell() -> &'static str {
    if cfg!(windows) { "cmd.exe" } else { "sh" }
}

struct TerminalOutputChunk {
    data: Arc<str>,
    rows: u16,
    cols: u16,
}

struct TerminalOutputBuffer {
    chunks: VecDeque<TerminalOutputChunk>,
    rows: u16,
    cols: u16,
    bytes: usize,
    desktop_attached: bool,
}

impl TerminalOutputBuffer {
    fn new(rows: u16, cols: u16) -> Self {
        Self {
            chunks: VecDeque::new(),
            rows,
            cols,
            bytes: 0,
            desktop_attached: false,
        }
    }

    /// Store recent output for late Web clients and report whether the desktop
    /// listener has completed its initial snapshot handshake.
    fn push(&mut self, output: Arc<str>) -> bool {
        self.bytes += output.len();
        self.chunks.push_back(TerminalOutputChunk {
            data: output,
            rows: self.rows,
            cols: self.cols,
        });
        while self.chunks.len() > TERMINAL_OUTPUT_BUFFER_MAX_CHUNKS
            || self.bytes > TERMINAL_OUTPUT_BUFFER_MAX_BYTES
        {
            let Some(removed) = self.chunks.pop_front() else {
                break;
            };
            self.bytes -= removed.data.len();
        }
        self.desktop_attached
    }

    fn collect(&self) -> String {
        let mut output = String::with_capacity(self.bytes);
        for chunk in &self.chunks {
            output.push_str(&chunk.data);
        }
        output
    }

    /// 相邻输出尺寸相同时合并，连接时才复制字符串，PTY 热路径仍复用 Arc。
    fn replay_frames(&self) -> Vec<TerminalReplayFrame> {
        let mut frames: Vec<TerminalReplayFrame> = Vec::new();
        for chunk in &self.chunks {
            if let Some(last) = frames.last_mut() {
                if last.rows == chunk.rows && last.cols == chunk.cols {
                    last.data.push_str(&chunk.data);
                    continue;
                }
            }
            frames.push(TerminalReplayFrame {
                data: chunk.data.to_string(),
                rows: chunk.rows,
                cols: chunk.cols,
            });
        }
        frames
    }

    /// Atomically split startup output from subsequent live events. Output
    /// pushed before this call is returned in the snapshot and is not emitted
    /// to the desktop; later output is emitted through the registered listener.
    ///
    /// 非破坏式：环形缓冲不清空，Web 客户端重连仍能取到完整滚动历史。
    /// 边界仍然严格——`desktop_attached` 在同一把锁内翻转，快照里的分片
    /// 不会再作为 live event 发一遍。
    fn snapshot_and_attach(&mut self) -> String {
        self.desktop_attached = true;
        self.collect()
    }
}

/// 桌面端输出流控：记录已 emit 但尚未被渲染端回执的字符数。
///
/// 终端输出是持续、无上限的：只靠环形缓冲限制「保留多少」，限制不了
/// 「已经塞给 WebView 多少」。流控把 PTY 读取速度绑定到前端实际渲染速度，
/// 是防止 WebView2 浏览器进程堆积 GB 级待执行脚本的关键一环。
struct OutputFlowControl {
    state: Mutex<OutputFlowState>,
    resume: Condvar,
}

#[derive(Default)]
struct OutputFlowState {
    /// 已下发、尚未回执的字符数（UTF-16 码元数，与 JS `string.length` 一致）。
    outstanding: usize,
    /// 等待回执超时并跳过过一次桌面 emit 后置 true，待前端恢复到低水位时触发一次 resync。
    missed_output: bool,
    /// 终端已关闭时唤醒所有等待者并停止限流。
    closed: bool,
}

impl OutputFlowControl {
    fn new() -> Self {
        Self {
            state: Mutex::new(OutputFlowState::default()),
            resume: Condvar::new(),
        }
    }

    /// 桌面端重新附着 / 全量 drain 时重置在途计数，防止旧页面的饱和状态锁死新页面。
    fn reset(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            return;
        }
        state.outstanding = 0;
        state.missed_output = false;
        self.resume.notify_all();
    }

    /// 记录前端回执；若此前发生过流控丢帧且已回落到低水位，返回 `true` 通知前端全量 resync。
    fn acknowledge(&self, chars: usize) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.outstanding = state.outstanding.saturating_sub(chars);
        if state.outstanding <= TERMINAL_DESKTOP_INFLIGHT_RESUME_CHARS {
            self.resume.notify_all();
            if state.missed_output && !state.closed {
                state.missed_output = false;
                return true;
            }
        }
        false
    }

    /// `app.emit` 失败时回退预占的在途字符数，不触发 resync。
    fn release(&self, chars: usize) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.outstanding = state.outstanding.saturating_sub(chars);
        if state.outstanding <= TERMINAL_DESKTOP_INFLIGHT_RESUME_CHARS {
            self.resume.notify_all();
        }
    }

    /// 申请向桌面端下发 `chars` 个字符：在途超限时等待低水位或超时；超时仍饱和则
    /// 标记 `missed_output` 并返回 `false` 跳过本次桌面 emit（Web 与环形缓冲不受影响）。
    fn try_acquire_for_emit(&self, chars: usize) -> bool {
        self.try_acquire_for_emit_with_timeout(chars, TERMINAL_DESKTOP_FLOW_WAIT_TIMEOUT)
    }

    fn try_acquire_for_emit_with_timeout(&self, chars: usize, timeout: Duration) -> bool {
        if chars == 0 {
            return false;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            return false;
        }
        if state.missed_output && state.outstanding > TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS {
            return false;
        }
        if state.outstanding > TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS {
            let deadline = Instant::now() + timeout;
            while !state.closed && state.outstanding > TERMINAL_DESKTOP_INFLIGHT_RESUME_CHARS {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let (next, _) = self
                    .resume
                    .wait_timeout(state, deadline - now)
                    .unwrap_or_else(|e| e.into_inner());
                state = next;
            }
        }
        if state.closed {
            return false;
        }
        if state.outstanding > TERMINAL_DESKTOP_INFLIGHT_MAX_CHARS {
            state.missed_output = true;
            return false;
        }
        state.outstanding = state.outstanding.saturating_add(chars);
        true
    }

    /// teardown 时调用：不再等待回执，避免关闭流程被卡住。
    fn close(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        state.outstanding = 0;
        state.missed_output = false;
        self.resume.notify_all();
    }
}

/// 定位 PowerShell 7.x 的 pwsh.exe：先查标准安装路径，再在 PATH 中查找
fn resolve_pwsh_exe() -> Result<String, String> {
    #[cfg(not(windows))]
    {
        Ok("pwsh".to_string())
    }
    #[cfg(windows)]
    {
        let default = r"C:\Program Files\PowerShell\7\pwsh.exe";
        if std::path::Path::new(default).is_file() {
            return Ok(default.to_string());
        }
        // PATH 查找：把 PATH 按 ';' 拆分，逐个目录检查 pwsh.exe / pwsh
        if let Some(paths) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&paths) {
                for name in &["pwsh.exe", "pwsh.cmd", "pwsh"] {
                    let candidate = dir.join(name);
                    if candidate.is_file() {
                        if let Some(s) = candidate.to_str() {
                            return Ok(s.to_string());
                        }
                    }
                }
            }
        }
        Err("未找到 PowerShell 7.x 可执行文件（pwsh.exe）。请从 https://aka.ms/install-powershell 安装 PowerShell 7，或将其所在目录加入 PATH".to_string())
    }
}

pub struct TerminalInstance {
    pub id: String,
    pub profile_id: String,
    pub display_name: String,
    pub group_override: Option<String>,
    pub owner: TerminalOwner,
    /// 创建端设备（PC 桌面与电脑浏览器都记 Desktop），用于来源标识与接管提示。
    pub creator: TerminalCreator,
    /// 实例真实终端类型（空白终端为 effective_type，配置终端为 profile 类型）。
    /// TerminalInfo 的 terminalType 必须从这里广播：只看 profile 会让空白终端
    /// 变成空串，Web 端「以此配置新建终端」的本地 Shell 判定随之失效。
    pub terminal_type: String,
    takeover: crate::models::TerminalTakeover,
    /// 启动时使用的额外参数（快照，供 Web 端「以此配置新建终端」复用）
    pub extra_startup_params: Option<String>,
    /// 额外参数模式：append / independent
    pub extra_startup_mode: Option<String>,
    /// 会话当前目录的权威值：创建时取启动目录，之后由前端检测 cd 后上报。
    /// 广播给所有端，让每个客户端的文件导航/会话历史跟随同一份目录。
    current_directory: Option<String>,
    backend: TerminalBackend,
    output_buffer: Arc<Mutex<TerminalOutputBuffer>>,
    /// 桌面端渲染回执流控；与 output_buffer 一起在 teardown 时关闭。
    output_flow: Arc<OutputFlowControl>,
    current_rows: u16,
    current_cols: u16,
}

impl TerminalInstance {
    fn resize_viewport(
        &mut self,
        size: crate::models::TerminalSize,
        notification: Option<(crate::models::TerminalViewport, &AppHandle)>,
    ) -> Result<(), String> {
        // 与回放快照、输出入队使用同一把锁，先通知网格，再转发该网格的输出。
        let mut buffer = self.output_buffer.lock().unwrap_or_else(|e| e.into_inner());
        if size.rows != self.current_rows || size.cols != self.current_cols {
            self.backend.resize(size.rows, size.cols)?;
            buffer.rows = size.rows;
            buffer.cols = size.cols;
            self.current_rows = size.rows;
            self.current_cols = size.cols;
        }
        if let Some((viewport, app)) = notification {
            app.state::<WebServiceState>().broadcast_viewport(&self.id, viewport);
            if viewport.takeover {
                let _ = app.emit("terminal-web-resize", serde_json::json!({
                    "terminalId": self.id, "rows": size.rows, "cols": size.cols,
                }));
            } else {
                let _ = app.emit("terminal-web-takeover-ended", &self.id);
            }
        }
        Ok(())
    }

    /// 后端进程 PID（供 Claude 会话发现等跨模块使用）
    pub(crate) fn process_id(&self) -> Option<u32> {
        self.backend.process_id()
    }
}

enum TerminalBackend {
    Default {
        child: Box<dyn Child + Send + Sync>,
        master: Box<dyn MasterPty + Send>,
        writer: Arc<SharedPtyWriter>,
        /// 外壳所属进程树的 Job Object（仅 Windows 持有句柄；Unix 侧在关闭时按
        /// PTY 前台进程组 + 会话成员清理）。保证关 tab、退出 TB、甚至 TB 被强杀
        /// 时终端里的 claude/node 等后代一起回收，而不是只杀外壳 `cmd.exe`/`bash`。
        tree: crate::services::process_tree::ProcessTree,
    },
    #[cfg(feature = "desktop")]
    VsCode(VsCodeTerminalProcess),
    /// 默认终端 handoff：管道/句柄由 COM 移交（`EstablishPtyHandoff`），无自有 spawn。
    #[cfg(feature = "desktop")]
    Handoff(HandoffPty),
}

/// 与实例其他字段分离加锁的共享 PTY 写句柄。
/// 前台进程不读 stdin 时 `write_all` 会无限期阻塞，绝不能在 instances
/// 全局锁临界区内执行该写——否则单个堵塞终端会冻结全部终端的
/// authorize/resize/列举/关闭（审查 H-2）。
pub type SharedPtyWriter = Mutex<Option<Box<dyn Write + Send>>>;

/// 可克隆的输入写通道：instances 全局锁内只 clone，阻塞写在锁外执行。
#[derive(Clone)]
pub(crate) enum TerminalInputHandle {
    /// 本地 ConPTY/PTY（Default 后端）与 handoff 终端的 writer 管道。
    Writer(Arc<SharedPtyWriter>),
    /// VS Code 终端插件：向插件进程 stdin 写帧（INPUT 帧）。
    #[cfg(feature = "desktop")]
    VsCode(Arc<Mutex<std::process::ChildStdin>>),
}

impl TerminalInputHandle {
    /// 可能阻塞（锁外调用）。锁被其他写者长期持有时同样会等待，
    /// 但等待只发生在该终端自己的写通道上，不影响其他终端。
    fn write_input(&self, data: &[u8]) -> Result<(), String> {
        match self {
            Self::Writer(writer) => {
                let mut guard = writer.lock().unwrap_or_else(|e| e.into_inner());
                let Some(writer) = guard.as_mut() else {
                    return Err("Terminal writer not available".to_string());
                };
                writer
                    .write_all(data)
                    .and_then(|_| writer.flush())
                    .map_err(|error| format!("Write failed: {}", error))
            }
            #[cfg(feature = "desktop")]
            Self::VsCode(stdin) => {
                let mut stdin = stdin.lock().unwrap_or_else(|e| e.into_inner());
                crate::services::vscode_terminal_service::write_vscode_frame(
                    &mut stdin,
                    crate::services::vscode_terminal_service::FRAME_INPUT,
                    data,
                )
            }
        }
    }
}

impl TerminalBackend {
    /// 克隆共享输入写句柄：供调用方在 instances 全局锁外执行可能阻塞的写。
    fn input_handle(&self) -> Option<TerminalInputHandle> {
        match self {
            Self::Default { writer, .. } => Some(TerminalInputHandle::Writer(writer.clone())),
            #[cfg(feature = "desktop")]
            Self::VsCode(process) => Some(TerminalInputHandle::VsCode(process.stdin_shared())),
            #[cfg(feature = "desktop")]
            Self::Handoff(process) => process
                .writer_shared()
                .map(TerminalInputHandle::Writer),
        }
    }

    fn resize(&mut self, rows: u16, cols: u16) -> Result<(), String> {
        match self {
            Self::Default { master, .. } => master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|error| format!("Resize failed: {}", error)),
            #[cfg(feature = "desktop")]
            Self::VsCode(process) => process.resize(rows, cols),
            #[cfg(feature = "desktop")]
            Self::Handoff(process) => process.resize(rows, cols),
        }
    }

    /// 关闭后端并返回观测到的退出码：进程已退出时直接取自然退出码
    /// （供日志定性：0x40010004=系统终止，0x1=taskkill，0x0=正常退出），
    /// 仍在运行才发 kill，此时返回的是被终止的退出码。
    /// 无论外壳是否已退出，都会先清理终端进程树/会话里的残留后代。
    fn close(&mut self) -> Option<u32> {
        match self {
            Self::Default { child, master, writer, tree } => {
                #[cfg(not(unix))]
                let _ = master;
                // try_lock：写者可能正阻塞在 write_all 持有 writer 锁，
                // 此时不能等锁——直接 kill child，管道断裂后写者自行解除阻塞。
                if let Ok(mut guard) = writer.try_lock() {
                    *guard = None;
                }
                let exited = matches!(child.try_wait(), Ok(Some(_)));
                if !tree.terminate_job() {
                    #[cfg(unix)]
                    crate::services::process_tree::kill_unix_terminal_tree(
                        child.process_id(),
                        master.as_raw_fd(),
                    );
                    if !exited {
                        child.kill().ok();
                    }
                }
                if exited {
                    return child.try_wait().ok().flatten().map(|s| s.exit_code());
                }
                child.wait().ok().map(|status| status.exit_code())
            }
            #[cfg(feature = "desktop")]
            Self::VsCode(process) => process.close(),
            #[cfg(feature = "desktop")]
            Self::Handoff(process) => process.close(),
        }
    }

    /// 只发终止信号、不 wait。供应用退出等不能被阻塞的路径使用。
    fn kill_without_wait(&mut self) {
        match self {
            Self::Default { child, master, writer, tree } => {
                #[cfg(not(unix))]
                let _ = master;
                if let Ok(mut guard) = writer.try_lock() {
                    *guard = None;
                }
                if !tree.terminate_job() {
                    #[cfg(unix)]
                    crate::services::process_tree::kill_unix_terminal_tree(
                        child.process_id(),
                        master.as_raw_fd(),
                    );
                    child.kill().ok();
                }
            }
            #[cfg(feature = "desktop")]
            Self::VsCode(process) => {
                process.kill().ok();
            }
            #[cfg(feature = "desktop")]
            Self::Handoff(process) => process.kill_without_wait(),
        }
    }

    fn process_id(&self) -> Option<u32> {
        match self {
            Self::Default { child, .. } => child.process_id(),
            #[cfg(feature = "desktop")]
            Self::VsCode(process) => process.process_id(),
            #[cfg(feature = "desktop")]
            Self::Handoff(process) => process.process_id(),
        }
    }

    fn loading_mode(&self) -> &'static str {
        match self {
            Self::Default { .. } => "default",
            #[cfg(feature = "desktop")]
            Self::VsCode(_) => "vsCode",
            #[cfg(feature = "desktop")]
            Self::Handoff(_) => "default",
        }
    }
}

#[derive(Clone, Copy)]
enum TerminalOutputBufferMode {
    Default,
    #[cfg(feature = "desktop")]
    VsCode,
}

#[derive(Clone)]
pub struct TerminalService {
    pub instances: Arc<Mutex<HashMap<String, TerminalInstance>>>,
    /// 会话变更广播：create/close/PTY 退出时发送 ()，meta WS 据此推送最新列表。
    pub session_change_tx: broadcast::Sender<()>,
}

use std::sync::OnceLock;
static DEBUG_LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn log_debug(msg: &str) {
    // 写路径走 require：自定义数据目录不可用时不落日志（不退回默认目录），
    // 但路径解析失败只应发生一次——OnceLock 不缓存 Err，下次调用会重试。
    let log_path = DEBUG_LOG_PATH.get_or_init(|| {
        PathService::get_debug_log_path().unwrap_or_else(|_| std::env::temp_dir().join("terminal-buddy-debug-fallback.log"))
    });
    // 本地时区 + 完整日期：UTC 且无日期的旧格式会把不同天的同刻记录混在一起。
    let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let line = format!("[{}] {}\n", ts, msg);
    let _ = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .and_then(|mut f| f.write_all(line.as_bytes()));
}

/// 退出码按 Windows 惯例记 16 进制，便于和 NTSTATUS/taskkill 语义对照。
fn format_exit_code(code: Option<u32>) -> String {
    match code {
        Some(code) => format!("{:#x}", code),
        None => "unknown".to_string(),
    }
}

/// 未指定启动目录时的默认工作目录（Windows 桌面端）。
///
/// PTY 子进程默认继承 TerminalBuddy 进程的 cwd；应用由开机自启或没有“起始位置”
/// 的快捷方式拉起时，该目录会是 `C:\Windows\System32`，新会话便会落在系统目录。
/// 因此 Windows 下显式回落到用户主目录；非 Windows 服务端继续沿用进程工作目录
/// （Docker 镜像通过 `WORKDIR` 指定 `/workspace`，不应被改写）。
fn default_terminal_cwd() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        dirs::home_dir().filter(|path| path.is_dir())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn spawn_terminal_backend(
    _app: &AppHandle,
    _mode: &TerminalLoadingMode,
    rows: u16,
    cols: u16,
    startup_path: Option<&str>,
    env_vars: &[(String, String)],
) -> Result<
    (
        TerminalBackend,
        Box<dyn Read + Send>,
        TerminalOutputBufferMode,
    ),
    String,
> {
    if let Some(path) = startup_path {
        if !std::path::Path::new(path).is_dir() {
            return Err(format!(
                "终端启动目录不存在或不可访问：{}。请在连接配置中修正启动路径。",
                path
            ));
        }
    }
    #[cfg(feature = "desktop")]
    if *_mode == TerminalLoadingMode::VsCode {
        let (process, reader) =
            VsCodeTerminalProcess::spawn(_app, rows, cols, startup_path, env_vars)?;
        return Ok((
            TerminalBackend::VsCode(process),
            reader,
            TerminalOutputBufferMode::VsCode,
        ));
    }

    let pty_system = native_pty_system();
    let pty_pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| format!("openpty FAILED: {}", error))?;
    let mut command = CommandBuilder::new(base_shell());
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    if let Some(path) = startup_path {
        command.cwd(path);
    }
    for (key, value) in env_vars {
        command.env(key, value);
    }
    let child = pty_pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("spawn_command FAILED: {}", error))?;
    #[cfg(windows)]
    let tree = child
        .as_raw_handle()
        .map(crate::services::process_tree::ProcessTree::attach_raw_handle)
        .unwrap_or_default();
    #[cfg(not(windows))]
    let tree = crate::services::process_tree::ProcessTree::default();
    let writer = pty_pair
        .master
        .take_writer()
        .map_err(|error| format!("take_writer FAILED: {}", error))?;
    let reader = pty_pair
        .master
        .try_clone_reader()
        .map_err(|error| format!("try_clone_reader FAILED: {}", error))?;

    Ok((
        TerminalBackend::Default {
            child,
            master: pty_pair.master,
            writer: Arc::new(Mutex::new(Some(writer))),
            tree,
        },
        reader,
        TerminalOutputBufferMode::Default,
    ))
}

/// Shared output forwarding logic for both create_terminal and create_blank_terminal
fn spawn_output_forwarder(
    reader: Box<dyn Read + Send>,
    terminal_id: String,
    app: AppHandle,
    output_buffer: Arc<Mutex<TerminalOutputBuffer>>,
    output_flow: Arc<OutputFlowControl>,
    buffer_mode: TerminalOutputBufferMode,
) {
    thread::spawn(move || {
        let (data_tx, data_rx) = mpsc::sync_channel::<Vec<u8>>(TERMINAL_DATA_CHANNEL_CAPACITY);
        thread::spawn(move || {
            let mut reader = reader;
            let mut buf = [0u8; 65536];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if data_tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let mut utf8_pending = Vec::new();
        // 复用单批字节缓冲并限制单批上限：防止洪峰时单批积压数 MB 直接顶穿 2 MiB 输出环与流控。
        const TERMINAL_DATA_MAX_BATCH_BYTES: usize = 256 * 1024;
        let mut batch = Vec::with_capacity(8192);
        while let Ok(first_chunk) = data_rx.recv() {
            let batch_started = Instant::now();
            let (mut idle_deadline, max_deadline, reset_idle) = match buffer_mode {
                TerminalOutputBufferMode::Default => (
                    batch_started + TERMINAL_DATA_IDLE_BUFFER_INTERVAL,
                    batch_started + TERMINAL_DATA_MAX_BUFFER_INTERVAL,
                    true,
                ),
                #[cfg(feature = "desktop")]
                TerminalOutputBufferMode::VsCode => (
                    batch_started + VSCODE_TERMINAL_DATA_BUFFER_INTERVAL,
                    batch_started + VSCODE_TERMINAL_DATA_BUFFER_INTERVAL,
                    false,
                ),
            };
            batch.clear();
            if !utf8_pending.is_empty() {
                batch.extend_from_slice(&utf8_pending);
                utf8_pending.clear();
            }
            batch.extend_from_slice(&first_chunk);
            let mut disconnected = false;

            while batch.len() < TERMINAL_DATA_MAX_BATCH_BYTES {
                let deadline = idle_deadline.min(max_deadline);
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                match data_rx.recv_timeout(remaining) {
                    Ok(chunk) => {
                        batch.extend_from_slice(&chunk);
                        if reset_idle {
                            idle_deadline = Instant::now() + TERMINAL_DATA_IDLE_BUFFER_INTERVAL;
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }

            let output: Arc<str> = match std::str::from_utf8(&batch) {
                Ok(s) => Arc::from(s),
                Err(error) if error.error_len().is_none() => {
                    let valid_up_to = error.valid_up_to();
                    utf8_pending.extend_from_slice(&batch[valid_up_to..]);
                    Arc::from(
                        std::str::from_utf8(&batch[..valid_up_to])
                            .expect("valid_up_to must end on a UTF-8 boundary"),
                    )
                }
                Err(_) => Arc::from(String::from_utf8_lossy(&batch).as_ref()),
            };
            if batch.capacity() > TERMINAL_DATA_MAX_BATCH_BYTES {
                batch.clear();
                batch.shrink_to(64 * 1024);
            }
            if !output.is_empty() {
                let emitted_chars = output.encode_utf16().count();
                let desktop_attached = {
                    let mut buffer = output_buffer.lock().unwrap_or_else(|e| e.into_inner());
                    let attached = buffer.push(output.clone());
                    // 与 Web 初始订阅共用缓冲锁，历史快照和实时流不会重叠。
                    let web_state = app.state::<crate::services::WebServiceState>();
                    web_state.broadcast(&terminal_id, &output);
                    attached
                };
                if desktop_attached && output_flow.try_acquire_for_emit(emitted_chars) {
                    if app
                        .emit(&format!("terminal_output_{}", terminal_id), output.clone())
                        .is_err()
                    {
                        output_flow.release(emitted_chars);
                    }
                }
            }

            if disconnected {
                break;
            }
        }
        // PTY exited (SSH disconnect, `exit` command, child crash, etc.).
        // 走统一 teardown：移除实例、关闭 SSH session / Web subscribers / hook token，
        // 并只发一次 terminal-closed 与 session change。若用户已显式关闭，这里返回
        // false，不重复发事件。
        teardown_terminal(&app, &terminal_id, TerminalCloseReason::NaturalExit);
    });
}

/// 统一获取 instances 锁：毒锁时取回内部值，避免 panic 扩散。
fn lock_instances_map(
    instances: &Mutex<HashMap<String, TerminalInstance>>,
) -> std::sync::MutexGuard<'_, HashMap<String, TerminalInstance>> {
    instances.lock().unwrap_or_else(|e| e.into_inner())
}

include!("session.rs");
include!("io.rs");
include!("lifecycle.rs");
