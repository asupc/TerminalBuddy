pub(crate) fn git_list_branches_impl(path: String) -> Result<Vec<GitBranch>, String> {
    let root = require_repo_root(&path)?;
    let local_output = run_git(
        &root,
        &[
            "branch",
            "--format=%(HEAD)\t%(refname:short)\t%(upstream:short)",
        ],
    )?;
    let remote_output =
        run_git(&root, &["branch", "-r", "--format=%(refname:short)"]).unwrap_or_default();

    let mut branches = Vec::new();
    let mut local_names = HashSet::new();

    for line in local_output.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        let name = parts.get(1).map(|value| value.trim()).unwrap_or("");
        if name.is_empty() {
            continue;
        }

        local_names.insert(name.to_string());
        branches.push(GitBranch {
            name: name.to_string(),
            is_current: parts.first().is_some_and(|value| value.trim() == "*"),
            is_remote: false,
            upstream: parts
                .get(2)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        });
    }

    for line in remote_output.lines() {
        let name = line.trim();
        if name.is_empty() || name.ends_with("/HEAD") || name.contains(" -> ") {
            continue;
        }
        if local_names.contains(name) {
            continue;
        }

        branches.push(GitBranch {
            name: name.to_string(),
            is_current: false,
            is_remote: true,
            upstream: None,
        });
    }

    branches.sort_by(|a, b| {
        b.is_current
            .cmp(&a.is_current)
            .then(a.is_remote.cmp(&b.is_remote))
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(branches)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_checkout_branch(path: String, branch: String) -> Result<String, String> {
    git_task(move || git_checkout_branch_impl(path, branch)).await
}

pub(crate) fn git_checkout_branch_impl(path: String, branch: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let branch = branch.trim();
    if branch.is_empty() {
        return Err("分支名不能为空".to_string());
    }

    let remote_output =
        run_git(&root, &["branch", "-r", "--format=%(refname:short)"]).unwrap_or_default();
    let is_remote = remote_output.lines().any(|line| line.trim() == branch);

    // `git switch` 只接受分支短名（给完整 ref 会报 `fatal: a branch is expected`），
    // 因此这里用 `--` 终止选项解析；实测 `--end-of-options` 与 switch 不兼容
    // （`fatal: only one reference expected`）。
    if is_remote {
        // 远端名本身可能不含 '/'，但用 remote 列表做最长前缀匹配比
        // `split_once('/')` 稳：远端名含 '/' 或分支名含多段时都不会算错。
        let remotes = run_git(&root, &["remote"]).unwrap_or_default();
        let local_name = remotes
            .lines()
            .map(str::trim)
            .filter(|remote| !remote.is_empty())
            .filter_map(|remote| {
                branch
                    .strip_prefix(remote)
                    .and_then(|rest| rest.strip_prefix('/'))
                    .filter(|name| !name.is_empty())
                    .map(|name| (remote.len(), name))
            })
            .max_by_key(|(len, _)| *len)
            .map(|(_, name)| name)
            .unwrap_or_else(|| branch.split_once('/').map(|(_, name)| name).unwrap_or(branch));
        let local_ref = local_branch_ref(local_name)?;
        if run_git(
            &root,
            &["show-ref", "--verify", "--quiet", END_OF_OPTIONS, &local_ref],
        )
        .is_ok()
        {
            run_git(&root, &["switch", "--", local_name])
        } else {
            run_git(&root, &["switch", "--track", "--", branch])
        }
    } else {
        run_git(&root, &["switch", "--", branch])
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_pull(path: String) -> Result<GitPullResult, String> {
    git_task(move || git_pull_impl(path)).await
}

pub(crate) fn git_pull_impl(path: String) -> Result<GitPullResult, String> {
    let root = require_repo_root(&path)?;
    let old_head = head_hash(&root);
    let command = "git.exe pull -v --progress".to_string();
    let output = run_git_capture(&root, &["pull", "-v", "--progress"])?;
    let new_head = head_hash(&root);
    let updated_commits = match (old_head.as_deref(), new_head.as_deref()) {
        (Some(old), Some(new)) if old != new => {
            // old/new 都是 head_hash 拿到的 SHA，仍走统一构造保证格式。
            let range = revision_range(old, new)?;
            git_log_commits(
                &root,
                &[
                    "log",
                    "--date=short",
                    "--pretty=format:%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ad%x1f%s%x1e",
                    END_OF_OPTIONS,
                    &range,
                ],
            )
            .unwrap_or_default()
        }
        _ => Vec::new(),
    };

    Ok(GitPullResult {
        command,
        output: combine_git_output(&output),
        old_head,
        new_head,
        updated_commits,
    })
}

fn normalize_push_options(options: &GitPushOptions) -> Result<(String, String, String), String> {
    let remote = options.remote.trim();
    if remote.is_empty() {
        return Err("未配置远端仓库".to_string());
    }

    let local_branch = options.local_branch.trim();
    let remote_branch = options.remote_branch.trim();
    if local_branch.is_empty() || remote_branch.is_empty() {
        return Err("分支名称不能为空".to_string());
    }

    Ok((
        remote.to_string(),
        local_branch.to_string(),
        remote_branch.to_string(),
    ))
}

fn build_push_args(
    options: &GitPushOptions,
    remote: &str,
    local_branch: &str,
    remote_branch: &str,
) -> Result<Vec<String>, String> {
    // refspec 两端都用完整 ref，再加 `--end-of-options`：否则 `--receive-pack=<prog>`
    // 这类选项形状的分支名会被 git 当成选项，直接执行本地程序。
    let refspec = push_refspec(local_branch, remote_branch)?;
    ensure_not_option_like("远端名称", remote)?;

    let mut args: Vec<String> = vec![
        "push".to_string(),
        "-v".to_string(),
        "--progress".to_string(),
    ];
    if options.set_upstream {
        args.push("-u".to_string());
    }
    if options.follow_tags {
        args.push("--follow-tags".to_string());
    }
    if options.force_with_lease {
        args.push("--force-with-lease".to_string());
    }
    args.push(END_OF_OPTIONS.to_string());
    args.push(remote.to_string());
    args.push(refspec);
    Ok(args)
}

fn push_command_preview(args: &[String]) -> String {
    format!("git.exe {}", args.join(" "))
}

/// 待推送提交列表的 log 参数。
///
/// 这里只能靠完整 ref 防选项注入：调用方随后会追加 `--not <远端 refs>`，而
/// `--end-of-options` 要求所有选项前置，实测会报
/// `fatal: option '--not' must come before non-option arguments`。
fn push_log_args(
    local_ref: &str,
    target_ref: &str,
    target_exists: bool,
) -> Result<Vec<String>, String> {
    let mut args = vec![
        "log".to_string(),
        "-n100".to_string(),
        "--date=short".to_string(),
        "--pretty=format:%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ad%x1f%s%x1e".to_string(),
    ];
    if target_exists {
        args.push(revision_range(target_ref, local_ref)?);
    } else {
        ensure_revision_arg("本地分支引用", local_ref)?;
        args.push(local_ref.to_string());
    }
    Ok(args)
}

fn preview_push_impl(options: GitPushOptions) -> Result<GitPushPreview, String> {
    let root = require_repo_root(&options.path)?;
    let (remote, local_branch, remote_branch) = normalize_push_options(&options)?;

    // 本地分支统一转成完整 ref 后再交给 git；`rev-parse --verify` 用 `--end-of-options`
    // 兜底（实测这里不能用 `--`，`rev-parse --verify --quiet -- main` 会直接失败）。
    let local_ref = local_branch_ref(&local_branch)?;
    run_git(
        &root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            END_OF_OPTIONS,
            local_ref.as_str(),
        ],
    )
    .map_err(|_| format!("本地分支不存在：{}", local_branch))?;

    let args = build_push_args(&options, &remote, &local_branch, &remote_branch)?;
    let target_ref = remote_tracking_ref(&remote, &remote_branch)?;
    let target_exists = run_git(
        &root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            END_OF_OPTIONS,
            target_ref.as_str(),
        ],
    )
    .is_ok();

    let mut warning = None;
    let commits = if target_exists {
        git_log_commits(&root, &push_log_args(&local_ref, &target_ref, true)?)?
    } else {
        warning = Some("远端分支尚未在本地缓存中找到，将按新分支推送预览。".to_string());
        let refs_prefix = remote_refs_prefix(&remote)?;
        let remote_refs = run_git(
            &root,
            &[
                "for-each-ref",
                "--format=%(refname)",
                END_OF_OPTIONS,
                refs_prefix.as_str(),
            ],
        )
        .unwrap_or_default();
        let refs = remote_refs
            .lines()
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.ends_with("/HEAD"))
            .map(str::to_string)
            .collect::<Vec<_>>();

        let mut log_args = push_log_args(&local_ref, &target_ref, false)?;
        if refs.is_empty() {
            warning =
                Some("本地没有该远端的引用缓存，预览显示本地分支最近 100 条提交。".to_string());
        } else {
            log_args.push("--not".to_string());
            log_args.extend(refs);
        }
        git_log_commits(&root, &log_args)?
    };

    Ok(GitPushPreview {
        command: push_command_preview(&args),
        remote,
        local_branch,
        remote_branch,
        target_ref,
        target_exists,
        commits,
        warning,
    })
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_preview_push(options: GitPushOptions) -> Result<GitPushPreview, String> {
    git_task(move || preview_push_impl(options)).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_push_with_options(
    app: crate::runtime::AppHandle,
    options: GitPushOptions,
) -> Result<GitPushResult, String> {
    git_task(move || git_push_with_options_impl(app, options)).await
}

fn git_push_with_options_impl(
    app: crate::runtime::AppHandle,
    options: GitPushOptions,
) -> Result<GitPushResult, String> {
    let root = require_repo_root(&options.path)?;
    let preview = preview_push_impl(options.clone())?;
    let args = build_push_args(
        &options,
        &preview.remote,
        &preview.local_branch,
        &preview.remote_branch,
    )?;
    let command = push_command_preview(&args);
    let arg_refs: Vec<&str> = args.iter().map(|value| value.as_str()).collect();
    let output = run_git_process(
        &root,
        &arg_refs,
        Some(&|chunk| emit_git_push_chunk(&app, options.operation_id.as_deref(), chunk)),
    )?;
    let output = git_push_run_output(output, &arg_refs)?;

    Ok(GitPushResult {
        command,
        output,
        remote: preview.remote,
        local_branch: preview.local_branch,
        remote_branch: preview.remote_branch,
        outgoing_commits: preview.commits,
    })
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_get_changed_files(path: String) -> Result<Vec<GitChangedFile>, String> {
    git_task(move || git_get_changed_files_impl(path)).await
}

fn git_get_changed_files_impl(path: String) -> Result<Vec<GitChangedFile>, String> {
    let root = require_repo_root(&path)?;
    let status_entries = git_status_entries(&root)?;
    let stats = numstat_map(&root);

    let mut files = status_entries
        .into_iter()
        .filter(|entry| {
            !entry.path.ends_with('/')
                && !entry.path.ends_with('\\')
                && !root.join(&entry.path).is_dir()
        })
        .map(|entry| {
            let GitStatusEntry { x, y, path } = entry;
            let untracked = x == '?' && y == '?';
            let (additions, deletions) = lookup_numstat(&stats, &path);

            GitChangedFile {
                extension: file_extension(&path),
                status: status_label(x, y, untracked),
                additions,
                deletions,
                staged: x != ' ' && x != '?',
                untracked,
                path,
            }
        })
        .collect::<Vec<_>>();

    files.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    Ok(files)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_get_history_files(
    path: String,
    from_revision: Option<String>,
    to_revision: String,
) -> Result<Vec<GitHistoryFile>, String> {
    git_task(move || git_get_history_files_impl(path, from_revision, to_revision)).await
}

fn git_get_history_files_impl(
    path: String,
    from_revision: Option<String>,
    to_revision: String,
) -> Result<Vec<GitHistoryFile>, String> {
    let root = require_repo_root(&path)?;
    let from_revision = normalize_history_revision(from_revision);
    let to_revision = to_revision.trim().to_string();
    if to_revision.is_empty() {
        return Err("目标版本不能为空".to_string());
    }
    ensure_revision_arg("起始版本", &from_revision)?;
    ensure_revision_arg("目标版本", &to_revision)?;

    // `--end-of-options` 之后是两个 revision，末尾 `--` 之后是 pathspec（此处为空）：
    // 两个分隔符各司其职，不能用 `--` 代替选项终止符。
    let name_status = run_git(
        &root,
        &[
            "diff",
            "--name-status",
            "-z",
            "-M",
            "-C",
            END_OF_OPTIONS,
            from_revision.as_str(),
            to_revision.as_str(),
            "--",
        ],
    )?;
    let numstat = run_git(
        &root,
        &[
            "diff",
            "--numstat",
            "-M",
            "-C",
            END_OF_OPTIONS,
            from_revision.as_str(),
            to_revision.as_str(),
            "--",
        ],
    )
    .unwrap_or_default();
    let stats = parse_history_numstats(&numstat);

    Ok(parse_history_files(&name_status, &stats))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_get_history_file_diff(
    path: String,
    from_revision: Option<String>,
    to_revision: String,
    file_path: String,
    old_path: Option<String>,
    status_code: String,
    binary: bool,
) -> Result<GitHistoryFileDiff, String> {
    git_task(move || {
        git_get_history_file_diff_impl(
            path,
            from_revision,
            to_revision,
            file_path,
            old_path,
            status_code,
            binary,
        )
    })
    .await
}

fn git_get_history_file_diff_impl(
    path: String,
    from_revision: Option<String>,
    to_revision: String,
    file_path: String,
    old_path: Option<String>,
    status_code: String,
    binary: bool,
) -> Result<GitHistoryFileDiff, String> {
    let root = require_repo_root(&path)?;
    let from_revision = normalize_history_revision(from_revision);
    let to_revision = to_revision.trim().to_string();
    let file_path = file_path.trim().to_string();
    let old_path = old_path
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let status_code = history_status_code(&status_code);

    if to_revision.is_empty() {
        return Err("目标版本不能为空".to_string());
    }
    if file_path.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    // 与工作区 diff 一致：只接受仓库内相对路径，绝对路径与 `..` 一律拒绝。
    ensure_repo_relative_path(&file_path)?;
    if let Some(old_path) = old_path.as_deref() {
        ensure_repo_relative_path(old_path)?;
    }

    let old_content = if status_code == "A" {
        String::new()
    } else {
        git_show_revision_file(
            &root,
            from_revision.as_str(),
            old_path.as_deref().unwrap_or(file_path.as_str()),
        )?
        .unwrap_or_default()
    };
    let new_content = if status_code == "D" {
        String::new()
    } else {
        git_show_revision_file(&root, to_revision.as_str(), file_path.as_str())?.unwrap_or_default()
    };

    Ok(GitHistoryFileDiff {
        path: file_path,
        old_path,
        status: history_status_label(&status_code),
        status_code,
        old_revision: from_revision,
        new_revision: to_revision,
        old_content,
        new_content,
        binary,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeFileDiff {
    path: String,
    old_path: Option<String>,
    old_content: String,
    new_content: String,
    binary: bool,
}

/// 工作区 diff 预览的文本上限：超过后按二进制处理，避免把大文件塞进 WebView。
const MAX_WORKTREE_DIFF_BYTES: u64 = 2 * 1024 * 1024;

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|byte| *byte == 0)
}

/// 拒绝绝对路径与 `..`，防止前端传入的状态路径越出仓库目录。
fn ensure_repo_relative_path(file_path: &str) -> Result<(), String> {
    let path = Path::new(file_path);
    if path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("文件路径必须位于仓库内".to_string());
    }
    Ok(())
}

/// 读取工作区当前文件；已删除、符号链接或非普通文件返回空内容。
fn read_worktree_text(root: &Path, relative_path: &str) -> Result<(String, bool), String> {
    let full_path = root.join(relative_path);
    let metadata = match fs::symlink_metadata(&full_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok((String::new(), false))
        }
        Err(error) => return Err(format!("读取文件信息失败：{error}")),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Ok((String::new(), false));
    }
    let canonical_root = fs::canonicalize(root)
        .map_err(|error| format!("解析仓库目录失败：{error}"))?;
    let canonical_full = match fs::canonicalize(&full_path) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok((String::new(), false))
        }
        Err(error) => return Err(format!("解析文件路径失败：{error}")),
    };
    if !canonical_full.starts_with(&canonical_root) {
        return Err("文件路径必须位于仓库内".to_string());
    }
    if metadata.len() > MAX_WORKTREE_DIFF_BYTES {
        return Ok((String::new(), true));
    }
    let bytes = fs::read(&canonical_full).map_err(|error| format!("读取文件失败：{error}"))?;
    if looks_binary(&bytes) {
        return Ok((String::new(), true));
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), false))
}

/// 未提交文件的完整内容对比：旧内容取 HEAD，新内容取工作区。
/// 新增文件 / 空仓库时旧内容为空，已删除文件的新内容为空。
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_get_worktree_file_diff(
    path: String,
    file_path: String,
    old_path: Option<String>,
) -> Result<GitWorktreeFileDiff, String> {
    git_task(move || git_get_worktree_file_diff_impl(path, file_path, old_path)).await
}

fn git_get_worktree_file_diff_impl(
    path: String,
    file_path: String,
    old_path: Option<String>,
) -> Result<GitWorktreeFileDiff, String> {
    let root = require_repo_root(&path)?;
    let file_path = file_path.trim().to_string();
    if file_path.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    ensure_repo_relative_path(&file_path)?;
    let old_path = old_path
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let old_reference = old_path.as_deref().unwrap_or(file_path.as_str());
    ensure_repo_relative_path(old_reference)?;

    let (old_content, old_binary) = match git_show_revision_file(&root, "HEAD", old_reference) {
        Ok(Some(text)) if looks_binary(text.as_bytes()) => (String::new(), true),
        Ok(Some(text)) => (text, false),
        // 新增文件或空仓库（HEAD 不存在）没有旧内容。
        Ok(None) => (String::new(), false),
        Err(_) => (String::new(), false),
    };

    let (new_content, new_binary) = read_worktree_text(&root, &file_path)?;

    Ok(GitWorktreeFileDiff {
        path: file_path,
        old_path,
        old_content,
        new_content,
        binary: old_binary || new_binary,
    })
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_commit_paths(
    path: String,
    message: String,
    paths: Vec<String>,
) -> Result<String, String> {
    git_task(move || git_commit_paths_impl(path, message, paths)).await
}

/// 构造按路径提交的参数：只提交指定 paths，避免把工作区其他已暂存但无关的文件一并提交。
fn build_commit_args<'a>(
    message: &'a str,
    amend: bool,
    normalized_paths: &'a [String],
) -> Vec<&'a str> {
    let mut args = if amend {
        vec!["commit", "--amend", "-m", message]
    } else {
        vec!["commit", "-m", message]
    };
    if !normalized_paths.is_empty() {
        args.push("--");
        for item in normalized_paths {
            args.push(item.as_str());
        }
    }
    args
}

fn git_commit_paths_impl(
    path: String,
    message: String,
    paths: Vec<String>,
) -> Result<String, String> {
    let base = git_cwd(&path);
    let root = require_repo_root(&path)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("提交说明不能为空".to_string());
    }
    if paths.is_empty() {
        return Err("请至少选择一个文件".to_string());
    }

    let normalized_paths = paths
        .iter()
        .map(|path| normalize_commit_pathspec(&root, &base, path))
        .collect::<Result<Vec<_>, _>>()?;

    let mut add_args = vec!["add", "--"];
    for path in &normalized_paths {
        add_args.push(path.as_str());
    }
    run_git(&root, &add_args)?;
    run_git(&root, &build_commit_args(message, false, &normalized_paths))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_fetch(path: String) -> Result<String, String> {
    git_task(move || git_fetch_impl(path)).await
}

fn git_fetch_impl(path: String) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let output = run_git_capture(&root, &["fetch", "--all", "--prune", "--progress"])?;
    Ok(combine_git_output(&output))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_pull_with_options(
    path: String,
    rebase: bool,
    autostash: bool,
    prune: bool,
) -> Result<GitPullResult, String> {
    git_task(move || git_pull_with_options_impl(path, rebase, autostash, prune)).await
}

fn git_pull_with_options_impl(
    path: String,
    rebase: bool,
    autostash: bool,
    prune: bool,
) -> Result<GitPullResult, String> {
    let root = require_repo_root(&path)?;
    let old_head = head_hash(&root);
    let mut args: Vec<&str> = vec!["pull", "-v", "--progress"];
    if rebase {
        args.push("--rebase");
    }
    if autostash {
        args.push("--autostash");
    }
    if prune {
        args.push("--prune");
    }
    let command = format!("git {}", args.join(" "));
    let output = run_git_capture(&root, &args)?;
    let new_head = head_hash(&root);
    let updated_commits = match (old_head.as_deref(), new_head.as_deref()) {
        (Some(old), Some(new)) if old != new => {
            let range = revision_range(old, new)?;
            git_log_commits(
                &root,
                &[
                    "log",
                    "--date=short",
                    "--pretty=format:%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ad%x1f%s%x1e",
                    END_OF_OPTIONS,
                    &range,
                ],
            )
            .unwrap_or_default()
        }
        _ => Vec::new(),
    };
    Ok(GitPullResult {
        command,
        output: combine_git_output(&output),
        old_head,
        new_head,
        updated_commits,
    })
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_create_branch(
    path: String,
    branch: String,
    start_point: Option<String>,
) -> Result<String, String> {
    git_task(move || git_create_branch_impl(path, branch, start_point)).await
}

fn git_create_branch_impl(
    path: String,
    branch: String,
    start_point: Option<String>,
) -> Result<String, String> {
    let root = require_repo_root(&path)?;
    let branch = branch.trim();
    if branch.is_empty() {
        return Err("新分支名不能为空".to_string());
    }
    let _ = local_branch_ref(branch)?;
    let start = start_point.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(rev) = start {
        if rev.starts_with('-') {
            return Err("起点引用格式无效".to_string());
        }
        run_git(&root, &["switch", "-c", branch, rev])
    } else {
        run_git(&root, &["switch", "-c", branch])
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn git_commit_paths_with_options(
    path: String,
    message: String,
    paths: Vec<String>,
    amend: bool,
) -> Result<String, String> {
    git_task(move || git_commit_paths_with_options_impl(path, message, paths, amend)).await
}

