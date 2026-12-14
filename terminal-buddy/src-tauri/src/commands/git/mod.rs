use crate::commands::git_parse::{
    ensure_not_option_like, ensure_revision_arg, file_extension, find_history_ref,
    git_show_revision_file, git_status_entries, history_log_revisions, history_status_code,
    history_status_label, local_branch_ref, lookup_numstat, mark_configured_history_base_ref,
    normalize_commit_pathspec, normalize_history_revision, numstat_map, parse_commits,
    parse_history_files, parse_history_numstats, parse_history_refs, push_ref_if_missing,
    push_refspec, refs_by_revision, remote_refs_prefix, remote_tracking_ref, revision_range,
    status_label, GitStatusEntry, END_OF_OPTIONS,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use crate::runtime::{Emitter};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub(crate) const EMPTY_TREE_REVISION: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
static GIT_COMMANDS_STOPPED: AtomicBool = AtomicBool::new(false);

// 调用点全部在平台 cfg 之后（runtime.rs 的 headless shutdown 与 desktop.rs 的
// Windows 窗口过程），desktop+非 Windows 编译时呈现为 dead —— 实际已接线，
// 按审查 L-51 补消音，不要「接线」。
#[cfg_attr(all(feature = "desktop", not(windows)), allow(dead_code))]
pub(crate) fn stop_git_commands() {
    GIT_COMMANDS_STOPPED.store(true, Ordering::Release);
}

#[cfg(feature = "desktop")]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn resume_git_commands() {
    GIT_COMMANDS_STOPPED.store(false, Ordering::Release);
}

fn ensure_git_commands_allowed() -> Result<(), String> {
    if GIT_COMMANDS_STOPPED.load(Ordering::Acquire) {
        Err("系统正在退出，已取消 Git 操作".to_string())
    } else {
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepositoryStatus {
    repo_root: String,
    branch: String,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    changed_count: u32,
    staged_count: u32,
    unstaged_count: u32,
    untracked_count: u32,
    has_remote: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashItem {
    pub id: String,
    pub date: String,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    name: String,
    is_current: bool,
    is_remote: bool,
    upstream: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryRef {
    pub(crate) name: String,
    pub(crate) full_name: String,
    pub(crate) revision: String,
    pub(crate) kind: String,
    pub(crate) is_current: bool,
    pub(crate) is_upstream: bool,
    pub(crate) is_base: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryResult {
    commits: Vec<GitCommit>,
    refs: Vec<GitHistoryRef>,
    current_ref: Option<GitHistoryRef>,
    upstream_ref: Option<GitHistoryRef>,
    base_ref: Option<GitHistoryRef>,
    merge_base: Option<String>,
    ahead: u32,
    behind: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub(crate) hash: String,
    pub(crate) short_hash: String,
    pub(crate) parents: Vec<String>,
    pub(crate) refs: Vec<GitHistoryRef>,
    pub(crate) author: String,
    pub(crate) date: String,
    pub(crate) subject: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPullResult {
    command: String,
    output: String,
    old_head: Option<String>,
    new_head: Option<String>,
    updated_commits: Vec<GitCommit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushResult {
    command: String,
    output: String,
    remote: String,
    local_branch: String,
    remote_branch: String,
    outgoing_commits: Vec<GitCommit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushPreview {
    command: String,
    remote: String,
    local_branch: String,
    remote_branch: String,
    target_ref: String,
    target_exists: bool,
    commits: Vec<GitCommit>,
    warning: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushOptions {
    path: String,
    remote: String,
    local_branch: String,
    remote_branch: String,
    set_upstream: bool,
    follow_tags: bool,
    force_with_lease: bool,
    operation_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitPushOutputEvent {
    operation_id: String,
    chunk: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFile {
    path: String,
    extension: String,
    status: String,
    additions: u32,
    deletions: u32,
    staged: bool,
    untracked: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryFile {
    pub(crate) path: String,
    pub(crate) old_path: Option<String>,
    pub(crate) extension: String,
    pub(crate) status: String,
    pub(crate) status_code: String,
    pub(crate) additions: u32,
    pub(crate) deletions: u32,
    pub(crate) binary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryFileDiff {
    path: String,
    old_path: Option<String>,
    status: String,
    status_code: String,
    old_revision: String,
    new_revision: String,
    old_content: String,
    new_content: String,
    binary: bool,
}

struct GitCommandOutput {
    stdout: String,
    stderr: String,
}

fn git_cwd(path: &str) -> PathBuf {
    let path = PathBuf::from(path);
    if fs::metadata(&path)
        .map(|meta| meta.is_file())
        .unwrap_or(false)
    {
        path.parent().map(Path::to_path_buf).unwrap_or(path)
    } else {
        path
    }
}

fn discover_git_root(path: &str) -> Option<PathBuf> {
    let mut cwd = git_cwd(path);

    loop {
        let marker = cwd.join(".git");
        if marker.is_dir() || marker.is_file() {
            return Some(cwd);
        }

        if !cwd.pop() {
            return None;
        }
    }
}

pub(crate) fn run_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    Ok(run_git_capture(cwd, args)?.stdout.trim().to_string())
}

/// git 命令整体超时：网络 stall 时终止进程树，避免前端永久 pending。
const GIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(300);

struct GitRunOutput {
    status: std::process::ExitStatus,
    stdout: String,
    stderr: String,
    /// stdout/stderr 按到达序拼接，流式场景（push）最终展示文本
    combined: String,
}

/// git 子进程树的生命周期控制（实现见 `services::process_tree`，与 AI CLI 共用）。
///
/// git 会派生 ssh / git-remote-https / credential helper 等后代进程，它们继承了
/// stdout/stderr 管道写端：只 kill 直接子进程，管道不会关闭，reader 线程就永远读不到
/// EOF。此前用 `taskkill /PID <pid> /T /F` 按 PID 杀树，而 PID 在子进程退出后会被系统
/// 复用——父进程先退出时 `/T` 会沿着已复用的 PID 找错对象，可能杀掉无关进程。
type GitProcessTree = crate::services::process_tree::ProcessTree;

/// 进程输出块：stdout/stderr 共用一条通道，保留跨流到达序（push 流式展示依赖此顺序）。
enum GitChunk {
    Stdout(String),
    Stderr(String),
}

fn accept_git_chunk(
    chunk: GitChunk,
    stdout: &mut String,
    stderr: &mut String,
    combined: &mut String,
    on_chunk: &mut Option<&dyn Fn(&str)>,
) {
    let text = match &chunk {
        GitChunk::Stdout(text) => {
            stdout.push_str(text);
            text
        }
        GitChunk::Stderr(text) => {
            stderr.push_str(text);
            text
        }
    };
    combined.push_str(text);
    if let Some(callback) = on_chunk.as_deref() {
        callback(text);
    }
}

fn drain_git_channel(
    rx: &mpsc::Receiver<GitChunk>,
    stdout: &mut String,
    stderr: &mut String,
    combined: &mut String,
    on_chunk: &mut Option<&dyn Fn(&str)>,
) {
    while let Ok(chunk) = rx.try_recv() {
        accept_git_chunk(chunk, stdout, stderr, combined, on_chunk);
    }
}

/// reader 收尾等待的上限。git 已退出，剩下的只是把管道里的残留读完；超过这个时间说明
/// 还有后代进程握着管道写端。
const GIT_READER_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

enum GitDrainOutcome {
    /// 两个 reader 都结束（通道全部发送端已释放）。
    Completed,
    TimedOut,
    Cancelled,
}

/// 有上限地等待 reader 线程读完。
///
/// 不能用 `JoinHandle::join()`：git 主进程退出后，握着 stdout/stderr 写端的后代进程
/// （ssh、credential helper）会让 reader 阻塞在 read 上，join 就是无上限等待，请求线程
/// 随之永久挂住。父进程未克隆保留 `tx`（一份 clone 给 stdout、原件 move 给 stderr），
/// 所以 `Disconnected` 精确等价于「两个 reader 都退出了」。
fn drain_git_channel_until(
    rx: &mpsc::Receiver<GitChunk>,
    timeout: Duration,
    stdout: &mut String,
    stderr: &mut String,
    combined: &mut String,
    on_chunk: &mut Option<&dyn Fn(&str)>,
) -> GitDrainOutcome {
    let deadline = Instant::now() + timeout;
    loop {
        if GIT_COMMANDS_STOPPED.load(Ordering::Acquire) {
            return GitDrainOutcome::Cancelled;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return GitDrainOutcome::TimedOut;
        }
        // 单次等待封顶 100ms，保证退出开关能被及时轮询到。
        match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
            Ok(chunk) => accept_git_chunk(chunk, stdout, stderr, combined, on_chunk),
            Err(mpsc::RecvTimeoutError::Disconnected) => return GitDrainOutcome::Completed,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

/// 统一执行 git 命令：双流 reader 防管道满阻塞，整体超时（GIT_COMMAND_TIMEOUT）或
/// 系统退出开关置位（stop_git_commands）时终止进程树。`on_chunk` 非空时逐块转发
/// 输出事件（push 流式进度场景）。
fn run_git_process(
    cwd: &Path,
    args: &[&str],
    mut on_chunk: Option<&dyn Fn(&str)>,
) -> Result<GitRunOutput, String> {
    ensure_git_commands_allowed()?;
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|e| format!("无法运行 git：{}", e))?;
    let mut process_tree = GitProcessTree::attach(&child);
    let (tx, rx) = mpsc::channel::<GitChunk>();
    if let Some(stdout) = child.stdout.take() {
        spawn_git_output_reader(stdout, tx.clone(), GitChunk::Stdout);
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_git_output_reader(stderr, tx, GitChunk::Stderr);
    }

    let started_at = Instant::now();
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut combined = String::new();
    let status = loop {
        drain_git_channel(&rx, &mut stdout, &mut stderr, &mut combined, &mut on_chunk);
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("读取 git 状态失败：{}", e))?
        {
            break status;
        }
        if GIT_COMMANDS_STOPPED.load(Ordering::Acquire)
            || started_at.elapsed() >= GIT_COMMAND_TIMEOUT
        {
            process_tree.terminate(&mut child);
            let _ = child.wait();
            return Err(if GIT_COMMANDS_STOPPED.load(Ordering::Acquire) {
                "系统正在退出，已取消 Git 操作".to_string()
            } else {
                format!(
                    "git {:?} 执行超时（{} 秒），已终止",
                    args,
                    GIT_COMMAND_TIMEOUT.as_secs()
                )
            });
        }
        std::thread::sleep(Duration::from_millis(50));
    };

    // git 已退出，但后代进程可能还握着管道写端。等待有上限；超时/取消时终止整棵进程树
    // 并返回错误——此时输出必然是截断的，而调用方会去解析它，静默给出半截数据比明确
    // 报错更危险。
    match drain_git_channel_until(
        &rx,
        GIT_READER_DRAIN_TIMEOUT,
        &mut stdout,
        &mut stderr,
        &mut combined,
        &mut on_chunk,
    ) {
        GitDrainOutcome::Completed => {}
        GitDrainOutcome::Cancelled => {
            process_tree.terminate(&mut child);
            return Err("系统正在退出，已取消 Git 操作".to_string());
        }
        GitDrainOutcome::TimedOut => {
            process_tree.terminate(&mut child);
            return Err(format!(
                "git {:?} 已结束，但仍有子进程占用输出管道超过 {} 秒，输出不完整。\
                 已终止相关进程，请重试；若持续出现，请检查是否有 ssh 或凭据助手进程卡住。",
                args,
                GIT_READER_DRAIN_TIMEOUT.as_secs()
            ));
        }
    }

    Ok(GitRunOutput {
        status,
        stdout,
        stderr,
        combined,
    })
}

fn git_failure_error(args: &[&str], status: std::process::ExitStatus) -> String {
    format!("git {:?} 退出码 {}", args, status.code().unwrap_or(-1))
}

/// 统一失败分支：优先返回 stderr，其次 stdout，最后退出码。
fn git_output_error(output: &GitRunOutput, args: &[&str]) -> Result<(), String> {
    let stdout = output.stdout.trim().to_string();
    let stderr = output.stderr.trim().to_string();
    if !stderr.is_empty() {
        Err(stderr)
    } else if !stdout.is_empty() {
        Err(stdout)
    } else {
        Err(git_failure_error(args, output.status))
    }
}

fn run_git_capture(cwd: &Path, args: &[&str]) -> Result<GitCommandOutput, String> {
    let output = run_git_process(cwd, args, None)?;
    if !output.status.success() {
        git_output_error(&output, args)?;
    }
    Ok(GitCommandOutput {
        stdout: output.stdout.trim().to_string(),
        stderr: output.stderr.trim().to_string(),
    })
}

pub(crate) fn run_git_stdout_raw(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = run_git_process(cwd, args, None)?;
    if !output.status.success() {
        git_output_error(&output, args)?;
    }
    Ok(output.stdout)
}

fn combine_git_output(output: &GitCommandOutput) -> String {
    normalize_git_output(&[output.stdout.as_str(), output.stderr.as_str()])
}

fn normalize_git_output(parts: &[&str]) -> String {
    parts
        .join("\n")
        .replace('\r', "\n")
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn emit_git_push_chunk(app: &crate::runtime::AppHandle, operation_id: Option<&str>, chunk: &str) {
    let Some(operation_id) = operation_id else {
        return;
    };
    if chunk.is_empty() {
        return;
    }

    let _ = app.emit(
        "git_push_output",
        GitPushOutputEvent {
            operation_id: operation_id.to_string(),
            chunk: chunk.to_string(),
        },
    );
}

/// 读线程只负责把管道内容送进通道，不再返回 JoinHandle：收尾等待改由
/// `drain_git_channel_until` 通过通道断开来判定，避免无上限 join。
fn spawn_git_output_reader<R>(
    mut reader: R,
    tx: mpsc::Sender<GitChunk>,
    variant: fn(String) -> GitChunk,
) where
    R: Read + Send + 'static,
{
    std::thread::spawn(move || {
        let mut buffer = [0_u8; 4096];
        // 跨块 UTF-8 累积解码（审查 M-12）：多字节字符横跨读取边界时，
        // 两个半字符各变 U+FFFD——中文文件名/内容损坏后，后续按坏路径提交失败。
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(size) => {
                    pending.extend_from_slice(&buffer[..size]);
                    let decoded = match std::str::from_utf8(&pending) {
                        Ok(text) => {
                            let text = text.to_string();
                            pending.clear();
                            text
                        }
                        Err(error) => {
                            let valid = error.valid_up_to();
                            let mut text = String::from_utf8_lossy(&pending[..valid]).into_owned();
                            match error.error_len() {
                                // 确定非法的字节序列：替换为 U+FFFD 后越过，
                                // 否则会滞留在 pending 里永远清不掉。
                                Some(bad) => {
                                    text.push('\u{FFFD}');
                                    pending.drain(..valid + bad);
                                }
                                // 尾部只是不完整（属于下一块的开头），保留待拼。
                                None => {
                                    pending.drain(..valid);
                                }
                            }
                            text
                        }
                    };
                    if decoded.is_empty() {
                        continue;
                    }
                    let _ = tx.send(variant(decoded.replace('\r', "\n")));
                }
                Err(_) => break,
            }
        }
        // 收尾冲刷残留（流末尾的孤立字节按 lossy 呈现）。
        if !pending.is_empty() {
            let chunk = String::from_utf8_lossy(&pending).replace('\r', "\n");
            let _ = tx.send(variant(chunk));
        }
    });
}

/// 流式执行结果转 push 输出：成功返回归一化全文，失败带完整输出或退出码。
fn git_push_run_output(output: GitRunOutput, args: &[&str]) -> Result<String, String> {
    let normalized = normalize_git_output(&[output.combined.as_str()]);
    if output.status.success() {
        Ok(normalized)
    } else if !normalized.is_empty() {
        Err(normalized)
    } else {
        Err(git_failure_error(args, output.status))
    }
}

fn repo_root_for_path(path: &str) -> Result<Option<PathBuf>, String> {
    let Some(discovered_root) = discover_git_root(path) else {
        return Ok(None);
    };

    match run_git(&discovered_root, &["rev-parse", "--show-toplevel"]) {
        Ok(root) if !root.is_empty() => Ok(Some(PathBuf::from(root))),
        Ok(_) => Ok(Some(discovered_root)),
        Err(err) if err.starts_with("无法运行 git") => Err(err),
        Err(_) => Ok(Some(discovered_root)),
    }
}

pub(crate) fn require_repo_root(path: &str) -> Result<PathBuf, String> {
    repo_root_for_path(path)?.ok_or_else(|| "当前目录不是 Git 仓库".to_string())
}

async fn git_task<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    crate::runtime::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("Git 后台任务失败：{}", e))?
}

fn current_branch(root: &Path) -> String {
    let branch = run_git(root, &["branch", "--show-current"]).unwrap_or_default();
    if !branch.is_empty() {
        return branch;
    }

    let short_hash = run_git(root, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
    if short_hash.is_empty() {
        "未提交".to_string()
    } else {
        format!("HEAD@{}", short_hash)
    }
}

fn head_hash(root: &Path) -> Option<String> {
    run_git(root, &["rev-parse", "--verify", "HEAD"])
        .ok()
        .filter(|value| !value.is_empty())
}

fn empty_git_history_result() -> GitHistoryResult {
    GitHistoryResult {
        commits: Vec::new(),
        refs: Vec::new(),
        current_ref: None,
        upstream_ref: None,
        base_ref: None,
        merge_base: None,
        ahead: 0,
        behind: 0,
    }
}



fn git_log_commits<S: AsRef<str>>(root: &Path, args: &[S]) -> Result<Vec<GitCommit>, String> {
    let arg_refs = args.iter().map(|arg| arg.as_ref()).collect::<Vec<_>>();
    let output = run_git(root, &arg_refs)?;
    Ok(parse_commits(&output, None))
}

fn parse_ahead_behind(root: &Path, upstream: Option<&str>) -> (u32, u32) {
    if upstream.is_none() {
        return (0, 0);
    }

    let counts = run_git(
        root,
        &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
    )
    .unwrap_or_default();
    let mut parts = counts.split_whitespace();
    let ahead = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let behind = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    (ahead, behind)
}

fn parse_status_counts(entries: &[GitStatusEntry]) -> (u32, u32, u32, u32) {
    let mut changed = 0;
    let mut staged = 0;
    let mut unstaged = 0;
    let mut untracked = 0;

    for entry in entries {
        changed += 1;
        if entry.x == '?' && entry.y == '?' {
            untracked += 1;
            continue;
        }

        if entry.x != ' ' {
            staged += 1;
        }
        if entry.y != ' ' {
            unstaged += 1;
        }
    }

    (changed, staged, unstaged, untracked)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_git_repository_status(
    path: String,
) -> Result<Option<GitRepositoryStatus>, String> {
    git_task(move || get_git_repository_status_impl(path)).await
}

pub(crate) fn get_git_repository_status_impl(path: String) -> Result<Option<GitRepositoryStatus>, String> {
    let Some(root) = repo_root_for_path(&path)? else {
        return Ok(None);
    };

    let branch = current_branch(&root);
    let upstream = upstream_short_name(&root);
    let (ahead, behind) = parse_ahead_behind(&root, upstream.as_deref());
    let status_entries = git_status_entries(&root).unwrap_or_default();
    let (changed_count, staged_count, unstaged_count, untracked_count) =
        parse_status_counts(&status_entries);
    let has_remote = run_git(&root, &["remote"])
        .map(|output| !output.trim().is_empty())
        .unwrap_or(false);

    Ok(Some(GitRepositoryStatus {
        repo_root: root.to_string_lossy().to_string(),
        branch,
        upstream,
        ahead,
        behind,
        changed_count,
        staged_count,
        unstaged_count,
        untracked_count,
        has_remote,
    }))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_list_branches(path: String) -> Result<Vec<GitBranch>, String> {
    git_task(move || git_list_branches_impl(path)).await
}

include!("ops.rs");
include!("history.rs");

#[cfg(test)]
mod tests;
