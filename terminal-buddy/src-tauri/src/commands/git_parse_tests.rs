use super::{
    classify_git_show_failure, ensure_not_option_like, ensure_revision_arg,
    history_log_revisions, local_branch_ref, normalize_commit_pathspec, parse_git_status,
    push_refspec, remote_refs_prefix, remote_tracking_ref, revision_object_spec,
    revision_range, GitHistoryRef, GitShowFailure,
};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{env, fs, process};

struct TempRepo {
    root: PathBuf,
    cleanup_root: PathBuf,
}

impl TempRepo {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let cleanup_root = env::temp_dir().join(format!(
            "terminal_buddy_git_test_{}_{}",
            process::id(),
            nanos
        ));
        let root = cleanup_root.join("terminal-buddy");
        fs::create_dir_all(&root).unwrap();
        Self { root, cleanup_root }
    }
}

impl Drop for TempRepo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.cleanup_root);
    }
}

fn write_file(root: &Path, relative_path: &str) {
    let path = root.join(relative_path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, "").unwrap();
}

fn history_ref(revision: &str) -> GitHistoryRef {
    GitHistoryRef {
        name: revision.to_string(),
        full_name: format!("refs/remotes/origin/{}", revision),
        revision: revision.to_string(),
        kind: "remote".to_string(),
        is_current: false,
        is_upstream: false,
        is_base: false,
    }
}

#[test]
fn history_log_revisions_only_include_auto_filter_refs_once() {
    let upstream = history_ref("upstream");
    let duplicate_base = history_ref("upstream");
    let base = history_ref("base");

    assert_eq!(
        history_log_revisions("head", Some(&upstream), Some(&duplicate_base)),
        vec!["head", "upstream"]
    );
    assert_eq!(
        history_log_revisions("head", Some(&upstream), Some(&base)),
        vec!["head", "upstream", "base"]
    );
}

#[test]
fn parse_git_status_preserves_first_unstaged_path() {
    let entries = parse_git_status(
        " M terminal-buddy/package-lock.json\0 M terminal-buddy/src-tauri/Cargo.toml\0",
    );

    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].x, ' ');
    assert_eq!(entries[0].y, 'M');
    assert_eq!(entries[0].path, "terminal-buddy/package-lock.json");
    assert_eq!(entries[1].path, "terminal-buddy/src-tauri/Cargo.toml");
}

#[test]
fn parse_git_status_uses_rename_destination_without_trimming_paths() {
    let entries = parse_git_status("R  new -> name.txt\0old name.txt\0??  leading-space.txt\0");

    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].path, "new -> name.txt");
    assert_eq!(entries[1].path, " leading-space.txt");
}

#[test]
fn normalize_commit_pathspec_keeps_repo_relative_path() {
    let repo = TempRepo::new();
    let path = "terminal-buddy/src-tauri/src/commands/git.rs";
    write_file(&repo.root, path);

    let normalized = normalize_commit_pathspec(&repo.root, &repo.root, path).unwrap();

    assert_eq!(normalized, path);
}

#[test]
fn normalize_commit_pathspec_converts_base_relative_path() {
    let repo = TempRepo::new();
    let repo_relative_path = "terminal-buddy/src-tauri/src/commands/git.rs";
    write_file(&repo.root, repo_relative_path);
    let base = repo.root.join("terminal-buddy");

    let normalized =
        normalize_commit_pathspec(&repo.root, &base, "src-tauri/src/commands/git.rs").unwrap();

    assert_eq!(normalized, repo_relative_path);
}

#[test]
fn normalize_commit_pathspec_repairs_truncated_root_named_component() {
    let repo = TempRepo::new();
    let repo_relative_path = "terminal-buddy/src-tauri/src/commands/git.rs";
    write_file(&repo.root, repo_relative_path);

    let normalized = normalize_commit_pathspec(
        &repo.root,
        &repo.root,
        "erminal-buddy/src-tauri/src/commands/git.rs",
    )
    .unwrap();

    assert_eq!(normalized, repo_relative_path);
}

#[test]
fn normalize_commit_pathspec_strips_extra_root_component_for_inner_root() {
    let repo = TempRepo::new();
    let inner_root = repo.root.join("terminal-buddy");
    let inner_relative_path = "src-tauri/src/commands/git.rs";
    write_file(&inner_root, inner_relative_path);

    let normalized = normalize_commit_pathspec(
        &inner_root,
        &inner_root,
        "terminal-buddy/src-tauri/src/commands/git.rs",
    )
    .unwrap();

    assert_eq!(normalized, inner_relative_path);
}

// ---- 参数边界 ----------------------------------------------------------

#[test]
fn ensure_not_option_like_rejects_leading_dash() {
    assert!(ensure_not_option_like("分支名", "--output=audit-output.txt").is_err());
    assert!(ensure_not_option_like("分支名", "-v").is_err());
    assert!(ensure_not_option_like("分支名", "feat/-dash").is_ok());
}

#[test]
fn local_branch_ref_wraps_short_name_and_keeps_full_ref() {
    assert_eq!(local_branch_ref("main").unwrap(), "refs/heads/main");
    assert_eq!(local_branch_ref("  feat/a  ").unwrap(), "refs/heads/feat/a");
    assert_eq!(
        local_branch_ref("refs/heads/main").unwrap(),
        "refs/heads/main"
    );
}

/// 恶意 ref 可以被直接写进 `.git/packed-refs`，所以读到的名字必须自己再验一遍。
#[test]
fn local_branch_ref_rejects_option_shaped_and_revision_syntax() {
    // `git update-ref refs/heads/--output=audit-output.txt HEAD` 造出来的名字：
    // 包成完整 ref 后首字符是 `r`，不再可能被解析成选项。
    assert_eq!(
        local_branch_ref("--output=audit-output.txt").unwrap(),
        "refs/heads/--output=audit-output.txt"
    );
    for bad in [
        "",
        "a b",
        "a\tb",
        "a\nb",
        "a..b",
        "a:b",
        "a^",
        "a~1",
        "a?",
        "a*",
        "a[b",
        "a\\b",
        "HEAD@{1}",
        "/main",
        "main/",
        "main.",
    ] {
        assert!(
            local_branch_ref(bad).is_err(),
            "应拒绝非法分支名：{:?}",
            bad
        );
    }
}

#[test]
fn remote_tracking_ref_builds_full_ref_and_strips_heads_prefix() {
    assert_eq!(
        remote_tracking_ref("origin", "main").unwrap(),
        "refs/remotes/origin/main"
    );
    assert_eq!(
        remote_tracking_ref("origin", "refs/heads/feat/a").unwrap(),
        "refs/remotes/origin/feat/a"
    );
    assert!(remote_tracking_ref("origin", "").is_err());
    assert!(remote_tracking_ref("", "main").is_err());
    assert!(remote_tracking_ref("ori gin", "main").is_err());
}

#[test]
fn remote_refs_prefix_validates_remote_name() {
    assert_eq!(remote_refs_prefix("origin").unwrap(), "refs/remotes/origin");
    assert!(remote_refs_prefix("orig:in").is_err());
}

/// `--receive-pack=<prog>` 形状的远端分支名会让 git push 执行本地程序，
/// 全 ref refspec 必须把它变成普通引用名。
#[test]
fn push_refspec_neutralizes_option_shaped_branch_names() {
    assert_eq!(
        push_refspec("main", "main").unwrap(),
        "refs/heads/main:refs/heads/main"
    );
    assert_eq!(
        push_refspec("main", "--receive-pack=calc.exe").unwrap(),
        "refs/heads/main:refs/heads/--receive-pack=calc.exe"
    );
    assert_eq!(
        push_refspec("refs/heads/a", "refs/heads/b").unwrap(),
        "refs/heads/a:refs/heads/b"
    );
    assert!(push_refspec("main", "a:b").is_err());
    assert!(push_refspec("a b", "main").is_err());
}

#[test]
fn revision_range_and_object_spec_reject_option_like_input() {
    assert_eq!(revision_range("abc", "def").unwrap(), "abc..def");
    assert!(revision_range("--output=x", "def").is_err());
    assert!(revision_range("abc", "--output=x").is_err());
    assert!(revision_range("", "def").is_err());

    assert_eq!(
        revision_object_spec("HEAD", "src/a.rs").unwrap(),
        "HEAD:src/a.rs"
    );
    assert!(revision_object_spec("--output=x", "src/a.rs").is_err());
    // revision 里再带 `:` 会让 git 重新切分 path。
    assert!(revision_object_spec("HEAD:evil", "src/a.rs").is_err());
    assert!(revision_object_spec("HEAD", "  ").is_err());
}

#[test]
fn ensure_revision_arg_allows_revision_syntax_but_not_options() {
    assert!(ensure_revision_arg("版本", "HEAD~2").is_ok());
    assert!(ensure_revision_arg("版本", "a..b").is_ok());
    assert!(ensure_revision_arg("版本", "-n1").is_err());
    assert!(ensure_revision_arg("版本", "").is_err());
    assert!(ensure_revision_arg("版本", "a\nb").is_err());
}

// ---- 错误分类 ----------------------------------------------------------

/// git 原文（2.x）：只有这两条代表「该 revision 中没有这个路径」。
#[test]
fn classify_git_show_failure_detects_missing_path() {
    assert_eq!(
        classify_git_show_failure(
            "fatal: path 'nope.txt' does not exist in 'refs/heads/main'"
        ),
        GitShowFailure::PathMissingInRevision
    );
    assert_eq!(
        classify_git_show_failure(
            "fatal: path 'ondisk.txt' exists on disk, but not in 'refs/heads/main'"
        ),
        GitShowFailure::PathMissingInRevision
    );
    // 旧版本 git 首字母大写。
    assert_eq!(
        classify_git_show_failure("fatal: Path 'a.txt' does not exist in 'HEAD'"),
        GitShowFailure::PathMissingInRevision
    );
}

/// 这些以前会被裸 contains 吞成 Ok(None)，界面显示成空文件而不是真实错误。
#[test]
fn classify_git_show_failure_keeps_real_errors() {
    for message in [
        "fatal: invalid object name 'refs/heads/zzz'.",
        "fatal: not a git repository (or any of the parent directories): .git",
        "error: object file .git/objects/ab/cdef is empty",
        "error: inflate: data stream error (incorrect header check)",
        "fatal: unable to read tree abcdef",
        "无法运行 git：program not found",
        "git [\"show\"] 执行超时（300 秒），已终止",
        "系统正在退出，已取消 Git 操作",
        // 只是提到 path / not found，并非 git 的「路径不存在于该版本」原文。
        "fatal: unable to access remote: Path not found",
    ] {
        assert_eq!(
            classify_git_show_failure(message),
            GitShowFailure::Other,
            "不应把这条错误当成缺失路径：{}",
            message
        );
    }
}

#[test]
fn classify_git_show_failure_matches_line_start_only() {
    // 提交信息等任意文本混进 stderr 时不能误判。
    assert_eq!(
        classify_git_show_failure(
            "fatal: invalid object name 'x'.\nnote: the path 'a' does not exist in 'y'"
        ),
        GitShowFailure::Other
    );
}

#[test]
fn history_numstat_matches_exact_and_rename_paths_only() {
    assert!(!super::history_numstat_matches("src/a.rs", "a.rs", None));
    assert!(super::history_numstat_matches("a.rs", "a.rs", None));
    assert!(super::history_numstat_matches("src/{old.rs => new.rs}", "src/new.rs", Some("src/old.rs")));
    assert!(!super::history_numstat_matches("other/{old.rs => new.rs}", "src/new.rs", Some("src/old.rs")));
}
