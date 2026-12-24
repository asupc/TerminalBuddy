fn git_commit_paths_with_options_impl(
    path: String,
    message: String,
    paths: Vec<String>,
    amend: bool,
) -> Result<String, String> {
    let base = git_cwd(&path);
    let root = require_repo_root(&path)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("提交说明不能为空".to_string());
    }
    if paths.is_empty() && !amend {
        return Err("请至少选择一个文件".to_string());
    }
    let normalized_paths = if !paths.is_empty() {
        let normalized_paths = paths
            .iter()
            .map(|item| normalize_commit_pathspec(&root, &base, item))
            .collect::<Result<Vec<_>, _>>()?;
        let mut add_args = vec!["add", "--"];
        for item in &normalized_paths {
            add_args.push(item.as_str());
        }
        run_git(&root, &add_args)?;
        normalized_paths
    } else {
        Vec::new()
    };
    run_git(&root, &build_commit_args(message, amend, &normalized_paths))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_revert_paths(path: String, paths: Vec<String>) -> Result<String, String> {
    git_task(move || git_revert_paths_impl(path, paths)).await
}

fn git_revert_paths_impl(path: String, paths: Vec<String>) -> Result<String, String> {
    let base = git_cwd(&path);
    let root = require_repo_root(&path)?;
    if paths.is_empty() {
        return Err("请至少选择一个要还原的文件".to_string());
    }
    let normalized = paths
        .iter()
        .map(|item| normalize_commit_pathspec(&root, &base, item))
        .collect::<Result<Vec<_>, _>>()?;

    let untracked_raw = run_git(&root, &["ls-files", "--others", "--exclude-standard"]).unwrap_or_default();
    let untracked_set: std::collections::HashSet<String> = untracked_raw
        .lines()
        .map(|l| l.trim().replace('\\', "/"))
        .filter(|l| !l.is_empty())
        .collect();

    let mut tracked_paths: Vec<String> = Vec::new();
    let mut removed_untracked: usize = 0;

    for rel in normalized {
        ensure_repo_relative_path(&rel)?;
        let key = rel.replace('\\', "/");
        if untracked_set.contains(&key) {
            let full = root.join(&rel);
            if full.exists() {
                if full.is_dir() {
                    std::fs::remove_dir_all(&full)
                        .map_err(|e| format!("删除未跟踪目录失败（{rel}）：{e}"))?;
                } else {
                    std::fs::remove_file(&full)
                        .map_err(|e| format!("删除未跟踪文件失败（{rel}）：{e}"))?;
                }
                removed_untracked += 1;
            }
        } else {
            tracked_paths.push(rel);
        }
    }

    if !tracked_paths.is_empty() {
        let mut reset_args = vec!["reset", "HEAD", "--"];
        for item in &tracked_paths {
            reset_args.push(item.as_str());
        }
        let _ = run_git(&root, &reset_args);

        let mut checkout_args = vec!["checkout", "HEAD", "--"];
        for item in &tracked_paths {
            checkout_args.push(item.as_str());
        }
        run_git(&root, &checkout_args)?;
    }

    Ok(format!(
        "已还原 {} 个已跟踪文件，移除 {} 个未跟踪文件",
        tracked_paths.len(),
        removed_untracked
    ))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_reset(path: String, revision: String, mode: String) -> Result<String, String> {
    git_task(move || git_reset_impl(path, revision, mode)).await
}

fn git_reset_impl(path: String, revision: String, mode: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let rev = revision.trim();
    if rev.is_empty() || rev.starts_with('-') {
        return Err("无效的目标提交".to_string());
    }
    let flag = match mode.trim().to_ascii_lowercase().as_str() {
        "soft" => "--soft",
        "mixed" => "--mixed",
        "hard" => "--hard",
        _ => return Err("不支持的 Reset 模式（仅支持 soft / mixed / hard）".to_string()),
    };
    run_git(&root, &["reset", flag, rev])
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_cherry_pick(path: String, revision: String) -> Result<String, String> {
    git_task(move || git_cherry_pick_impl(path, revision)).await
}

fn git_cherry_pick_impl(path: String, revision: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let rev = revision.trim();
    if rev.is_empty() || rev.starts_with('-') {
        return Err("无效的目标提交".to_string());
    }
    run_git(&root, &["cherry-pick", rev])
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_revert_commit(path: String, revision: String) -> Result<String, String> {
    git_task(move || git_revert_commit_impl(path, revision)).await
}

fn git_revert_commit_impl(path: String, revision: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let rev = revision.trim();
    if rev.is_empty() || rev.starts_with('-') {
        return Err("无效的目标提交".to_string());
    }
    run_git(&root, &["revert", "--no-edit", rev])
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_list_stashes(path: String) -> Result<Vec<GitStashItem>, String> {
    git_task(move || git_list_stashes_impl(path)).await
}

fn git_list_stashes_impl(path: String) -> Result<Vec<GitStashItem>, String> {
    let root = require_repo_root(&path)?;
    let raw = run_git(
        &root,
        &["stash", "list", "--date=short", "--pretty=format:%gd%x1f%ad%x1f%gs%x1e"],
    )?;
    let items = raw
        .split('\x1e')
        .filter_map(|record| {
            let trimmed = record.trim();
            if trimmed.is_empty() {
                return None;
            }
            let mut parts = trimmed.split('\x1f');
            let id = parts.next()?.trim().to_string();
            let date = parts.next().unwrap_or("").trim().to_string();
            let message = parts.next().unwrap_or("").trim().to_string();
            if id.is_empty() {
                None
            } else {
                Some(GitStashItem { id, date, message })
            }
        })
        .collect();
    Ok(items)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_stash_save(
    path: String,
    message: Option<String>,
    include_untracked: bool,
) -> Result<String, String> {
    git_task(move || git_stash_save_impl(path, message, include_untracked)).await
}

fn git_stash_save_impl(
    path: String,
    message: Option<String>,
    include_untracked: bool,
) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let msg = message.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    if let Some(m) = msg {
        args.push("-m");
        args.push(m);
    }
    run_git(&root, &args)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_stash_action(
    path: String,
    stash_id: String,
    action: String,
) -> Result<String, String> {
    git_task(move || git_stash_action_impl(path, stash_id, action)).await
}

fn git_stash_action_impl(path: String, stash_id: String, action: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let sid = stash_id.trim();
    if !sid.starts_with("stash@{") || !sid.ends_with('}') {
        return Err("无效的 Stash 标识符".to_string());
    }
    let sub = match action.trim().to_ascii_lowercase().as_str() {
        "apply" => "apply",
        "pop" => "pop",
        "drop" => "drop",
        _ => return Err("不支持的 Stash 操作（仅支持 apply / pop / drop）".to_string()),
    };
    run_git(&root, &["stash", sub, sid])
}

// ---------------------------------------------------------------------------
// Web 端（REST）简化包装：只要人类可读输出，完整结构化结果仍归 PC 端命令所有

/// Web 端提交全部变更（git add -A + commit）：Web 文件树第一版没有文件级选择 UI。
pub(crate) fn git_commit_all_impl(path: String, message: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("提交说明不能为空".to_string());
    }
    run_git(&root, &["add", "-A"])?;
    run_git(&root, &["commit", "-m", message])
}

/// Web 端拉取：复用完整 impl，只取输出文本。
pub(crate) fn git_pull_text_impl(path: String) -> Result<String, String> {
    git_pull_impl(path).map(|result| result.output)
}

/// Web 端推送：默认推送当前分支（遵循仓库 push 配置与上游），不做选项编排；
/// 需要预览 / force-with-lease 等高级推送时仍走 PC 端。
pub(crate) fn git_push_text_impl(path: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let output = run_git_capture(&root, &["push", "-v", "--progress"])?;
    Ok(combine_git_output(&output))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_get_history(
    path: String,
    limit: Option<u32>,
    skip: Option<u32>,
) -> Result<GitHistoryResult, String> {
    git_task(move || git_get_history_impl(path, limit, skip)).await
}

fn current_branch_name(root: &Path) -> Option<String> {
    run_git(root, &["branch", "--show-current"])
        .ok()
        .filter(|value| !value.is_empty())
}

fn upstream_short_name(root: &Path) -> Option<String> {
    run_git(
        root,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )
    .ok()
    .filter(|value| !value.is_empty())
}

fn upstream_hash_and_merge_base(
    root: &Path,
    upstream_short: Option<&str>,
) -> (Option<String>, Option<String>) {
    if upstream_short.is_none() {
        return (None, None);
    }
    let hash = run_git(root, &["rev-parse", "--verify", "@{upstream}"])
        .ok()
        .filter(|value| !value.is_empty());
    let merge_base = run_git(root, &["merge-base", "HEAD", "@{upstream}"])
        .ok()
        .filter(|value| !value.is_empty());
    (hash, merge_base)
}

/// 合成当前分支 ref：优先在已解析 refs 中查找，找不到时兜底手工构造。
fn synthesize_current_ref(
    refs: &mut Vec<GitHistoryRef>,
    head: &str,
    current_branch: Option<&str>,
) -> Option<GitHistoryRef> {
    let current_ref = match current_branch {
        Some(branch) => {
            let full_name = format!("refs/heads/{}", branch);
            find_history_ref(refs, head, Some(&full_name), Some(branch)).or_else(|| {
                Some(GitHistoryRef {
                    name: branch.to_string(),
                    full_name,
                    revision: head.to_string(),
                    kind: "local".to_string(),
                    is_current: true,
                    is_upstream: false,
                    is_base: false,
                })
            })
        }
        None => Some(GitHistoryRef {
            name: "HEAD".to_string(),
            full_name: "HEAD".to_string(),
            revision: head.to_string(),
            kind: "head".to_string(),
            is_current: true,
            is_upstream: false,
            is_base: false,
        }),
    };
    if let Some(git_ref) = current_ref.as_ref() {
        push_ref_if_missing(refs, git_ref);
    }
    current_ref
}

/// 合成上游 ref：优先在已解析 refs 中查找，找不到时兜底手工构造。
fn synthesize_upstream_ref(
    refs: &mut Vec<GitHistoryRef>,
    upstream_short: Option<&str>,
    upstream_hash: Option<&str>,
) -> Option<GitHistoryRef> {
    let upstream_ref = match (upstream_short, upstream_hash) {
        (Some(upstream), Some(revision)) => {
            let full_name = format!("refs/remotes/{}", upstream);
            find_history_ref(refs, revision, Some(&full_name), Some(upstream)).or_else(|| {
                Some(GitHistoryRef {
                    name: upstream.to_string(),
                    full_name,
                    revision: revision.to_string(),
                    kind: "remote".to_string(),
                    is_current: false,
                    is_upstream: true,
                    is_base: false,
                })
            })
        }
        _ => None,
    };
    if let Some(git_ref) = upstream_ref.as_ref() {
        push_ref_if_missing(refs, git_ref);
    }
    upstream_ref
}

fn build_history_log_args(
    limit: Option<u32>,
    skip: Option<u32>,
    head: &str,
    upstream_ref: Option<&GitHistoryRef>,
    base_ref: Option<&GitHistoryRef>,
) -> Vec<String> {
    let limit_arg = format!("-n{}", limit.unwrap_or(200).clamp(1, 500));
    let mut log_args = vec![
        "log".to_string(),
        "--topo-order".to_string(),
        limit_arg,
        "--date=relative".to_string(),
        "--pretty=format:%H%x1f%h%x1f%P%x1f%an%x1f%ar%x1f%s%x1e".to_string(),
    ];
    if let Some(skip) = skip.filter(|value| *value > 0) {
        log_args.push(format!("--skip={}", skip));
    }
    // revision 全部来自 git 自己输出的 objectname，仍统一加选项终止符：这里不追加
    // `--not`，`--end-of-options` 可用。
    log_args.push(END_OF_OPTIONS.to_string());
    log_args.extend(history_log_revisions(head, upstream_ref, base_ref));
    log_args
}

fn git_get_history_impl(
    path: String,
    limit: Option<u32>,
    skip: Option<u32>,
) -> Result<GitHistoryResult, String> {
    let root = require_repo_root(&path)?;
    let Some(head) = head_hash(&root) else {
        return Ok(empty_git_history_result());
    };

    let current_branch = current_branch_name(&root);
    let upstream_short = upstream_short_name(&root);
    let (upstream_hash, merge_base) = upstream_hash_and_merge_base(&root, upstream_short.as_deref());
    let (ahead, behind) = parse_ahead_behind(&root, upstream_short.as_deref());

    let refs_output = run_git(
        &root,
        &[
            "for-each-ref",
            "--format=%(refname)%x1f%(refname:short)%x1f%(objectname)%x1f%(*objectname)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )
    .unwrap_or_default();
    let mut refs = parse_history_refs(
        &refs_output,
        current_branch.as_deref(),
        upstream_short.as_deref(),
    );

    let current_ref = synthesize_current_ref(&mut refs, &head, current_branch.as_deref());
    let upstream_ref =
        synthesize_upstream_ref(&mut refs, upstream_short.as_deref(), upstream_hash.as_deref());
    let base_ref = mark_configured_history_base_ref(
        &root,
        current_branch.as_deref(),
        upstream_ref.as_ref(),
        &mut refs,
    );

    let refs_by_revision = refs_by_revision(&refs);
    let log_args = build_history_log_args(
        limit,
        skip,
        &head,
        upstream_ref.as_ref(),
        base_ref.as_ref(),
    );
    let log_arg_refs = log_args.iter().map(String::as_str).collect::<Vec<_>>();
    let output = run_git(&root, &log_arg_refs)?;

    Ok(GitHistoryResult {
        commits: parse_commits(&output, Some(&refs_by_revision)),
        refs,
        current_ref,
        upstream_ref,
        base_ref,
        merge_base,
        ahead,
        behind,
    })
}

