//! Agent CLI（Claude Code / Codex / Antigravity CLI）检测、安装与更新。
//! Claude / Codex 国内源通过 npm 安装官方包，官方源保留原生安装器；
//! Antigravity CLI 使用 Google 官方发布清单下载并校验 SHA-512。
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use crate::models::AgentDownloadSource;
use crate::services::process_tree::ProcessTree;
use crate::services::SettingsService;
use crate::services::cli_update_service::{
    check_antigravity_update, check_update, compare_versions, fetch_antigravity_manifest,
    is_valid_sha512, refresh_update_state, AntigravityManifest, CliUpdate,
};

#[derive(Debug)]
pub enum AgentCliError {
    /// 任务互斥冲突（正在安装或更新），HTTP 层映射 409。
    Conflict(String),
    /// 其他失败，HTTP 层映射 400/500。
    Failure(String),
}

impl AgentCliError {
    pub fn message(&self) -> &str {
        match self {
            Self::Conflict(message) | Self::Failure(message) => message,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CliTool {
    Claude,
    Codex,
    Antigravity,
}

impl CliTool {
    pub fn binary(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "agy",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex CLI",
            Self::Antigravity => "Antigravity CLI",
        }
    }

    fn package(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("@anthropic-ai/claude-code"),
            Self::Codex => Some("@openai/codex"),
            Self::Antigravity => None,
        }
    }

    fn preview_tags(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["next"],
            Self::Codex => &[],
            Self::Antigravity => &[],
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    Install,
    Update,
}

#[derive(Default)]
struct Installation {
    operation: Option<Operation>,
    previous_version: Option<String>,
    error: Option<String>,
    update: Option<CliUpdate>,
    updated_version: Option<String>,
}

fn installation(tool: CliTool) -> &'static Mutex<Installation> {
    static CLAUDE: OnceLock<Mutex<Installation>> = OnceLock::new();
    static CODEX: OnceLock<Mutex<Installation>> = OnceLock::new();
    static ANTIGRAVITY: OnceLock<Mutex<Installation>> = OnceLock::new();
    let state = match tool {
        CliTool::Claude => &CLAUDE,
        CliTool::Codex => &CODEX,
        CliTool::Antigravity => &ANTIGRAVITY,
    };
    state.get_or_init(|| Mutex::new(Installation::default()))
}

/// 固定顺序持有各工具锁，防止切换源与启动安装交错；不打断已开始的下载。
/// Antigravity CLI 不走 npm 下载源，无需参与锁定或重置更新状态。
pub fn save_download_source(source: AgentDownloadSource) -> Result<(), String> {
    let mut states = [CliTool::Claude, CliTool::Codex].into_iter()
        .map(|tool| installation(tool).lock().map_err(|_| "工具状态不可用".to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    if states.iter().any(|state| state.operation.is_some()) {
        return Err("正在安装或更新，请等待完成后再切换下载源".into());
    }
    SettingsService::mutate_settings(|settings| settings.agent_download_source = source)?;
    for state in &mut states {
        state.update = None;
        state.error = None;
        state.updated_version = None;
    }
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub claude: CliStatus,
    pub codex: CliStatus,
    pub antigravity: CliStatus,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub status: &'static str,
    pub version: Option<String>,
    pub message: Option<String>,
    pub update: Option<CliUpdate>,
    pub updated_version: Option<String>,
}

fn home() -> Result<PathBuf, String> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = std::env::var_os(key).map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("用户主目录未正确配置")?;
    Ok(home)
}

/// 三段式 semver（可带预发布/构建后缀），返回原始 token。
fn semver_token(value: &str) -> Option<&str> {
    let token = value.trim();
    if token.is_empty() || token.chars().any(char::is_whitespace) {
        return None;
    }
    let core = token.split(['-', '+']).next()?;
    let parts: Vec<_> = core.split('.').collect();
    (parts.len() == 3 && parts.iter().all(|part| !part.is_empty() && part.parse::<u32>().is_ok()))
        .then_some(token)
}

fn version_from_output(tool: CliTool, output: &Output) -> Option<String> {
    if !output.status.success() { return None; }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().find_map(|line| {
        let version = match tool {
            CliTool::Claude if line.contains("(Claude Code)") => line.split_whitespace().next()?,
            CliTool::Codex => line.trim().strip_prefix("codex-cli ")?.trim(),
            CliTool::Antigravity => {
                let trimmed = line.trim();
                let raw = trimmed
                    .strip_prefix("agy ")
                    .or_else(|| trimmed.strip_prefix("antigravity "))
                    .unwrap_or(trimmed)
                    .trim();
                raw.strip_prefix('v').unwrap_or(raw)
            }
            _ => return None,
        };
        semver_token(version).map(str::to_string)
    })
}

fn prepare_command(command: &mut Command) {
    command.stdin(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 后台检测与安装绝不弹出控制台窗口。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Windows 的 npm shim（.cmd/.bat/.ps1）无法被 CreateProcess 直接执行：
/// .cmd/.bat 经 cmd.exe 代理，.ps1 经 PowerShell 执行；.exe 与无扩展名入口直接运行。
fn version_command(path: &Path) -> Command {
    #[cfg(windows)]
    {
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase());
        match extension.as_deref() {
            Some("cmd") | Some("bat") => {
                let mut command = Command::new("cmd.exe");
                command.arg("/C").arg(path).arg("--version");
                command
            }
            Some("ps1") => {
                let mut command = Command::new("powershell.exe");
                command
                    .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(path)
                    .arg("--version");
                command
            }
            _ => {
                let mut command = Command::new(path);
                command.arg("--version");
                command
            }
        }
    }
    #[cfg(not(windows))]
    {
        let mut command = Command::new(path);
        command.arg("--version");
        command
    }
}

fn stop_process(child: &mut Child, tree: &mut ProcessTree) {
    // 官方安装器会启动 curl 等子进程，超时或服务退出不能留下孤儿下载任务。
    // Unix 额外按进程组发一次信号，Windows 由 job 句柄一次性结束整棵树
    // （不再 spawn `taskkill`：GUI 子系统下会弹控制台并打报错）。
    #[cfg(unix)]
    let _ = Command::new("bash")
        .args(["-c", "kill -KILL -- -\"$1\"", "cli-install", &child.id().to_string()])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    tree.terminate(child);
    let _ = child.wait();
}

fn wait_for_child(child: &mut Child, tree: &mut ProcessTree, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                stop_process(child, tree);
                return Err("操作超时，请检查网络后重试".into());
            }
            Err(error) => {
                stop_process(child, tree);
                return Err(format!("读取安装进程状态失败：{error}"));
            }
        }
    }
}

/// 同一工具在 Windows 上可能以 .exe（原生 / winget）或 .cmd/.bat/.ps1（npm shim）存在。
/// 逐个生成候选文件名；Unix 只有无扩展名入口。
fn executable_names(binary: &str, windows: bool) -> Vec<String> {
    if windows {
        vec![
            format!("{binary}.exe"),
            format!("{binary}.cmd"),
            format!("{binary}.bat"),
            format!("{binary}.ps1"),
            binary.to_string(),
        ]
    } else {
        vec![binary.to_string()]
    }
}

/// 常见但不一定在当前进程 PATH 里的安装目录（winget / npm / Volta / pnpm / bun / scoop）。
#[cfg(windows)]
fn windows_install_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push = |dir: PathBuf| {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    if let Ok(appdata) = std::env::var("APPDATA") {
        push(PathBuf::from(appdata).join("npm"));
    }
    if let Ok(prefix) = std::env::var("NPM_CONFIG_PREFIX") {
        push(PathBuf::from(prefix));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        push(local.join("agy/bin"));
        push(local.join("Microsoft/WinGet/Links"));
        push(local.join("Microsoft/WinGet/Packages"));
        push(local.join("Programs"));
        push(local.join("Volta/bin"));
        push(local.join("pnpm"));
    }
    if let Ok(program_files) = std::env::var("ProgramFiles") {
        let program_files = PathBuf::from(program_files);
        push(program_files.join("WinGet/Links"));
        push(program_files.join("WinGet/Packages"));
    }
    if let Ok(home) = home() {
        push(home.join("scoop/shims"));
        push(home.join(".bun/bin"));
    }
    dirs
}

/// winget 便携包会把入口放在 `Packages/<包名>/`，部分包还会再嵌一层版本目录；
/// `%LOCALAPPDATA%\Programs` 下的常规安装同理。
#[cfg(windows)]
fn package_candidates(dir: &Path, names: &[String]) -> Vec<PathBuf> {
    let Ok(packages) = fs::read_dir(dir) else { return Vec::new(); };
    let mut candidates = Vec::new();
    for package in packages.flatten() {
        let package = package.path();
        if !package.is_dir() {
            continue;
        }
        for name in names {
            candidates.push(package.join(name));
        }
        let Ok(children) = fs::read_dir(&package) else { continue; };
        for child in children.flatten() {
            let child = child.path();
            if !child.is_dir() {
                continue;
            }
            for name in names {
                candidates.push(child.join(name));
            }
        }
    }
    candidates
}

fn dedupe_paths(candidates: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = std::collections::HashSet::new();
    candidates.into_iter().filter(|path| seen.insert(path.clone())).collect()
}

fn candidate_paths(tool: CliTool) -> Vec<PathBuf> {
    let names = executable_names(tool.binary(), cfg!(windows));
    let mut candidates = Vec::new();
    if let Ok(home) = home() {
        candidates.extend(names.iter().map(|name| home.join(".local/bin").join(name)));
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.extend(names.iter().map(|name| dir.join(name)));
        }
    }
    // npm 全局安装前缀不一定进入当前进程 PATH。
    if let Ok(prefix) = std::env::var("NPM_CONFIG_PREFIX") {
        candidates.extend(names.iter().map(|name| PathBuf::from(&prefix).join("bin").join(name)));
        candidates.extend(names.iter().map(|name| PathBuf::from(&prefix).join(name)));
    }
    // 安装器写入的目录不一定已经进入当前进程的 PATH（尤其 winget 的 WinGet\Links），
    // 因此显式补查常见安装位置与 winget 包目录。
    #[cfg(windows)]
    for dir in windows_install_dirs() {
        candidates.extend(names.iter().map(|name| dir.join(name)));
        if dir.file_name().is_some_and(|name| {
            let name = name.to_string_lossy();
            name.eq_ignore_ascii_case("Packages") || name.eq_ignore_ascii_case("Programs")
        }) {
            candidates.extend(package_candidates(&dir, &names));
        }
    }
    dedupe_paths(candidates)
}

/// 按平台规则构造某个已定位入口的命令；Windows 的 .cmd/.ps1 shim 需要代理。
pub(crate) fn executable_command(path: &Path, args: &[&str]) -> Command {
    #[cfg(windows)]
    {
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase());
        match extension.as_deref() {
            Some("cmd") | Some("bat") => {
                let mut command = Command::new("cmd.exe");
                command.arg("/C").arg(path).args(args);
                command
            }
            Some("ps1") => {
                let mut command = Command::new("powershell.exe");
                command
                    .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(path)
                    .args(args);
                command
            }
            _ => {
                let mut command = Command::new(path);
                command.args(args);
                command
            }
        }
    }
    #[cfg(not(windows))]
    {
        let mut command = Command::new(path);
        command.args(args);
        command
    }
}

fn detect_cli(tool: CliTool) -> Option<String> {
    detect_candidates(tool, candidate_paths(tool))
}

fn detect_candidates(tool: CliTool, candidates: Vec<PathBuf>) -> Option<String> {
    detect_executable_candidates(tool, candidates).map(|(_, version)| version)
}

fn detect_executable_candidates(tool: CliTool, candidates: Vec<PathBuf>) -> Option<(PathBuf, String)> {
    for path in candidates.into_iter().filter(|path| path.is_file()) {
        let mut command = version_command(&path);
        prepare_command(&mut command);
        let Ok(mut child) = command.stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { continue; };
        let mut tree = ProcessTree::attach(&child);
        if wait_for_child(&mut child, &mut tree, Duration::from_secs(5)).is_err() { continue; }
        if let Ok(output) = child.wait_with_output() {
            if let Some(version) = version_from_output(tool, &output) {
                return Some((path, version));
            }
        }
    }
    None
}

pub(crate) fn find_executable(tool: CliTool) -> Option<PathBuf> {
    detect_executable_candidates(tool, candidate_paths(tool)).map(|(path, _)| path)
}

fn status_from_snapshot(
    operation: Option<Operation>,
    version: Option<String>,
    error: Option<String>,
    update: Option<CliUpdate>,
    updated_version: Option<String>,
) -> CliStatus {
    let status = match operation {
        Some(Operation::Install) => "installing",
        Some(Operation::Update) => "updating",
        None if version.is_some() => "installed",
        None if error.is_some() => "failed",
        None => "notInstalled",
    };
    let update = update.map(|value| refresh_update_state(value, version.as_deref()));
    CliStatus { status, version, message: error, update, updated_version }
}

pub fn cli_status(tool: CliTool) -> Result<CliStatus, String> {
    let (operation, previous_version, error, update, updated_version) = {
        let state = installation(tool).lock().map_err(|_| "工具状态不可用".to_string())?;
        (state.operation, state.previous_version.clone(), state.error.clone(), state.update.clone(), state.updated_version.clone())
    };
    let version = if operation.is_some() { previous_version } else { detect_cli(tool) };
    Ok(status_from_snapshot(operation, version, error, update, updated_version))
}

pub fn environment() -> Result<Environment, String> {
    Ok(Environment {
        claude: cli_status(CliTool::Claude)?,
        codex: cli_status(CliTool::Codex)?,
        antigravity: cli_status(CliTool::Antigravity)?,
    })
}

pub async fn load_status(tool: CliTool, check_updates: bool) -> Result<CliStatus, AgentCliError> {
    let status = tokio::task::spawn_blocking(move || cli_status(tool)).await
        .map_err(|error| AgentCliError::Failure(error.to_string()))?
        .map_err(AgentCliError::Failure)?;
    if !check_updates { return Ok(status); }
    if matches!(status.status, "installing" | "updating") {
        return Err(AgentCliError::Conflict(format!("{} 正在安装或更新，请等待完成", tool.name())));
    }
    if tool == CliTool::Antigravity {
        let update = check_antigravity_update(status.version.as_deref()).await;
        return tokio::task::spawn_blocking(move || {
            {
                let mut state = installation(tool).lock().map_err(|_| "工具状态不可用".to_string())?;
                if state.operation.is_none() {
                    state.update = Some(update);
                }
            }
            cli_status(tool)
        }).await.map_err(|error| AgentCliError::Failure(error.to_string()))?
            .map_err(AgentCliError::Failure);
    }
    let source = SettingsService::get_settings().agent_download_source;
    let package = tool.package().ok_or_else(|| AgentCliError::Failure("该工具不支持 npm 版本源".into()))?;
    let update = check_update(package, status.version.as_deref(), tool.preview_tags(), source.registry()).await;
    tokio::task::spawn_blocking(move || {
        {
            let mut state = installation(tool).lock().map_err(|_| "工具状态不可用".to_string())?;
            // 其他页面可能已启动更新，迟到的检查结果不能覆盖进行中的任务。
            if state.operation.is_none() && SettingsService::get_settings().agent_download_source == source {
                state.update = Some(update);
            }
        }
        cli_status(tool)
    }).await.map_err(|error| AgentCliError::Failure(error.to_string()))?
        .map_err(AgentCliError::Failure)
}

fn update_target(current: Option<&str>, update: Option<&CliUpdate>) -> Result<String, AgentCliError> {
    let current = current.ok_or_else(|| AgentCliError::Failure("工具尚未安装，请先安装".into()))?;
    let target = update.and_then(|update| update.latest_version.as_deref())
        .ok_or_else(|| AgentCliError::Conflict("请先检查更新，再重试更新".into()))?;
    if compare_versions(target, current) != Some(std::cmp::Ordering::Greater) {
        return Err(AgentCliError::Conflict("当前版本已变化或没有可用更新，请重新检查更新".into()));
    }
    Ok(target.to_string())
}

/// 触发安装或更新：后台线程执行，立即返回当前状态（HTTP 层映射 202）。
pub async fn start_operation(tool: CliTool, operation: Operation) -> Result<CliStatus, AgentCliError> {
    let (target, source) = tokio::task::spawn_blocking(move || {
        let mut state = installation(tool).lock().map_err(|_| AgentCliError::Failure("工具状态不可用".into()))?;
        if state.operation.is_some() {
            return Err(AgentCliError::Conflict(format!("{} 正在安装或更新，请等待完成", tool.name())));
        }
        let current = detect_cli(tool);
        let target = if operation == Operation::Update {
            Some(update_target(current.as_deref(), state.update.as_ref())?)
        } else { None };
        state.operation = Some(operation);
        state.previous_version = current;
        state.error = None;
        state.updated_version = None;
        Ok((target, SettingsService::get_settings().agent_download_source))
    }).await.map_err(|error| AgentCliError::Failure(error.to_string()))??;
    // HTTP 立即返回，各工具使用独立任务锁，下载与安装均在阻塞线程池中运行。
    tokio::spawn(async move {
        let result = if tool == CliTool::Antigravity {
            match fetch_antigravity_manifest().await {
                Ok(manifest) => tokio::task::spawn_blocking(move || run_antigravity_install(&manifest, target.as_deref())).await
                    .unwrap_or_else(|error| Err(format!("工具任务异常：{error}"))),
                Err(error) => Err(error),
            }
        } else {
            tokio::task::spawn_blocking(move || run_install(tool, target.as_deref(), source)).await
                .unwrap_or_else(|error| Err(format!("工具任务异常：{error}")))
        };
        if let Ok(mut state) = installation(tool).lock() {
            state.operation = None;
            match result {
                Ok(version) => {
                    if operation == Operation::Update { state.updated_version = Some(version); }
                }
                Err(error) => {
                    state.error = Some(if operation == Operation::Update { format!("更新失败：{error}") } else { error });
                }
            }
        }
    });
    load_status(tool, false).await
}

struct InstallDirectory(PathBuf);
impl InstallDirectory {
    fn create(name: &str) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("terminal-buddy-{name}-{}", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        let mut builder = fs::DirBuilder::new();
        #[cfg(not(unix))]
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).map_err(|error| error.to_string())?;
        Ok(Self(path))
    }
}
impl Drop for InstallDirectory {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

/// 安装日志可能来自 curl（UTF-8）、PowerShell 重定向（中文 Windows 上通常是 GBK）
/// 或 UTF-16LE；先按 BOM / NUL 分布识别编码再解码，避免中文错误信息变成乱码。
fn decode_log(bytes: &[u8]) -> String {
    let text = if bytes.starts_with(&[0xFF, 0xFE]) {
        encoding_rs::UTF_16LE.decode(&bytes[2..]).0.into_owned()
    } else if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        String::from_utf8_lossy(&bytes[3..]).into_owned()
    } else if bytes.len() >= 8 && bytes.iter().take(256).filter(|byte| **byte == 0).count() > 64 {
        // 没有 BOM 的 UTF-16LE：ASCII 字符之间夹着大量 NUL。
        encoding_rs::UTF_16LE.decode(bytes).0.into_owned()
    } else {
        match std::str::from_utf8(bytes) {
            Ok(text) => text.to_string(),
            Err(_) => encoding_rs::GBK.decode(bytes).0.into_owned(),
        }
    };
    text.replace('\0', "").replace("\r\n", "\n").trim().to_string()
}

/// 读取日志的首尾片段：安装器的关键错误通常在开头（脚本的 Write-Error）
/// 或结尾（子进程退出前的输出），大文件不必整份读入。
fn read_log(path: &Path) -> String {
    const CHUNK: u64 = 32 * 1024;
    let Ok(mut file) = File::open(path) else { return String::new(); };
    let len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let mut bytes = Vec::new();
    if len <= CHUNK * 2 {
        let _ = file.read_to_end(&mut bytes);
    } else {
        let _ = (&mut file).take(CHUNK).read_to_end(&mut bytes);
        bytes.extend(b"\n...\n");
        if file.seek(SeekFrom::End(-(CHUNK as i64))).is_ok() {
            let mut tail = Vec::new();
            let _ = (&mut file).take(CHUNK).read_to_end(&mut tail);
            bytes.extend(&tail);
        }
    }
    decode_log(&bytes)
}

fn log_excerpt(path: &Path) -> String {
    const HEAD: usize = 1000;
    const TAIL: usize = 500;
    let text = read_log(path);
    if text.chars().count() <= HEAD + TAIL {
        return text;
    }
    let chars: Vec<char> = text.chars().collect();
    let head: String = chars[..HEAD].iter().collect();
    let tail: String = chars[chars.len() - TAIL..].iter().collect();
    format!("{head}\n…\n{tail}")
}

/// 临时目录会随 `InstallDirectory` 一起删除，失败日志先转存到数据目录，
/// 便于用户在重试前自行查看完整内容。
fn persist_install_log(name: &str, log: &Path) -> Option<PathBuf> {
    let dir = crate::services::PathService::require_data_dir().ok()?.join("logs");
    fs::create_dir_all(&dir).ok()?;
    let file_name = format!("agent-{}-install.log", name.to_ascii_lowercase().replace([' ', '/', '\\'], "-"));
    let destination = dir.join(file_name);
    fs::copy(log, &destination).ok()?;
    Some(destination)
}

fn install_failure(name: &str, reason: &str, log: &Path) -> String {
    let excerpt = log_excerpt(log);
    let saved = persist_install_log(name, log);
    let mut message = format!("{name} 安装失败（{reason}）");
    if !excerpt.is_empty() {
        message.push_str(&format!("：\n{excerpt}"));
    }
    if let Some(path) = saved {
        message.push_str(&format!("\n完整日志：{}", path.display()));
    }
    message
}

fn run_logged(name: &str, command: &mut Command, log: &Path, timeout: Duration) -> Result<(), String> {
    let file = File::create(log).map_err(|error| format!("无法创建安装日志：{error}"))?;
    prepare_command(command);
    command.stdout(file.try_clone().map_err(|error| error.to_string())?).stderr(file);
    let mut child = command.spawn().map_err(|error| format!("无法启动安装程序：{error}"))?;
    let mut tree = ProcessTree::attach(&child);
    let waited = wait_for_child(&mut child, &mut tree, timeout);
    let status = child.wait().map_err(|error| error.to_string())?;
    if let Err(error) = waited {
        return Err(install_failure(name, &error, log));
    }
    if !status.success() {
        let code = status.code().map(|value| value.to_string()).unwrap_or_else(|| "未知".into());
        return Err(install_failure(name, &format!("退出码 {code}"), log));
    }
    Ok(())
}

fn validate_installed_version(tool: CliTool, version: Option<String>, target: Option<&str>) -> Result<String, String> {
    let version = version.ok_or_else(|| format!("安装程序已结束，但 {} 未能正常运行，请检查环境后重试", tool.name()))?;
    if let Some(target) = target {
        if !matches!(compare_versions(&version, target), Some(std::cmp::Ordering::Equal | std::cmp::Ordering::Greater)) {
            return Err(format!("{} 当前版本仍为 {version}，未达到目标版本 {target}，请重试", tool.name()));
        }
    }
    Ok(version)
}

pub fn run_install(tool: CliTool, target: Option<&str>, source: AgentDownloadSource) -> Result<String, String> {
    // 更新必须重新执行安装器，不能命中已安装时的快捷返回。
    if target.is_none() {
        if let Some(version) = detect_cli(tool) { return Ok(version); }
    }
    if source == AgentDownloadSource::Npmmirror {
        return run_install_npm(tool, target, source);
    }
    #[cfg(unix)]
    return run_install_unix(tool, target);
    #[cfg(windows)]
    return run_install_windows(tool, target);
}

fn npm_install_command(npm: &Path) -> Command {
    let mut command = executable_command(npm, &["install", "--global"]);
    // 不依赖宿主机 npmrc 的 registry；生命周期脚本中的 npm 同样继承所选源。
    command.args([
        // 原生包体积较大，给下载留足时间；单次请求与重试仍有明确上限。
        "--fetch-timeout=120000", "--fetch-retries=1",
        "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=3000",
        "--no-audit", "--no-fund", "--include=optional", "--engine-strict",
    ]);
    command
}

fn npm_install_prefix() -> Result<PathBuf, String> {
    #[cfg(windows)]
    { Ok(home()?.join(".local/bin")) }
    #[cfg(not(windows))]
    { Ok(home()?.join(".local/share/terminal-buddy/npm")) }
}

/// npm 包确认可运行后才替换用户入口，避免原生安装器留下的旧版本抢占 PATH。
fn activate_npm_install(tool: CliTool, prefix: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let bin = home()?.join(".local/bin");
        fs::create_dir_all(&bin).map_err(|error| format!("安装目录不可写：{error}"))?;
        let staged = bin.join(format!(".{}-{}", tool.binary(), uuid::Uuid::new_v4()));
        symlink(prefix.join("bin").join(tool.binary()), &staged)
            .map_err(|error| format!("无法创建启动入口：{error}"))?;
        if let Err(error) = fs::rename(&staged, bin.join(tool.binary())) {
            let _ = fs::remove_file(&staged);
            return Err(format!("无法更新启动入口：{error}"));
        }
    }
    #[cfg(windows)]
    {
        // 同目录的 .exe 比 npm 的 .cmd 优先。保留旧原生版备份，之后由 npm shim 启动新版。
        let native = prefix.join(format!("{}.exe", tool.binary()));
        if native.is_file() {
            let backup = prefix.join(format!(".{}-native-{}.exe.bak", tool.binary(), uuid::Uuid::new_v4()));
            fs::rename(&native, &backup).map_err(|error| format!(
                "新版已下载，但无法替换旧版入口 {}，请关闭正在运行的 {} 后重试：{error}",
                native.display(), tool.name(),
            ))?;
        }
    }
    Ok(())
}

fn run_install_npm(tool: CliTool, target: Option<&str>, source: AgentDownloadSource) -> Result<String, String> {
    let npm = npm_command()?;
    let prefix = npm_install_prefix()?;
    let dir = InstallDirectory::create(tool.binary())?;
    let log = dir.0.join("install.log");
    let mut installer = npm_install_command(&npm);
    installer.arg(npm_package(tool, target)?)
        .arg("--prefix").arg(&prefix)
        .arg("--registry").arg(source.registry())
        // Claude 的 postinstall 必须执行，不能跳过安装脚本。
        .arg("--ignore-scripts=false")
        .env("NPM_CONFIG_PREFIX", &prefix)
        .env("NPM_CONFIG_REGISTRY", source.registry())
        .env("npm_config_registry", source.registry());
    run_logged(tool.name(), &mut installer, &log, Duration::from_secs(600))
        .map_err(|error| format!("下载源：{}\n{error}", source.registry()))?;
    #[cfg(windows)]
    let entry = prefix.join(format!("{}.cmd", tool.binary()));
    #[cfg(not(windows))]
    let entry = prefix.join("bin").join(tool.binary());
    validate_installed_version(tool, detect_candidates(tool, vec![entry]), target)?;
    activate_npm_install(tool, &prefix)?;
    validate_installed_version(tool, detect_cli(tool), target)
}

mod install;
use install::*;
pub(crate) use install::{run_antigravity_install};

#[cfg(test)]
mod tests;
