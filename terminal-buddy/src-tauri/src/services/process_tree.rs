//! 子进程树的统一终止：Windows 用 Job Object，不再 spawn `taskkill`。
//!
//! 此前 Windows 侧用 `taskkill /T /F /PID <pid>` 结束 CLI 进程树，有两个硬伤：
//! - TB 是 GUI 子系统程序（`windows_subsystem = "windows"`），spawn 控制台程序会
//!   弹出黑色控制台窗口，并在进程已自然退出时打出 `ERROR: The process ... not found`
//!   之类的提示——关闭 TB 时用户看到的就是这个报错；
//! - 父进程先退出后 PID 会被系统复用，`/T` 沿已复用的 PID 找错对象，可能杀掉无关进程。
//!
//! Job Object 是纯内核句柄操作：spawn 后立即把子进程加入 job，`TerminateJobObject`
//! 一次性结束整棵树，`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 保证 Drop 关闭句柄时
//! 残留后代也被回收——包括 TB 自身被任务管理器强杀、崩溃或断电式退出：内核关闭
//! 进程句柄表时最后一个 job 句柄随之关闭，树内所有进程都会被系统回收。已知固有
//! 窗口：spawn 到 `AssignProcessToJobObject` 之间派生的后代会逃出 job；消除它需要
//! `CREATE_SUSPENDED` + 恢复主线程的额外机制，这里按可接受的残余风险处理。
//!
//! Unix 侧不建 job：PTY/CLI 进程组与 PTY 会话由 `kill_unix_terminal_tree` 清理，
//! `ProcessTree::terminate` 同时补发 `-child.id()` 进程组信号与 `child.kill()`。

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;

/// 一个子进程的树生命周期。必须在 `spawn` 之后立即构造，并和 `Child` 同生共死。
pub(crate) struct ProcessTree {
    #[cfg(windows)]
    job: Option<windows::Win32::Foundation::HANDLE>,
}

impl Default for ProcessTree {
    fn default() -> Self {
        Self {
            #[cfg(windows)]
            job: None,
        }
    }
}

// Windows 内核句柄没有线程亲和性：`ProcessTree` 独占该 HANDLE，只会整体 move 到
// 回收线程，并在 Drop 时关闭一次，因此跨线程转移所有权是安全的。实时会话的
// `Process::drop` 正是在独立线程里终止进程树，需要这个 `Send`。
#[cfg(windows)]
unsafe impl Send for ProcessTree {}

impl ProcessTree {
    /// spawn 之后立即调用。建 job 失败（老系统、权限受限）时退化为只杀直接子进程。
    pub(crate) fn attach(child: &std::process::Child) -> Self {
        #[cfg(windows)]
        {
            Self::attach_raw_handle(child.as_raw_handle())
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Self::default()
        }
    }

    /// 按已持有的进程句柄加入 Job Object（如 PTY 的 `portable_pty::Child` 或 handoff client）。
    #[cfg(windows)]
    pub(crate) fn attach_raw_handle(
        proc_handle: std::os::windows::io::RawHandle,
    ) -> Self {
        use windows::Win32::Foundation::HANDLE;
        Self::attach_handle(HANDLE(proc_handle as _))
    }

    #[cfg(windows)]
    fn attach_handle(
        proc_handle: windows::Win32::Foundation::HANDLE,
    ) -> Self {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let Ok(job) = (unsafe { CreateJobObjectW(None, None) }) else {
            return Self::default();
        };
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        }
        .is_ok();
        // Windows 8 起支持嵌套 job，子进程已在别的 job 里也能加入成功。
        let assigned = unsafe { AssignProcessToJobObject(job, proc_handle) }.is_ok();
        if configured && assigned {
            Self { job: Some(job) }
        } else {
            unsafe { let _ = CloseHandle(job); }
            Self { job: None }
        }
    }

    /// 同步终止 Job 内全部进程（非阻塞）。返回是否成功发出终止；无 job 时返回
    /// `false`，由调用方退回 `child.kill()`。
    pub(crate) fn terminate_job(&mut self) -> bool {
        #[cfg(windows)]
        if let Some(job) = self.job {
            use windows::Win32::System::JobObjects::TerminateJobObject;
            return unsafe { TerminateJobObject(job, 1) }.is_ok();
        }
        false
    }

    /// 终止整棵进程树（非阻塞，可在 Drop / 退出路径同步调用）：Windows 先走
    /// `TerminateJobObject`，失败或未建 job 时退回 `child.kill()`；Unix 同时向
    /// `-child.id()` 进程组与 `child` 本身发 SIGKILL（纯系统调用，不 fork `kill`）。
    pub(crate) fn terminate(&mut self, child: &mut std::process::Child) {
        if self.terminate_job() {
            return;
        }
        #[cfg(unix)]
        {
            // child.id() 是刚创建的独立 pid：若它是进程组组长（process_group(0)）
            // 则整组被杀；若不是组长则 ESRCH 无害返回，绝不会命中调用者自身进程组。
            unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
        }
        let _ = child.kill();
    }
}

/// 终止 PTY 终端里整个会话的进程：外壳 bash/cmd 死亡并不代表前台运行的
/// `claude` 死亡——作业控制会把前台 CLI 放进独立进程组，而外壳死后会话成员
/// 只是被 reparent，session id 不变。这里同时覆盖：
/// 1. PTY 当前前台进程组（`tcgetpgrp`）；
/// 2. 外壳自身进程组（`-shell_pid`）；
/// 3. Linux 下 `/proc` 中 session == shell_pid 的全部成员 + shell 的后代（兜底
///    改过进程组或 setsid 的子任务）。
/// 全部使用同步非阻塞 SIGKILL；跳过了调用者自身进程组与 PID，不会误杀 TB。
#[cfg(unix)]
pub(crate) fn kill_unix_terminal_tree(
    shell_pid: Option<u32>,
    master_fd: Option<std::os::unix::io::RawFd>,
) {
    let own_pgid = unsafe { libc::getpgrp() };
    #[cfg(target_os = "linux")]
    let own_pid = std::process::id() as i32;
    if let Some(fd) = master_fd {
        let fg_pgid = unsafe { libc::tcgetpgrp(fd) };
        if fg_pgid > 1 && fg_pgid != own_pgid {
            unsafe { libc::kill(-fg_pgid, libc::SIGKILL) };
        }
    }
    let Some(shell_pid) = shell_pid.filter(|pid| *pid > 1) else {
        return;
    };
    let sid = shell_pid as i32;
    if sid != own_pgid {
        unsafe { libc::kill(-sid, libc::SIGKILL) };
    }
    #[cfg(target_os = "linux")]
    {
        let entries = read_linux_proc_entries();
        let targets = collect_session_and_descendants(&entries, sid, own_pid);
        let targets = collect_session_and_descendants(&entries, sid, own_pid);
        // 后代先杀，减少父进程在被杀前继续 fork 新任务的窗口。
        for pid in collect_session_and_descendants(&entries, sid, own_pid).into_iter().rev() {
            if pid > 1 && pid != own_pid {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
    }
}

/// 解析 `/proc/<pid>/stat` 内容：返回 `(pid, ppid, session)`。
/// comm 字段允许包含空格与括号，因此从最后一个 `)` 之后切分：
/// 其后依次为 state(0), ppid(1), pgrp(2), session(3)。
#[cfg(any(target_os = "linux", test))]
fn parse_linux_proc_stat(stat: &str) -> Option<(i32, i32, i32)> {
    let pid = stat.get(..stat.find('(')?)?.trim().parse::<i32>().ok()?;
    let end = stat.rfind(')')?;
    let mut fields = stat[end + 1..].split_whitespace();
    let _state = fields.next()?;
    let ppid = fields.next()?.parse::<i32>().ok()?;
    let _pgrp = fields.next()?;
    let session = fields.next()?.parse::<i32>().ok()?;
    Some((pid, ppid, session))
}

#[cfg(target_os = "linux")]
fn read_linux_proc_entries() -> Vec<(i32, i32, i32)> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let stat = std::fs::read_to_string(entry.path().join("stat")).ok()?;
            parse_linux_proc_stat(&stat)
        })
        .collect()
}

/// 纯函数：收集 session == root_pid 的所有成员，以及 root_pid 的全部 PPID 后代，
/// 按 BFS 发现顺序返回 pid（父先于子，调用方逆序即「先子后父」）。
/// 调用者 `own_pid` 与 PID<=1 不进入结果，visited 防 PID 环/重复。
#[cfg(any(target_os = "linux", test))]
fn collect_session_and_descendants(
    entries: &[(i32, i32, i32)],
    root_pid: i32,
    own_pid: i32,
) -> Vec<i32> {
    let mut children_by_parent = std::collections::HashMap::new();
    for (pid, ppid, _) in entries {
        children_by_parent.entry(*ppid).or_insert_with(Vec::new).push(*pid);
    }
    let mut visited = std::collections::HashSet::new();
    visited.insert(own_pid);
    let mut result = Vec::new();
    let mut queue = std::collections::VecDeque::new();
    if root_pid > 1 && root_pid != own_pid {
        queue.push_back(root_pid);
    }
    // 同时把属于该 session 的成员加入队列（覆盖 root 已退出后被 reparent 的孤儿）。
    for (pid, _, session) in entries {
        if *session == root_pid && *pid != own_pid && *pid > 1 {
            queue.push_back(*pid);
        }
    }
    while let Some(pid) = queue.pop_front() {
        if !visited.insert(pid) {
            continue;
        }
        result.push(pid);
        if let Some(children) = children_by_parent.get(&pid) {
            for child in children {
                if !visited.contains(child) {
                    queue.push_back(*child);
                }
            }
        }
    }
    result
}

#[cfg(windows)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        if let Some(job) = self.job.take() {
            // KILL_ON_JOB_CLOSE：最后一个句柄关闭即回收所有仍存活的后代。
            unsafe { let _ = windows::Win32::Foundation::CloseHandle(job); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_stat_with_parens_and_spaces_in_comm() {
        assert_eq!(
            parse_linux_proc_stat("1234 (claude (node)) S 1200 1230 1200 34816"),
            Some((1234, 1200, 1200))
        );
        assert_eq!(
            parse_linux_proc_stat("42 (bash) S 1 42 42 0"),
            Some((42, 1, 42))
        );
        assert_eq!(parse_linux_proc_stat("broken"), None);
    }

    #[test]
    fn session_and_descendant_scan_covers_reparented_orphans_and_skips_self() {
        // session 1200 的成员（含 root 1200 已退出后 ppid=1 的孤儿 1300）+
        // root 派生但 setsid 改过会话的后代 1400/1500；99999 是调用者自身须排除。
        let entries = vec![
            (1300, 1, 1200),
            (1400, 1200, 1400),
            (1500, 1400, 1400),
            (99999, 1200, 1200),
            (2000, 1, 2000),
        ];
        let targets = collect_session_and_descendants(&entries, 1200, 99999);
        assert!(targets.contains(&1300));
        assert!(targets.contains(&1400));
        assert!(targets.contains(&1500));
        assert!(!targets.contains(&99999));
        assert!(!targets.contains(&2000));
        let pos_1400 = targets.iter().position(|p| *p == 1400).unwrap();
        let pos_1500 = targets.iter().position(|p| *p == 1500).unwrap();
        assert!(pos_1400 < pos_1500, "子进程必须出现在父进程之后以便逆序先杀子");
    }

    #[cfg(windows)]
    #[test]
    fn job_object_terminates_whole_child_tree() {
        use std::time::{Duration, Instant};
        // cmd 派生一个独立 ping 子进程后自身等待；TerminateJobObject 必须连孙进程一起杀。
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "ping -n 30 127.0.0.1 >nul"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn cmd");
        let root_pid = child.id();
        // 必须先 attach 再等孙进程出现：attach 之前已派生的后代不会追溯进 job。
        let mut tree = ProcessTree::attach(&child);
        let find_ping_child = || {
            crate::commands::claude_session::get_all_processes()
                .into_iter()
                .find(|(_, ppid, name)| *ppid == root_pid && name == "ping.exe")
                .map(|(pid, _, _)| pid)
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        let ping_pid = loop {
            if let Some(pid) = find_ping_child() {
                break pid;
            }
            assert!(Instant::now() < deadline, "未等到 cmd 派生 ping 孙进程");
            std::thread::sleep(Duration::from_millis(50));
        };

        assert!(tree.terminate_job());
        let status = child.wait().expect("wait cmd");
        assert!(!status.success());

        let gone_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let still_alive = crate::commands::claude_session::get_all_processes()
                .into_iter()
                .any(|(pid, _, _)| pid == ping_pid);
            if !still_alive {
                break;
            }
            assert!(Instant::now() < gone_deadline, "孙进程 ping.exe (pid={ping_pid}) 未被 Job Object 回收");
            std::thread::sleep(Duration::from_millis(50));
        }
        drop(tree);
    }
}
