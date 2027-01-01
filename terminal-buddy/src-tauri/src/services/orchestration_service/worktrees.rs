use super::*;
use crate::models::ai_chat::AiWorktreeInfo;

/// 主仓库基线边界（只读）：起始提交与主工作区脏改动，不搬运、不 stash。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RepoBaseline {
    pub origin_repo: String,
    pub base_branch: Option<String>,
    pub base_commit: String,
    pub source_dirty: bool,
    pub source_status_summary: Option<String>,
}

fn run_git(args: &[&str]) -> std::result::Result<std::process::Output, String> {
    ai_chat_service::git_command()
        .args(args)
        .output()
        .map_err(|e| format!("执行 git 失败：{e}"))
}

pub(crate) fn capture_repo_baseline(project_path: &str) -> RepoBaseline {
    let project_path = PathService::normalize_child_process_path_str(project_path);
    let origin_repo = run_git(&["-C", &project_path, "rev-parse", "--show-toplevel"]).ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    if origin_repo.is_empty() {
        return RepoBaseline::default();
    }
    let base_branch = run_git(&["-C", &project_path, "rev-parse", "--abbrev-ref", "HEAD"]).ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty() && s != "HEAD");
    let base_commit = run_git(&["-C", &project_path, "rev-parse", "--verify", "HEAD^{commit}"]).ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let status_text = run_git(&["-C", &project_path, "status", "--porcelain"]).ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let lines: Vec<&str> = status_text.lines().filter(|l| !l.trim().is_empty()).collect();
    RepoBaseline {
        origin_repo: PathService::normalize_child_process_path_str(&origin_repo),
        base_branch,
        base_commit,
        source_dirty: !lines.is_empty(),
        source_status_summary: if lines.is_empty() { None } else { Some(lines.iter().take(8).cloned().collect::<Vec<_>>().join(" | ")) },
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ChangeSnapshot {
    pub head_commit: String,
    pub dirty: bool,
    pub dirty_count: usize,
    pub diff_digest: String,
    pub stat: String,
}

/// 计算单个未跟踪文件的长度与内容 SHA-256（只返回摘要，不保存/暴露内容）。
/// 符号链接只哈希链接目标文本，不跟随到工作区之外。
fn untracked_file_fingerprint(path: &std::path::Path) -> std::result::Result<(u64, String), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| format!("无法读取未跟踪文件 {}：{e}", path.display()))?;
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(path).map_err(|e| format!("无法读取符号链接 {}：{e}", path.display()))?;
        let text = target.to_string_lossy().to_string();
        let mut hasher = Sha256::new();
        hasher.update(text.as_bytes());
        return Ok((text.len() as u64, hex::encode(hasher.finalize())));
    }
    if !meta.is_file() {
        return Ok((0, "non-file".to_string()));
    }
    let mut file = std::fs::File::open(path).map_err(|e| format!("无法读取未跟踪文件 {}：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = std::io::Read::read(&mut file, &mut buffer)
            .map_err(|e| format!("读取未跟踪文件 {} 失败：{e}", path.display()))?;
        if read == 0 { break; }
        total = total.saturating_add(read as u64);
        hasher.update(&buffer[..read]);
    }
    Ok((total, hex::encode(hasher.finalize())))
}

/// 在给定工作区路径按基线提交计算当前变更快照（服务端事实，不信任自报）。
/// 摘要覆盖：相对基线的二进制安全 diff（`--binary`）、已跟踪/未跟踪状态清单，以及每个未跟踪文件的
/// 路径 + 长度 + 内容 SHA-256。因此只改未跟踪文件或二进制文件内容也会改变摘要，用于同版本审阅与验收。
pub(crate) fn compute_change_snapshot(path: &str, base_commit: &str) -> std::result::Result<ChangeSnapshot, String> {
    let normalized = PathService::normalize_child_process_path_str(path);
    if !std::path::Path::new(&normalized).is_dir() {
        return Err(format!("工作区路径不可访问：{normalized}"));
    }
    let head = run_git(&["-C", &normalized, "rev-parse", "--verify", "HEAD^{commit}"])?;
    if !head.status.success() {
        return Err(format!("无法解析工作区 HEAD：{}", String::from_utf8_lossy(&head.stderr).trim()));
    }
    let head_commit = String::from_utf8_lossy(&head.stdout).trim().to_string();
    let status = run_git(&["-C", &normalized, "status", "--porcelain"])?;
    if !status.status.success() {
        return Err(format!("无法读取工作区状态：{}", String::from_utf8_lossy(&status.stderr).trim()));
    }
    let status_text = String::from_utf8_lossy(&status.stdout).to_string();
    let dirty_lines: Vec<&str> = status_text.lines().filter(|l| !l.trim().is_empty()).collect();
    let base = base_commit.trim();
    let (diff_bytes, stat_text) = if base.is_empty() {
        (Vec::new(), String::new())
    } else {
        let verify = run_git(&["-C", &normalized, "rev-parse", "--verify", &format!("{base}^{{commit}}")])?;
        if !verify.status.success() {
            return Err(format!("基线提交不可访问：{base}"));
        }
        // `--binary` 让二进制文件的内容差异进入 diff（而非仅“Binary files differ”占位）。
        let diff = run_git(&["-C", &normalized, "diff", "--binary", "--no-color", "--no-ext-diff", base])?;
        if !diff.status.success() {
            return Err(format!("无法计算相对基线差异：{}", String::from_utf8_lossy(&diff.stderr).trim()));
        }
        let stat = run_git(&["-C", &normalized, "diff", "--stat", base]).ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        (diff.stdout, stat)
    };
    let untracked_out = run_git(&["-C", &normalized, "ls-files", "--others", "--exclude-standard", "-z"])?;
    if !untracked_out.status.success() {
        return Err(format!("无法列出未跟踪文件：{}", String::from_utf8_lossy(&untracked_out.stderr).trim()));
    }
    let mut untracked_paths: Vec<String> = untracked_out.stdout.split(|b| *b == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| String::from_utf8_lossy(slice).to_string())
        .collect();
    untracked_paths.sort();
    let mut untracked_manifest: Vec<(String, u64, String)> = Vec::with_capacity(untracked_paths.len());
    for rel in &untracked_paths {
        let full = std::path::Path::new(&normalized).join(rel);
        let (len, hash) = untracked_file_fingerprint(&full)?;
        untracked_manifest.push((rel.clone(), len, hash));
    }
    let mut hasher = Sha256::new();
    hasher.update(&diff_bytes);
    hasher.update(b"\n--status--\n");
    hasher.update(dirty_lines.join("\n").as_bytes());
    hasher.update(b"\n--untracked--\n");
    for (rel, len, hash) in &untracked_manifest {
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        hasher.update(len.to_string().as_bytes());
        hasher.update([0u8]);
        hasher.update(hash.as_bytes());
        hasher.update([b'\n']);
    }
    let diff_digest = hex::encode(hasher.finalize());
    let stat_text = if untracked_manifest.is_empty() {
        stat_text
    } else {
        let names: Vec<&str> = untracked_manifest.iter().map(|(p, _, _)| p.as_str()).collect();
        format!("{stat_text}\n未跟踪文件（{}）：{}", names.len(), names.join(", "))
    };
    Ok(ChangeSnapshot {
        head_commit,
        dirty: !dirty_lines.is_empty(),
        dirty_count: dirty_lines.len(),
        diff_digest,
        stat: stat_text,
    })
}

pub(crate) fn compute_change_digest(base_commit: &str, head_commit: &str, diff_digest: &str) -> String {
    format!("cd-{}", &sha256_hex(&format!("{base_commit}\n{head_commit}\n{diff_digest}"))[..32])
}

pub(crate) fn record_to_worktree_info(record: &WorktreeRecord) -> AiWorktreeInfo {
    AiWorktreeInfo {
        branch: record.branch.clone(),
        path: record.path.clone(),
        origin_repo: record.origin_repo.clone(),
        base_branch: record.base_branch.clone(),
        base_commit: Some(record.base_commit.clone()),
        status: Some(record.stage.clone()),
        dirty: record.last_checked_dirty,
        unmerged: record.last_checked_unmerged,
    }
}

/// 更新编排关联会话的 Worktree 状态投影（清理结果跨端可见）。
fn sync_session_worktree_state(owner: &str, record: &WorktreeRecord, cleaned: bool, dirty: Option<bool>, unmerged: Option<bool>, stage: &str) {
    let _ = ai_chat_service::update_session_worktree_state(
        record.session_id.as_deref(), owner, stage, dirty, unmerged, cleaned,
    );
    let _ = ai_chat_service::update_agent_orchestration_meta(
        record.session_id.as_deref().unwrap_or(""), owner, "", None, None, None,
    );
}

/// 受保护的显式清理：活跃、脏工作区或未合并提交都拒绝并返回结构化原因，绝不 `--force`。
pub fn cleanup_worktree(owner: &str, orch_id: &str, worktree_id: &str) -> OrchResult<WorktreeCleanupResult> {
    let snapshot = store::snapshot(owner, orch_id)?;
    let record = snapshot.worktrees.iter().find(|w| w.id == worktree_id)
        .cloned()
        .ok_or_else(|| OrchError::new("worktree_not_found", "未找到该 Worktree 记录"))?;

    // 活跃判定：引用该 Worktree 的尝试仍在活动态，或其关联子会话仍处于运行态。
    let referencing_attempts: Vec<TaskAttempt> = snapshot.attempts.iter()
        .filter(|a| a.worktree_id.as_deref() == Some(worktree_id))
        .cloned().collect();
    let mut active = referencing_attempts.iter().any(|a| a.is_active());
    let mut child_ids: Vec<String> = referencing_attempts.iter().filter_map(|a| a.child_session_id.clone()).collect();
    if let Some(sid) = record.session_id.as_deref() {
        if !child_ids.iter().any(|id| id == sid) { child_ids.push(sid.to_string()); }
    }
    for child_id in &child_ids {
        if let Ok(meta) = ai_chat_service::metadata(child_id, owner) {
            if matches!(meta.status.as_str(), "running" | "approval" | "background" | "stopping") {
                active = true;
            }
        }
    }

    let wt_info = record_to_worktree_info(&record);
    let guard = ai_chat_service::worktree_guard_report(&wt_info, active, record.base_branch.as_deref());
    let now = now_ms();
    let dirty = guard.exists.then_some(guard.dirty);
    let unmerged = guard.exists.then_some(guard.unmerged);

    let mut removed = false;
    let mut reason: Option<BlockReason> = None;
    let next_stage: String;
    if active {
        reason = Some(BlockReason { code: "worktree_active".into(), message: "关联子会话仍在执行中，不能清理 Worktree".into() });
        next_stage = "cleanup_blocked".into();
    } else if !guard.exists {
        // 工作副本已不存在：仅清理 git worktree 登记元数据。
        let _ = ai_chat_service::worktree_cleanup_remove(&wt_info, record.base_branch.as_deref(), false);
        removed = false;
        next_stage = "cleaned".into();
    } else if guard.dirty {
        reason = Some(BlockReason {
            code: "worktree_dirty".into(),
            message: format!("Worktree 仍有 {} 项未提交修改，已保留工作副本：{}", guard.dirty_count, guard.dirty_sample.join(" | ")),
        });
        next_stage = "cleanup_blocked".into();
    } else if guard.unmerged {
        reason = Some(BlockReason {
            code: "worktree_unmerged".into(),
            message: guard.unmerged_detail.clone().unwrap_or_else(|| "Worktree 分支存在尚未合并的提交，已保留工作副本与分支".into()),
        });
        next_stage = "cleanup_blocked".into();
    } else {
        match ai_chat_service::worktree_cleanup_remove(&wt_info, record.base_branch.as_deref(), false) {
            Ok(()) => {
                removed = true;
                next_stage = "cleaned".into();
            }
            Err((code, message)) => {
                reason = Some(BlockReason { code, message });
                next_stage = "cleanup_blocked".into();
            }
        }
    }

    let final_stage = next_stage.clone();
    let final_reason = reason.clone();
    store::mutate(owner, orch_id, |o| {
        let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == worktree_id) else {
            return Ok(((), false));
        };
        rec.stage = final_stage.clone();
        rec.updated_at = now;
        rec.cleanup_checked_at = Some(now);
        rec.last_checked_dirty = dirty;
        rec.last_checked_unmerged = unmerged;
        rec.cleanup_reason = final_reason.clone();
        if removed {
            rec.stage_error = None;
        }
        graph::refresh_status(o);
        Ok(((), true))
    })?;
    if removed {
        sync_session_worktree_state(owner, &record, true, dirty, unmerged, &final_stage);
    } else {
        let _ = ai_chat_service::update_session_worktree_state(
            record.session_id.as_deref(), owner, &final_stage, dirty, unmerged, false,
        );
    }
    after_commit(owner, orch_id);
    let notice_summary = final_reason.as_ref().map(|r| r.message.clone())
        .unwrap_or_else(|| format!("分支 {} 工作副本已移除（保留本地分支）", record.branch));
    wake::publish_orchestration_event(wake::OrchestrationNotice {
        owner,
        orchestration_id: orch_id,
        kind: "orchestration_worktree_cleanup",
        title: if removed { "Worktree 已清理" } else { "Worktree 清理被保护拦截" },
        summary: &notice_summary,
        parent_session_id: Some(snapshot.parent_session_id.as_str()),
        child_session_id: record.session_id.as_deref(),
        task_id: record.task_id.as_deref(),
        attempt_id: record.attempt_id.as_deref(),
        gate_id: None,
        delivery_id: None,
        receipt_id: None,
        focus: Some("worktree"),
    });
    Ok(WorktreeCleanupResult {
        worktree_id: worktree_id.to_string(),
        stage: final_stage,
        removed,
        reason: final_reason,
        dirty,
        unmerged,
    })
}
