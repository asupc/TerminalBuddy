use super::{
    build_commit_args, build_push_args, drain_git_channel_until, ensure_repo_relative_path,
    looks_binary, push_log_args, GitDrainOutcome, GitPushOptions,
};
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn push_options() -> GitPushOptions {
    GitPushOptions {
        path: String::new(),
        remote: "origin".to_string(),
        local_branch: "main".to_string(),
        remote_branch: "main".to_string(),
        set_upstream: false,
        follow_tags: false,
        force_with_lease: false,
        operation_id: None,
    }
}

#[test]
fn build_commit_args_limits_commit_to_selected_paths() {
    let paths = vec!["src/a.ts".to_string(), "src/b.ts".to_string()];
    assert_eq!(
        build_commit_args("feat: update", false, &paths),
        vec!["commit", "-m", "feat: update", "--", "src/a.ts", "src/b.ts"]
    );
    assert_eq!(
        build_commit_args("fix: amend", true, &paths),
        vec!["commit", "--amend", "-m", "fix: amend", "--", "src/a.ts", "src/b.ts"]
    );
}

#[test]
fn build_commit_args_amend_without_paths_keeps_message_only_amend() {
    assert_eq!(
        build_commit_args("docs: reword", true, &[]),
        vec!["commit", "--amend", "-m", "docs: reword"]
    );
}

#[test]
fn build_push_args_puts_end_of_options_before_remote_and_refspec() {
    let args = build_push_args(&push_options(), "origin", "main", "main").unwrap();
    assert_eq!(
        args,
        vec![
            "push",
            "-v",
            "--progress",
            "--end-of-options",
            "origin",
            "refs/heads/main:refs/heads/main",
        ]
    );
}

#[test]
fn build_push_args_keeps_options_ahead_of_the_terminator() {
    let mut options = push_options();
    options.set_upstream = true;
    options.follow_tags = true;
    options.force_with_lease = true;
    let args = build_push_args(&options, "origin", "feat/a", "feat/a").unwrap();
    let terminator = args.iter().position(|arg| arg == "--end-of-options").unwrap();
    for flag in ["-u", "--follow-tags", "--force-with-lease"] {
        let index = args.iter().position(|arg| arg == flag).unwrap();
        assert!(index < terminator, "{} 必须排在选项终止符之前", flag);
    }
    assert_eq!(args[terminator + 1], "origin");
    assert_eq!(args[terminator + 2], "refs/heads/feat/a:refs/heads/feat/a");
}

/// `--receive-pack=<prog>` 形状的分支名会让 git push 执行本地程序。
#[test]
fn build_push_args_neutralizes_option_shaped_branch_names() {
    let args = build_push_args(&push_options(), "origin", "main", "--receive-pack=calc.exe")
        .unwrap();
    assert!(args.iter().all(|arg| arg != "--receive-pack=calc.exe"));
    assert_eq!(
        args.last().unwrap(),
        "refs/heads/main:refs/heads/--receive-pack=calc.exe"
    );
    let bad_remote = build_push_args(&push_options(), "--upload-pack=calc.exe", "main", "main");
    assert!(bad_remote.is_err());
}

/// 这里必须用完整 ref 而不是 `--end-of-options`：调用方随后追加 `--not`，
/// 实测 git 会报 `option '--not' must come before non-option arguments`。
#[test]
fn push_log_args_uses_full_refs_without_option_terminator() {
    let args = push_log_args("refs/heads/main", "refs/remotes/origin/main", true).unwrap();
    assert!(args.iter().all(|arg| arg != "--end-of-options"));
    assert_eq!(args.last().unwrap(), "refs/remotes/origin/main..refs/heads/main");

    let args = push_log_args("refs/heads/main", "refs/remotes/origin/main", false).unwrap();
    assert_eq!(args.last().unwrap(), "refs/heads/main");

    let bad_local =
        push_log_args("--output=audit-output.txt", "refs/remotes/origin/main", false);
    assert!(bad_local.is_err());
}

#[test]
fn drain_completes_when_all_readers_exit() {
    let (tx, rx) = mpsc::channel();
    tx.send(super::GitChunk::Stdout("hello".to_string())).unwrap();
    drop(tx);

    let (mut out, mut err, mut all) = (String::new(), String::new(), String::new());
    let outcome = drain_git_channel_until(
        &rx,
        Duration::from_secs(5),
        &mut out,
        &mut err,
        &mut all,
        &mut None,
    );

    assert!(matches!(outcome, GitDrainOutcome::Completed));
    assert_eq!(out, "hello");
    assert_eq!(all, "hello");
}

/// 后代进程握着管道写端时 reader 永远读不到 EOF；等待必须有上限，
/// 不能像旧实现那样无上限 join 把请求线程挂死。
#[test]
fn drain_times_out_while_a_reader_still_holds_the_pipe() {
    let (tx, rx) = mpsc::channel::<super::GitChunk>();
    let started = Instant::now();

    let (mut out, mut err, mut all) = (String::new(), String::new(), String::new());
    let outcome = drain_git_channel_until(
        &rx,
        Duration::from_millis(200),
        &mut out,
        &mut err,
        &mut all,
        &mut None,
    );

    assert!(matches!(outcome, GitDrainOutcome::TimedOut));
    assert!(started.elapsed() >= Duration::from_millis(200));
    assert!(started.elapsed() < Duration::from_secs(5));
    drop(tx);
}

#[test]
fn worktree_diff_rejects_paths_outside_the_repository() {
    assert!(ensure_repo_relative_path("src/main.ts").is_ok());
    assert!(ensure_repo_relative_path("a/b/c.rs").is_ok());
    assert!(ensure_repo_relative_path("../outside.txt").is_err());
    assert!(ensure_repo_relative_path("a/../../outside.txt").is_err());
    assert!(ensure_repo_relative_path("").is_ok());
}

#[test]
fn worktree_diff_detects_binary_content() {
    assert!(!looks_binary(b"plain text\n"));
    assert!(!looks_binary("中文内容".as_bytes()));
    assert!(looks_binary(b"PNG\0rest"));
    // 只检查开头 8000 字节，尾部 NUL 不影响文本判定。
    let mut late_nul = vec![b'a'; 9000];
    late_nul[8500] = 0;
    assert!(!looks_binary(&late_nul));
}

/// 真实仓库里的工作区 diff：旧内容取 HEAD，新内容取工作区，未跟踪文件旧内容为空。
#[test]
#[cfg(unix)]
fn worktree_diff_reads_head_and_working_tree() {
    use std::fs;
    use std::process::Command;

    let dir = std::env::temp_dir().join(format!("tb-worktree-diff-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let run_git = |args: &[&str]| {
        let output = Command::new("git").args(args).current_dir(&dir).output().unwrap();
        assert!(
            output.status.success(),
            "git {:?} 失败：{}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run_git(&["init", "-q"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "test"]);
    fs::write(dir.join("a.txt"), "old\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-qm", "init"]);
    fs::write(dir.join("a.txt"), "new\n").unwrap();
    fs::write(dir.join("b.txt"), "untracked\n").unwrap();

    let path = dir.to_string_lossy().to_string();
    let modified =
        super::git_get_worktree_file_diff_impl(path.clone(), "a.txt".to_string(), None).unwrap();
    assert_eq!(modified.old_content, "old\n");
    assert_eq!(modified.new_content, "new\n");
    assert!(!modified.binary);

    let added =
        super::git_get_worktree_file_diff_impl(path, "b.txt".to_string(), None).unwrap();
    assert_eq!(added.old_content, "");
    assert_eq!(added.new_content, "untracked\n");

    let _ = fs::remove_dir_all(&dir);
}
