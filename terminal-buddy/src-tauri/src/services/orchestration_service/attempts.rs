use super::*;
use std::collections::HashSet;
use std::sync::OnceLock;

use crate::models::ai_chat::{AiSession, AiWorktreeInfo};
use crate::models::orchestration::{
    BlockReason, ExecutionOutcome, InboxReceipt, OrchestrationOriginSpec, StopIntent, TaskAttempt,
    TaskCancelRequest, TaskFailure, TaskRetryRequest, WorktreeRecord, WorktreeStageError,
};
use crate::services::ai_chat_service::{self, DelegatedChildCreate};

/// 派发流程串行锁：防止并发 dispatch 同一任务/幂等键产生双尝试；锁内绝不获取会话锁的写路径。
fn dispatch_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 本次服务运行内已对账过的编排 ID：对账按“服务运行”而非持久时间戳生效，
/// 不因 persisted `reconciled_at` 或收件箱预先加载跳过。测试通过 `forget_for_tests` 模拟进程重启。
fn reconciled_run() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 新落盘的编排在当前运行内视为已对账（本次进程创建的聚合不存在重启恢复窗口）。
pub(crate) fn mark_reconciled(orch_id: &str) {
    if let Ok(mut set) = reconciled_run().lock() {
        set.insert(orch_id.to_string());
    }
}

pub(crate) fn forget_reconciled_for_tests() {
    if let Ok(mut set) = reconciled_run().lock() {
        set.clear();
    }
}

thread_local! {
    static RECONCILING: std::cell::RefCell<HashSet<String>> = std::cell::RefCell::new(HashSet::new());
}

#[cfg(test)]
thread_local! {
    static TEST_FORCE_STOP_FAIL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static TEST_DURING_CREATE_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = std::cell::RefCell::new(None);
    /// 创建子会话并已发出首条消息后、绑定落盘前触发；返回 true 表示模拟进程在此中断（不再绑定）。
    static TEST_AFTER_CHILD_STARTED_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce() -> bool>>> = std::cell::RefCell::new(None);
    /// 取消意图已落盘、尚未调用停止前触发；返回 true 表示模拟进程在此中断（不发送 stop）。
    static TEST_AFTER_STOP_INTENT_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce() -> bool>>> = std::cell::RefCell::new(None);
    static TEST_STOP_CALLS: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());
}

/// 测试故障注入：子会话停止请求失败。
#[cfg(test)]
pub(crate) fn test_set_force_stop_fail(fail: bool) {
    TEST_FORCE_STOP_FAIL.with(|flag| flag.set(fail));
}

/// 测试同步屏障：在首阶段意图落盘后、创建子会话前触发（用于覆盖创建中取消）。
#[cfg(test)]
pub(crate) fn test_set_during_create_hook(hook: Option<Box<dyn FnOnce()>>) {
    TEST_DURING_CREATE_HOOK.with(|slot| *slot.borrow_mut() = hook);
}

#[cfg(test)]
pub(crate) fn test_set_after_child_started_hook(hook: Option<Box<dyn FnOnce() -> bool>>) {
    TEST_AFTER_CHILD_STARTED_HOOK.with(|slot| *slot.borrow_mut() = hook);
}

#[cfg(test)]
pub(crate) fn test_set_after_stop_intent_hook(hook: Option<Box<dyn FnOnce() -> bool>>) {
    TEST_AFTER_STOP_INTENT_HOOK.with(|slot| *slot.borrow_mut() = hook);
}

#[cfg(test)]
pub(crate) fn test_take_stop_calls() -> Vec<String> {
    TEST_STOP_CALLS.with(|calls| std::mem::take(&mut *calls.borrow_mut()))
}

#[cfg(test)]
pub(crate) fn reset_test_hooks() {
    TEST_FORCE_STOP_FAIL.with(|flag| flag.set(false));
    TEST_DURING_CREATE_HOOK.with(|slot| *slot.borrow_mut() = None);
    TEST_AFTER_CHILD_STARTED_HOOK.with(|slot| *slot.borrow_mut() = None);
    TEST_AFTER_STOP_INTENT_HOOK.with(|slot| *slot.borrow_mut() = None);
    TEST_STOP_CALLS.with(|calls| calls.borrow_mut().clear());
}

fn stop_delegated_child(child_id: &str, owner: &str) -> std::result::Result<(), String> {
    #[cfg(test)]
    {
        if TEST_FORCE_STOP_FAIL.with(|flag| flag.get()) {
            return Err("模拟停止子会话失败".into());
        }
        TEST_STOP_CALLS.with(|calls| calls.borrow_mut().push(child_id.to_string()));
    }
    ai_chat_service::force_stop(child_id, owner).map(|_| ())
}

/// 子会话状态变化钩子输入（由 `on_delegated_session_event` 持锁外快照传入）。
#[derive(Clone, Debug, Default)]
pub struct ChildSessionEvent {
    pub child_session_id: String,
    pub parent_session_id: String,
    pub owner: String,
    pub agent_task_id: String,
    pub status: String,
    pub error: Option<String>,
    pub summary: Option<String>,
    pub has_pending_approval: bool,
    pub business_question: Option<String>,
    pub approval_count: usize,
    pub provider: String,
    pub title: String,
}

#[derive(Clone, Debug, Default)]
pub struct DispatchOptions {
    pub retry_of_attempt_id: Option<String>,
    pub retry_request_id: Option<String>,
    pub isolation: Option<String>,
    pub worktree_choice: Option<String>,
    pub target_override: Option<AgentSelection>,
    pub client: Option<String>,
}

#[derive(Clone, Debug)]
pub struct DispatchOutcome {
    pub orchestration: Orchestration,
    pub attempt: TaskAttempt,
    pub task_id: String,
    pub task_key: String,
    pub deduplicated: bool,
}

impl DispatchOutcome {
    pub fn child_session_id(&self) -> Option<&str> {
        self.attempt.child_session_id.as_deref()
    }
    pub fn agent_task_id(&self) -> Option<&str> {
        self.attempt.agent_task_id.as_deref()
    }
}

struct PreparedDispatch {
    selection: AgentSelection,
    permission_mode: Option<String>,
    isolation: String,
    worktree_choice: String,
    worktree_id: Option<String>,
    reuse_worktree: Option<AiWorktreeInfo>,
    baseline: worktrees::RepoBaseline,
    prompt_extra: Option<String>,
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>()) }
}

/// 显式目标里已指定的字段必须逐一保持一致；目标未指定（None）的字段允许按目录解析补齐。
fn selection_matches(target: &AgentSelection, spec: &AgentSelection, _strict: bool) -> bool {
    if target.agent.trim().is_empty() {
        return true;
    }
    if target.agent != spec.agent {
        return false;
    }
    let field_ok = |target_field: &Option<String>, spec_field: &Option<String>| -> bool {
        match target_field.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(wanted) => spec_field.as_deref().map(str::trim) == Some(wanted),
            None => true,
        }
    };
    field_ok(&target.provider_id, &spec.provider_id)
        && field_ok(&target.model, &spec.model)
        && field_ok(&target.reasoning_effort, &spec.reasoning_effort)
}

fn merge_selection(target: &AgentSelection, spec: &AgentSelection) -> AgentSelection {
    AgentSelection {
        agent: if target.agent.trim().is_empty() { spec.agent.clone() } else { target.agent.clone() },
        provider_id: target.provider_id.clone().filter(|s| !s.trim().is_empty()).or_else(|| spec.provider_id.clone()),
        model: target.model.clone().filter(|s| !s.trim().is_empty()).or_else(|| spec.model.clone()),
        reasoning_effort: target.reasoning_effort.clone().filter(|s| !s.trim().is_empty()).or_else(|| spec.reasoning_effort.clone()),
    }
}

fn latest_changes_requested_feedback(o: &Orchestration, task: &LogicalTask) -> Option<String> {
    let delivery_id = task.latest_delivery_id.as_deref()?;
    o.reviews.iter().rev()
        .find(|r| r.delivery_id == delivery_id && r.decision != "approved")
        .map(|r| format!("审阅 {}（{}）：{}", r.id, r.decision, r.comments))
}

/// 构造编排尝试实际首条消息：任务书 + 主控有作用域的派发补充 + 服务端可信前置交付/工作区/验收与结构化报告要求。
fn build_attempt_prompt(
    o: &Orchestration,
    task: &LogicalTask,
    attempt: &TaskAttempt,
    prepared: &PreparedDispatch,
    supplement: &str,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!(
        "【编排任务（服务端事实）】\nplanId=\"{}\" taskKey=\"{}\" taskId=\"{}\" attemptId=\"{}\" attemptNo={} role=\"{}\" reviewRequired={}",
        o.id, task.key, task.id, attempt.id, attempt.attempt_no, task.role, task.review_required
    ));
    let brief_trim = task.brief.trim();
    parts.push(format!("【任务书】\n{brief_trim}"));
    if !supplement.is_empty() && supplement != brief_trim {
        parts.push(format!("【本次派发补充（主控提供，须在本任务范围内执行）】\n{}", truncate_chars(supplement, 6000)));
    }
    // 前置依赖与可信交付引用（供实施或审阅节点定位工作区、交付 ID 与验收范围）。
    let mut dep_lines: Vec<String> = Vec::new();
    let mut review_delivery: Option<Delivery> = None;
    for dep_id in &task.depends_on {
        let Some(dep) = task_by_id(o, dep_id) else { continue };
        let Some(did) = dep.latest_delivery_id.as_deref() else { continue };
        let Some(delivery) = o.deliveries.iter().find(|d| d.id == did) else { continue };
        let wt_ref = delivery.change_ref.branch.as_deref().map(|b| format!(" branch=\"{b}\"")).unwrap_or_default();
        dep_lines.push(format!(
            "- 任务 {}（{}，{}）deliveryId=\"{}\" changeDigest=\"{}\" 第{}轮 工作区=\"{}\"{} head={} 变更：{} 交付说明：{}",
            dep.key, dep.title, dep.role, delivery.id, delivery.change_digest, delivery.round,
            delivery.change_ref.path, wt_ref,
            delivery.change_ref.head_commit.chars().take(12).collect::<String>(),
            truncate_chars(&delivery.change_ref.stat, 200),
            truncate_chars(&delivery.summary, 300),
        ));
        if task.role == "review" && review_delivery.is_none() {
            review_delivery = Some(delivery.clone());
        }
    }
    if !dep_lines.is_empty() {
        parts.push(format!("【前置交付（服务端生成，可作为交付引用）】\n{}", dep_lines.join("\n")));
    }
    let workspace_ref = match prepared.isolation.as_str() {
        "worktree" => match prepared.reuse_worktree.as_ref() {
            Some(wt) => format!("复用独立 Worktree path=\"{}\" branch=\"{}\" baseCommit=\"{}\"", wt.path, wt.branch, wt.base_commit.clone().unwrap_or_default()),
            None => format!("新建独立 Worktree（基线提交 {}，路径见本会话工作目录）", prepared.baseline.base_commit),
        },
        _ => format!("共享工作区 path=\"{}\"", o.project_path),
    };
    let baseline = if prepared.baseline.base_commit.trim().is_empty() { "-".to_string() } else { prepared.baseline.base_commit.clone() };
    parts.push(format!("【工作区与基线】\n{workspace_ref}\n基线提交：{baseline}"));
    let gate_lines: Vec<String> = task.gates.iter().filter_map(|b| {
        o.gates.iter().find(|g| g.id == b.gate_id).map(|g| format!(
            "- {}（{}）：{}",
            if g.phase == "before_start" { "开始前门" } else { "验收门" }, g.kind, g.prompt
        ))
    }).collect();
    if !gate_lines.is_empty() {
        parts.push(format!("【人工决策/验收条件】\n{}", gate_lines.join("\n")));
    }
    if task.role == "review" {
        let (delivery_id, digest, scope) = match review_delivery.as_ref() {
            Some(d) => (
                d.id.clone(),
                d.change_digest.clone(),
                format!(
                    "审阅被审阅任务的当前交付（工作区=\"{}\"{}，变更：{}，测试证据 {} 项，已知问题 {} 项）",
                    d.change_ref.path,
                    d.change_ref.branch.as_deref().map(|b| format!(" branch=\"{b}\"")).unwrap_or_default(),
                    truncate_chars(&d.change_ref.stat, 200),
                    d.tests.len(), d.known_issues.len(),
                ),
            ),
            None => (
                "<缺失前置交付>".into(), String::new(),
                "前置任务尚未提交可审阅的交付；无法审阅时请如实说明阻塞，不得伪造审阅".into(),
            ),
        };
        parts.push(format!(
            "【审阅任务要求（服务端生成）】\n你是本编排指定的审阅节点。审阅目标：deliveryId=\"{delivery_id}\" changeDigest=\"{digest}\"。\n验收范围：{}。\n必须用 tb_task_report(kind=\"review\", deliveryId=\"{delivery_id}\", decision=\"approved|changes_requested|rejected\", comments=\"...\", clientRequestId=\"...\") 提交审阅结论；只有当前有效且内容未变化的交付会被接受。",
            scope,
        ));
    } else {
        parts.push(format!(
            "【结构化交付要求（服务端生成）】\n本次执行属于持久编排尝试{}。结束前必须调用 tb_task_report(kind=\"delivery\", summary=\"...\", tests=[{{\"command\":\"...\",\"status\":\"passed|failed|not_run\",\"excerpt\":\"...\"}}], knownIssues=[...], clientRequestId=\"...\") 提交交付；服务端会按工作区相对基线 {} 计算变更摘要（含未跟踪与二进制文件），未提交结构化交付将判为 delivery_missing 并阻断后继。",
            if task.review_required { "，后续需由指定审阅节点审核与人工验收" } else { "" },
            if prepared.baseline.base_commit.trim().is_empty() { "基线".to_string() } else { format!("基线 {}", prepared.baseline.base_commit.chars().take(12).collect::<String>()) },
        ));
    }
    if let Some(extra) = prepared.prompt_extra.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(extra.to_string());
    }
    parts.join("\n\n")
}

fn retry_prompt_extra(o: &Orchestration, task: &LogicalTask, previous: Option<&TaskAttempt>) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(feedback) = latest_changes_requested_feedback(o, task) {
        parts.push(format!("【审阅退回意见，必须处理】\n{feedback}"));
    }
    if let Some(prev) = previous {
        if let Some(failure) = prev.failure.as_ref() {
            parts.push(format!("【上次尝试记录】\n第 {} 次尝试（{}）失败：{}（{}）。请保留历史并避免重复同一问题。", prev.attempt_no, prev.id, failure.code, truncate_chars(&failure.message, 400)));
        }
    }
    if parts.is_empty() { None } else { Some(parts.join("\n\n")) }
}

fn find_dedupe_attempt<'a>(o: &'a Orchestration, task: &LogicalTask, key: Option<&str>) -> OrchResult<Option<&'a TaskAttempt>> {
    let Some(key) = key.map(str::trim).filter(|s| !s.is_empty()) else { return Ok(None) };
    if let Some(existing) = o.attempts.iter().find(|a| a.idempotency_key.as_deref() == Some(key)) {
        if existing.task_id != task.id {
            return orch_err("client_request_id_conflict", "clientRequestId 已用于其他逻辑任务的尝试");
        }
        return Ok(Some(existing));
    }
    Ok(None)
}

/// 校验依赖与状态并解析本次尝试的冻结选择、隔离策略与基线（读取阶段，不持锁）。
fn validate_and_resolve(
    o: &Orchestration,
    task: &LogicalTask,
    spec: &DelegatedChildCreate,
    opts: &DispatchOptions,
    baseline: worktrees::RepoBaseline,
) -> OrchResult<PreparedDispatch> {
    let retry = opts.retry_of_attempt_id.is_some() || opts.retry_request_id.is_some();
    let current = task.current_attempt_id.as_deref().and_then(|id| attempt_by_id(o, id)).cloned();
    if let Some(cur) = current.as_ref() {
        if cur.status == "needs_reconciliation" {
            return orch_err("attempt_status_unknown", "当前尝试状态待对账（needs_reconciliation），需先显式对账/停止确认后才能重试");
        }
        if cur.stop_intent.is_some() {
            return orch_err("attempt_stopping", "当前尝试已记录停止意图，等待确认停止后才能重试/重新派发");
        }
        if cur.is_active() {
            if retry {
                return orch_err("attempt_still_active", format!("当前尝试 {} 仍在执行（{}），不能重试；请先显式取消/停止", cur.id, cur.status));
            }
            return orch_err("task_not_ready", format!("任务 {} 当前已有活动尝试 {}", task.key, cur.id));
        }
    }
    let status = graph::task_status(o, task);
    if retry {
        if !matches!(status, "failed" | "interrupted" | "changes_requested") {
            return orch_err("task_not_retryable", format!("任务 {} 当前状态为 {status}，仅 failed / interrupted / changes_requested 可重试", task.key));
        }
        let cur = current.as_ref().ok_or_else(|| OrchError::new("stale_attempt", "任务没有可重试的历史尝试"))?;
        if let Some(expected) = opts.retry_of_attempt_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if expected != cur.id {
                return orch_err("stale_attempt", format!("retryOfAttemptId={expected} 不是任务当前尝试 {}", cur.id));
            }
        }
    } else if status != "ready" {
        return orch_err("task_not_ready", format!("任务 {} 当前状态为 {status}，仅 ready 可派发", task.key));
    }

    let spec_selection = AgentSelection {
        agent: spec.agent.clone(),
        provider_id: spec.provider_id.clone(),
        model: spec.model.clone(),
        reasoning_effort: spec.reasoning_effort.clone(),
    };
    let selection = if retry {
        match opts.target_override.as_ref() {
            Some(overridden) => {
                if task.target_explicit {
                    return orch_err("target_selection_locked", "任务已绑定用户显式目标，重试不得更换引擎/供应商/模型/档位");
                }
                graph::normalize_target(overridden, &o.requested_targets)?
            }
            None => {
                if !task.target.agent.trim().is_empty() && task.target_explicit {
                    if !selection_matches(&task.target, &spec_selection, true) {
                        return orch_err("target_selection_mismatch", "重试必须保持任务冻结的引擎/供应商/模型/档位，禁止静默替换");
                    }
                    task.target.clone()
                } else if !task.target.agent.trim().is_empty() {
                    graph::normalize_target(&spec_selection, &o.requested_targets)?
                } else {
                    graph::normalize_target(&spec_selection, &o.requested_targets)?
                }
            }
        }
    } else if task.target_explicit {
        if !selection_matches(&task.target, &spec_selection, true) {
            return orch_err("target_selection_mismatch", "派发目标与任务冻结的用户显式选择不一致，禁止替换引擎/供应商/模型/档位");
        }
        merge_selection(&task.target, &spec_selection)
    } else if task.target.agent.trim().is_empty() {
        graph::normalize_target(&spec_selection, &o.requested_targets)?
    } else if selection_matches(&task.target, &spec_selection, true) {
        merge_selection(&task.target, &spec_selection)
    } else {
        graph::normalize_target(&spec_selection, &o.requested_targets)?
    };

    let permission_mode = if retry {
        current.as_ref().and_then(|c| c.permission_mode.clone()).or_else(|| spec.permission_mode.clone())
    } else {
        spec.permission_mode.clone()
    };
    let isolation = opts.isolation.clone().or_else(|| {
        if retry { current.as_ref().map(|c| c.isolation.clone()) } else { None }
    }).unwrap_or_else(|| if spec.use_worktree { "worktree".into() } else { "shared".into() });
    if !matches!(isolation.as_str(), "shared" | "worktree") {
        return orch_err("invalid_argument", format!("isolation 只允许 shared 或 worktree：{isolation}"));
    }
    let worktree_choice = opts.worktree_choice.clone().or_else(|| {
        if retry { None } else if isolation == "worktree" { Some("new".into()) } else { Some("shared".into()) }
    }).unwrap_or_else(|| if isolation == "worktree" { "new".into() } else { "shared".into() });

    let mut worktree_id: Option<String> = None;
    let mut reuse_worktree: Option<AiWorktreeInfo> = None;
    if isolation == "worktree" {
        if let Some(target_attempt_id) = worktree_choice.strip_prefix("reuseAttempt:") {
            let old = o.attempts.iter().find(|a| a.id == target_attempt_id.trim())
                .ok_or_else(|| OrchError::new("worktree_reuse_rejected", "reuseAttempt 指定的旧尝试不存在"))?;
            if old.task_id != task.id {
                return orch_err("worktree_reuse_rejected", "只能复用同一逻辑任务的旧尝试 Worktree");
            }
            if old.status == "needs_reconciliation" || !old.is_terminal() {
                return orch_err("worktree_reuse_rejected", "旧尝试尚未确认终态，不能复用其 Worktree");
            }
            let record = old.worktree_id.as_deref().and_then(|wid| o.worktrees.iter().find(|w| w.id == wid))
                .ok_or_else(|| OrchError::new("worktree_reuse_rejected", "旧尝试没有可复用的 Worktree 记录"))?;
            if matches!(record.stage.as_str(), "cleaned" | "merged" | "failed") {
                return orch_err("worktree_reuse_rejected", format!("旧 Worktree 当前阶段为 {}，不可复用", record.stage));
            }
            if record.base_commit.trim().is_empty() || record.base_commit != baseline.base_commit {
                return orch_err("worktree_reuse_rejected", "旧 Worktree 基线提交与当前仓库基线不一致，拒绝复用");
            }
            let info = worktrees::record_to_worktree_info(record);
            let guard = ai_chat_service::worktree_guard_report(&info, false, record.base_branch.as_deref());
            if !guard.exists {
                return orch_err("worktree_reuse_rejected", "旧 Worktree 工作副本已不存在");
            }
            if guard.dirty {
                return orch_err("worktree_reuse_rejected", format!("旧 Worktree 有 {} 项未提交修改，拒绝复用", guard.dirty_count));
            }
            worktree_id = Some(record.id.clone());
            reuse_worktree = Some(info);
        } else {
            if baseline.origin_repo.is_empty() || baseline.base_commit.trim().is_empty() {
                return orch_err("worktree_failed", "当前项目不是 Git 仓库或无法解析起始提交，不能创建 Worktree");
            }
            worktree_id = Some(new_id("wt"));
        }
    }
    let prompt_extra = if retry { retry_prompt_extra(o, task, current.as_ref()) } else { None };
    Ok(PreparedDispatch {
        selection,
        permission_mode,
        isolation,
        worktree_choice,
        worktree_id,
        reuse_worktree,
        baseline,
        prompt_extra,
    })
}

fn dedupe_outcome(o: &Orchestration, task: &LogicalTask, attempt: &TaskAttempt) -> DispatchOutcome {
    DispatchOutcome {
        orchestration: o.clone(),
        attempt: attempt.clone(),
        task_id: task.id.clone(),
        task_key: task.key.clone(),
        deduplicated: true,
    }
}

fn update_worktree_record_stage(owner: &str, orch_id: &str, worktree_id: &str, stage: &str, error: Option<WorktreeStageError>, now: i64) {
    let _ = store::mutate(owner, orch_id, |o| {
        let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == worktree_id) else { return Ok(((), false)) };
        rec.stage = stage.to_string();
        rec.updated_at = now;
        if error.is_some() { rec.stage_error = error; }
        if stage == "agent_starting" && rec.initialized_at.is_none() { rec.initialized_at = Some(now); }
        Ok(((), true))
    });
}

/// 为逻辑任务创建一次新尝试（也承担显式重试），服务端先落意图再创建子会话。
pub fn dispatch_attempt(
    owner: &str,
    parent_session_id: &str,
    plan_id: &str,
    task_key: &str,
    mut spec: DelegatedChildCreate,
    opts: DispatchOptions,
) -> OrchResult<DispatchOutcome> {
    let _dispatch_guard = dispatch_lock().lock().map_err(|_| OrchError::new("orchestration_busy", "编排派发锁不可用"))?;
    let snapshot = ensure_reconciled(owner, plan_id)?;
    if snapshot.parent_session_id != parent_session_id {
        return orch_err("orchestration_forbidden", "编排不属于当前父会话");
    }
    let task = task_by_key(&snapshot, task_key).cloned()
        .ok_or_else(|| OrchError::new("task_not_found", format!("未找到逻辑任务：{task_key}")))?;
    let dedupe_key = spec.client_request_id.clone().or(opts.retry_request_id.clone())
        .map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(existing) = find_dedupe_attempt(&snapshot, &task, dedupe_key.as_deref())? {
        return Ok(dedupe_outcome(&snapshot, &task, existing));
    }
    // 主控传入的 task 是本次派发的有作用域补充，不覆盖计划 brief；重试路径传回 brief 副本时忽略。
    let supplement = spec.task.trim().to_string();

    // 读取阶段：计算基线并校验复用 Worktree（锁外 Git 只读访问）。
    let baseline = worktrees::capture_repo_baseline(&snapshot.project_path);
    let prepared = validate_and_resolve(&snapshot, &task, &spec, &opts, baseline)?;

    // 第一阶段持久化：创建尝试（created）与 planned Worktree 记录，意图先落盘。
    let plan_id_owned = plan_id.to_string();
    let task_key_owned = task.key.clone();
    let dedupe_key_inner = dedupe_key.clone();
    let retry_flag = opts.retry_of_attempt_id.is_some() || opts.retry_request_id.is_some();
    let (attempt, task_snapshot) = {
        let (value, _cell) = store::mutate(owner, &plan_id_owned, |o| {
            let task = task_by_key(o, &task_key_owned).cloned()
                .ok_or_else(|| OrchError::new("task_not_found", "逻辑任务不存在"))?;
            let _ = &dedupe_key_inner;
            // 锁内快速重验（防止与上一次派发之间状态变化）。
            let status = graph::task_status(o, &task);
            if retry_flag {
                if !matches!(status, "failed" | "interrupted", ) && status != "changes_requested" {
                    return Err(OrchError::new("task_not_retryable", format!("任务状态为 {status}，不可重试")));
                }
            } else if status != "ready" {
                return Err(OrchError::new("task_not_ready", format!("任务状态为 {status}，不可派发")));
            }
            let now = now_ms();
            let attempt_no = o.attempts.iter().filter(|a| a.task_id == task.id).map(|a| a.attempt_no).max().unwrap_or(0) + 1;
            let attempt = TaskAttempt {
                id: new_id("att"),
                task_id: task.id.clone(),
                attempt_no,
                idempotency_key: dedupe_key_clone(&spec_client_key(&dedupe_key, &opts)),
                child_session_id: None,
                agent_task_id: None,
                selection: prepared.selection.clone(),
                permission_mode: prepared.permission_mode.clone(),
                isolation: prepared.isolation.clone(),
                worktree_choice: Some(prepared.worktree_choice.clone()),
                worktree_id: prepared.worktree_id.clone(),
                baseline_branch: prepared.baseline.base_branch.clone(),
                baseline_commit: if prepared.baseline.base_commit.trim().is_empty() { None } else { Some(prepared.baseline.base_commit.clone()) },
                workspace_path: None,
                status: "created".into(),
                execution_outcome: None,
                failure: None,
                delivery_id: None,
                started_at: now,
                ended_at: None,
                superseded_by: None,
                late_events: Vec::new(),
                last_event_stamp: None,
                stop_intent: None,
            };
            if let Some(old_id) = task.current_attempt_id.as_deref() {
                if let Some(old) = attempt_by_id_mut(o, old_id) {
                    old.superseded_by = Some(attempt.id.clone());
                }
            }
            o.attempts.push(attempt.clone());
            if let Some(t) = task_by_id_mut(o, &task.id) {
                t.current_attempt_id = Some(attempt.id.clone());
                t.attempt_ids.push(attempt.id.clone());
                t.execution_status = "running".into();
                t.block_reason = None;
                if t.role == "review" {
                    t.review_submitted = false;
                    t.review_status = "not_required".into();
                } else if t.review_required {
                    t.review_status = "pending".into();
                } else {
                    t.review_status = "not_required".into();
                }
                if !t.target_explicit || t.target.agent.trim().is_empty() {
                    t.target = prepared.selection.clone();
                }
                t.updated_at = now;
                t.revision = t.revision.saturating_add(1);
            }
            if prepared.isolation == "worktree" {
                if let Some(wid) = prepared.worktree_id.clone() {
                    if let Some(existing_wt) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                        existing_wt.attempt_id = Some(attempt.id.clone());
                        existing_wt.stage = "agent_starting".into();
                        existing_wt.updated_at = now;
                        existing_wt.stage_error = None;
                    } else {
                        let baseline = &prepared.baseline;
                        o.worktrees.push(WorktreeRecord {
                            id: wid,
                            orchestration_id: Some(o.id.clone()),
                            task_id: Some(task.id.clone()),
                            attempt_id: Some(attempt.id.clone()),
                            session_id: None,
                            origin_repo: baseline.origin_repo.clone(),
                            base_branch: baseline.base_branch.clone(),
                            base_commit: baseline.base_commit.clone(),
                            source_dirty: baseline.source_dirty,
                            source_status_summary: baseline.source_status_summary.clone(),
                            branch: String::new(),
                            path: String::new(),
                            stage: "planned".into(),
                            stage_error: None,
                            created_at: now,
                            updated_at: now,
                            initialized_at: None,
                            agent_started_at: None,
                            cleanup_checked_at: None,
                            last_checked_dirty: None,
                            last_checked_unmerged: None,
                            cleanup_reason: None,
                        });
                    }
                }
            }
            graph::refresh_status(o);
            Ok(((attempt, task.clone()), true))
        })?;
        value
    };

    let task_id = task_snapshot.id.clone();
    let task_key_out = task_snapshot.key.clone();
    let is_new_worktree = prepared.isolation == "worktree" && prepared.reuse_worktree.is_none();
    let is_reuse = prepared.reuse_worktree.is_some();

    // 第二阶段：准备 Worktree -> 创建子会话（编排模式：结构化任务书 + orchestrated wake）。
    let now = now_ms();
    if let Some(wid) = prepared.worktree_id.as_deref() {
        if is_new_worktree {
            update_worktree_record_stage(owner, plan_id, wid, "creating", None, now);
        } else if is_reuse {
            update_worktree_record_stage(owner, plan_id, wid, "agent_starting", None, now);
        }
    }
    spec.task = build_attempt_prompt(&snapshot, &task_snapshot, &attempt, &prepared, &supplement);
    spec.title = Some(task_snapshot.title.clone());
    spec.role = task_snapshot.role.clone();
    spec.agent = prepared.selection.agent.clone();
    spec.provider_id = prepared.selection.provider_id.clone();
    spec.model = prepared.selection.model.clone();
    spec.reasoning_effort = prepared.selection.reasoning_effort.clone();
    spec.permission_mode = prepared.permission_mode.clone();
    spec.use_worktree = is_new_worktree;
    spec.reuse_worktree = prepared.reuse_worktree.clone();
    spec.raw_prompt = true;
    spec.wake_mode = "orchestrated".into();
    spec.client_request_id = attempt.idempotency_key.clone();
    spec.orchestration = Some(OrchestrationOriginSpec {
        orchestration_id: plan_id.to_string(),
        logical_task_id: task_id.clone(),
        attempt_id: attempt.id.clone(),
        attempt_no: attempt.attempt_no,
    });

    #[cfg(test)]
    TEST_DURING_CREATE_HOOK.with(|slot| {
        if let Some(hook) = slot.borrow_mut().take() { hook(); }
    });

    let created = ai_chat_service::create_delegated_child(owner, parent_session_id, spec);
    let (agent_task_id, child_id) = match created {
        Ok((agent_task_id, child_id, _dedup)) => (agent_task_id, child_id),
        Err(error) => {
            let now = now_ms();
            let message = error.clone();
            let mut cancelled_during_create = false;
            let _ = store::mutate(owner, plan_id, |o| {
                let cancelled = attempt_by_id(o, &attempt.id).is_some_and(|a| a.status == "cancelled" || a.stop_intent.is_some())
                    || task_by_id(o, &task_id).is_some_and(|t| t.execution_status == "cancelled");
                if cancelled {
                    cancelled_during_create = true;
                    if let Some(wid) = prepared.worktree_id.as_deref() {
                        if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                            rec.stage = "failed".into();
                            rec.stage_error = Some(WorktreeStageError { stage: "creating".into(), code: "task_cancelled".into(), message: truncate_chars(&message, 500) });
                            rec.updated_at = now;
                        }
                    }
                    graph::refresh_status(o);
                    return Ok(((), true));
                }
                let (code, stage) = if is_new_worktree && (error.contains("Worktree") || error.contains("起始提交") || error.contains("git")) {
                    ("worktree_failed".to_string(), "creating")
                } else if is_reuse {
                    ("worktree_failed".to_string(), "agent_starting")
                } else {
                    ("spawn_failed".to_string(), "agent_starting")
                };
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.status = "failed".into();
                    a.ended_at = Some(now);
                    a.execution_outcome = Some(ExecutionOutcome { kind: "failed".into(), code: code.clone(), message: Some(truncate_chars(&message, 600)), evidence_at: now });
                    a.failure = Some(TaskFailure { code: code.clone(), message: truncate_chars(&message, 800), child_session_status: None, child_error: None, at: now });
                }
                if let Some(t) = task_by_id_mut(o, &task_id) {
                    t.execution_status = "failed".into();
                    t.block_reason = Some(BlockReason { code: code.clone(), message: truncate_chars(&message, 400) });
                    t.updated_at = now;
                    t.revision = t.revision.saturating_add(1);
                }
                if let Some(wid) = prepared.worktree_id.as_deref() {
                    if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                        rec.stage = "failed".into();
                        rec.stage_error = Some(WorktreeStageError { stage: stage.into(), code: code.clone(), message: truncate_chars(&message, 500) });
                        rec.updated_at = now;
                    }
                }
                graph::refresh_status(o);
                Ok(((), true))
            })?;
            if cancelled_during_create {
                // 创建失败且无子会话可停止：确认停止（无子会话）后才写入取消终态。
                confirm_cancellation(owner, plan_id, &attempt.id, &task_id, None)
                    .map_err(|e| OrchError::new("cancel_persist_failed", format!("取消终态落盘失败：{}", e.message)))?;
                after_commit(owner, plan_id);
                return Err(OrchError::new("task_cancelled", "任务在创建子会话过程中已被取消"));
            }
            after_commit(owner, plan_id);
            let code = if is_new_worktree && (error.contains("Worktree") || error.contains("起始提交") || error.contains("git")) {
                "worktree_failed".to_string()
            } else if is_reuse {
                "worktree_failed".to_string()
            } else {
                "spawn_failed".to_string()
            };
            return Err(OrchError::new(code, message));
        }
    };

    #[cfg(test)]
    {
        // 模拟进程在“子会话已启动并收到首条消息、但尚未绑定 child_session_id”窗口中断：
        // 不再执行绑定落盘，持久快照保持 attempt 无 childSessionId + 子会话文件已落盘的真实形态。
        let crash = TEST_AFTER_CHILD_STARTED_HOOK.with(|slot| {
            if let Some(hook) = slot.borrow_mut().take() { hook() } else { false }
        });
        if crash {
            return Err(OrchError::new("simulated_crash", "测试模拟进程在子会话绑定前中断"));
        }
    }

    // 读取子会话元数据（Worktree 路径、项目路径、基线）后写入第三阶段状态。
    let child_meta = ai_chat_service::metadata(&child_id, owner).ok();
    let child_worktree = child_meta.as_ref().and_then(|m| m.worktree.clone());
    let fallback_workspace = child_meta.as_ref().map(|m| m.project_path.clone()).unwrap_or_else(|| snapshot.project_path.clone());
    let workspace_path = child_worktree.as_ref().map(|w| w.path.clone())
        .or_else(|| prepared.worktree_id.as_deref().and_then(|wid| snapshot.worktrees.iter().find(|w| w.id == wid).map(|w| w.path.clone())).filter(|p| !p.trim().is_empty()))
        .unwrap_or(fallback_workspace);
    let wt_base_commit = child_worktree.as_ref().and_then(|w| w.base_commit.clone())
        .or_else(|| prepared.worktree_id.as_deref().and_then(|wid| snapshot.worktrees.iter().find(|w| w.id == wid).map(|w| w.base_commit.clone())));
    let now = now_ms();
    let bind_result = store::mutate(owner, plan_id, |o| {
        let existing_status = attempt_by_id(o, &attempt.id).map(|a| a.status.clone());
        let Some(existing_status) = existing_status else { return Ok((false, false)); };
        // 绑定阶段必须重检取消意图：创建中取消时不得把任务写回 running，也不得覆盖已取消尝试。
        let cancelled = existing_status == "cancelled"
            || attempt_by_id(o, &attempt.id).is_some_and(|a| a.stop_intent.is_some())
            || task_by_id(o, &task_id).is_some_and(|t| t.execution_status == "cancelled");
        if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
            a.child_session_id = Some(child_id.clone());
            a.agent_task_id = Some(agent_task_id.clone());
            if !cancelled && a.status == "created" {
                a.status = "running".into();
            }
            a.workspace_path = Some(workspace_path.clone());
            if let Some(base) = wt_base_commit.clone().filter(|s| !s.trim().is_empty()) {
                a.baseline_commit = Some(base);
            }
            if let Some(branch) = child_worktree.as_ref().and_then(|w| w.base_branch.clone()) {
                a.baseline_branch = Some(branch);
            }
        }
        if !cancelled {
            if let Some(task) = task_by_id_mut(o, &task_id) {
                if task.current_attempt_id.as_deref() == Some(attempt.id.as_str())
                    && task.execution_status != "cancelled" {
                    task.execution_status = "running".into();
                }
            }
        }
        if let Some(wid) = prepared.worktree_id.as_deref() {
            if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                if let Some(wt) = child_worktree.as_ref() {
                    rec.branch = wt.branch.clone();
                    rec.path = wt.path.clone();
                    rec.origin_repo = wt.origin_repo.clone();
                    if wt.base_branch.is_some() { rec.base_branch = wt.base_branch.clone(); }
                    if let Some(base) = wt.base_commit.clone() { rec.base_commit = base; }
                }
                rec.session_id = Some(child_id.clone());
                rec.attempt_id = Some(attempt.id.clone());
                rec.updated_at = now;
                rec.stage_error = None;
                if cancelled {
                    if rec.stage != "failed" { rec.stage = "created".into(); }
                } else {
                    rec.stage = "active".into();
                    rec.initialized_at.get_or_insert(now);
                    rec.agent_started_at.get_or_insert(now);
                    rec.last_checked_dirty = Some(false);
                }
            }
        }
        let o_snapshot = o.clone();
        index_orchestration(&o_snapshot);
        graph::refresh_status(o);
        Ok((cancelled, true))
    });
    let (_bind_cancelled, _) = match bind_result {
        Ok(value) => value,
        Err(bind_error) => {
            // 子会话已启动但绑定落盘失败：先停止子会话避免孤儿运行，再重试落盘记录 childSessionId 与失败/未知状态。
            let stop_result = stop_delegated_child(&child_id, owner);
            let stop_ok = stop_result.is_ok();
            let stop_error = stop_result.err().unwrap_or_default();
            let message = format!("绑定落盘失败：{}", bind_error.message);
            let compensation = store::mutate(owner, plan_id, |o| {
                let existing_intent = attempt_by_id(o, &attempt.id).and_then(|a| a.stop_intent.clone());
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.child_session_id = Some(child_id.clone());
                    a.agent_task_id = Some(agent_task_id.clone());
                    a.workspace_path = Some(workspace_path.clone());
                    if let Some(base) = wt_base_commit.clone().filter(|s| !s.trim().is_empty()) {
                        a.baseline_commit = Some(base);
                    }
                    if let Some(branch) = child_worktree.as_ref().and_then(|w| w.base_branch.clone()) {
                        a.baseline_branch = Some(branch);
                    }
                }
                if let Some(wid) = prepared.worktree_id.as_deref() {
                    if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                        if let Some(wt) = child_worktree.as_ref() {
                            rec.branch = wt.branch.clone(); rec.path = wt.path.clone(); rec.origin_repo = wt.origin_repo.clone();
                            if wt.base_branch.is_some() { rec.base_branch = wt.base_branch.clone(); }
                            if let Some(base) = wt.base_commit.clone() { rec.base_commit = base; }
                        }
                        rec.session_id = Some(child_id.clone());
                        rec.attempt_id = Some(attempt.id.clone());
                        rec.updated_at = now;
                    }
                }
                if stop_ok && existing_intent.is_some() {
                    // 创建中已记录取消意图且子会话确认停止：最终落为 cancelled，而不是孤立失败。
                    let intent = existing_intent.unwrap();
                    let reason = if intent.reason.trim().is_empty() { "用户取消任务".to_string() } else { intent.reason };
                    let client = intent.client.unwrap_or_else(|| "unknown".into());
                    apply_cancelled_state_in(o, &task_id, Some(&attempt.id), Some(&child_id), &reason, owner, &client, now, true);
                    if let Some(wid) = prepared.worktree_id.as_deref() {
                        if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                            if rec.stage != "failed" { rec.stage = "created".into(); }
                        }
                    }
                } else if stop_ok {
                    // 绑定落盘失败的补偿必须落为失败：停止子会话本身触发的 forceStopped 事件不得把逻辑任务改写成“已取消”。
                    if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                        a.status = "failed".into();
                        a.ended_at = Some(now);
                        a.execution_outcome = Some(ExecutionOutcome { kind: "failed".into(), code: "bind_persist_failed".into(), message: Some(truncate_chars(&message, 600)), evidence_at: now });
                        a.failure = Some(TaskFailure { code: "bind_persist_failed".into(), message: truncate_chars(&message, 800), child_session_status: None, child_error: None, at: now });
                    }
                    if let Some(t) = task_by_id_mut(o, &task_id) {
                        if t.current_attempt_id.as_deref() == Some(attempt.id.as_str()) {
                            t.execution_status = "failed".into();
                            t.block_reason = Some(BlockReason { code: "bind_persist_failed".into(), message: truncate_chars(&message, 400) });
                            t.updated_at = now;
                            t.revision = t.revision.saturating_add(1);
                        }
                    }
                    if let Some(wid) = prepared.worktree_id.as_deref() {
                        if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                            rec.stage = "failed".into();
                            rec.stage_error = Some(WorktreeStageError { stage: "bind".into(), code: "bind_persist_failed".into(), message: truncate_chars(&message, 500) });
                        }
                    }
                } else {
                    // 停止未确认：保留停止意图与子会话关联，转入待对账，禁止重派。
                    let detail = format!("{message}；{stop_error}");
                    apply_stop_unconfirmed_in(o, &attempt.id, &task_id, Some(&child_id), &detail, owner, now);
                }
                let o_snapshot = o.clone();
                index_orchestration(&o_snapshot);
                graph::refresh_status(o);
                Ok(((), true))
            });
            if let Err(comp_error) = compensation {
                after_commit(owner, plan_id);
                return Err(OrchError::new(
                    "bind_compensation_failed",
                    format!("{message}；补偿落盘失败：{}", comp_error.message),
                ));
            }
            after_commit(owner, plan_id);
            let code = if stop_ok { "bind_persist_failed" } else { "stop_unconfirmed" };
            return Err(OrchError::new(code, if stop_ok { message } else { format!("{message}；{stop_error}") }));
        }
    };
    let bind_cancelled = _bind_cancelled;
    if bind_cancelled {
        match stop_delegated_child(&child_id, owner) {
            Ok(()) => {
                confirm_cancellation(owner, plan_id, &attempt.id, &task_id, Some(&child_id))
                    .map_err(|e| OrchError::new("cancel_persist_failed", format!("停止已确认但取消终态落盘失败：{}", e.message)))?;
                if let Ok(snap) = store::snapshot(owner, plan_id) {
                    publish_cancel_notice(owner, plan_id, &task_id, "任务在创建过程中被取消", &snap);
                }
            }
            Err(stop_error) => {
                compensate_stop_failure(owner, plan_id, &attempt.id, &task_id, Some(&child_id), &stop_error)
                    .map_err(|e| OrchError::new("stop_unconfirmed_persist_failed", format!("停止子会话失败且补偿落盘失败：{stop_error}；{}", e.message)))?;
            }
        }
    }
    let meta_stage = if bind_cancelled {
        let status_now = store::snapshot(owner, plan_id).ok()
            .and_then(|s| attempt_by_id(&s, &attempt.id).map(|a| a.status.clone()))
            .unwrap_or_default();
        if status_now == "cancelled" { "cancelled" } else { "active" }
    } else { "active" };
    let _ = ai_chat_service::update_agent_orchestration_meta(
        parent_session_id, owner, &agent_task_id, wt_base_commit,
        Some(meta_stage.into()), None,
    );
    after_commit(owner, plan_id);

    // 若子会话在状态落盘前已快速进入终态，主动补一次事件对账，避免遗漏完成。
    if !bind_cancelled {
        if let Some(meta) = ai_chat_service::metadata(&child_id, owner).ok() {
            if matches!(meta.status.as_str(), "idle" | "error" | "interrupted" | "forceStopped" | "stopped") {
                let summary = meta.messages.iter().rev().find(|m| m.role == "assistant" && !m.text.trim().is_empty()).map(|m| m.text.trim().to_string());
                on_child_session_event(ChildSessionEvent {
                    child_session_id: child_id.clone(),
                    parent_session_id: parent_session_id.to_string(),
                    owner: owner.to_string(),
                    agent_task_id: agent_task_id.clone(),
                    status: meta.status.clone(),
                    error: meta.error.clone(),
                    summary,
                    has_pending_approval: false,
                    business_question: None,
                    approval_count: 0,
                    provider: meta.provider.clone(),
                    title: meta.title.clone(),
                });
            }
        }
    }

    let orchestration = store::snapshot(owner, plan_id)?;
    let attempt_now = orchestration.attempts.iter().find(|a| a.id == attempt.id).cloned().unwrap_or(attempt);
    Ok(DispatchOutcome {
        orchestration,
        attempt: attempt_now,
        task_id,
        task_key: task_key_out,
        deduplicated: false,
    })
}

/// 构造取消回执：只有确认停止（或确实无运行中子会话）后才写入 cancelled 回执。
fn cancelled_receipt_for(
    o: &Orchestration,
    task_id: &str,
    attempt_id: Option<&str>,
    child_session_id: Option<&str>,
    reason: &str,
    owner: &str,
    client: &str,
    now: i64,
) -> InboxReceipt {
    let task_attempt = attempt_id.map(str::to_string)
        .or_else(|| task_by_id(o, task_id).and_then(|t| t.current_attempt_id.clone()));
    let child = child_session_id.map(str::to_string)
        .or_else(|| task_attempt.as_deref().and_then(|id| attempt_by_id(o, id)).and_then(|a| a.child_session_id.clone()));
    InboxReceipt {
        receipt_id: new_id("rcpt"),
        item_id: format!("task_blocked:{}:{}", task_id, task_attempt.clone().unwrap_or_default()),
        kind: "task_blocked".into(),
        orchestration_id: o.id.clone(),
        parent_session_id: Some(o.parent_session_id.clone()),
        task_id: Some(task_id.to_string()),
        attempt_id: task_attempt,
        child_session_id: child,
        gate_id: None,
        delivery_id: None,
        review_id: None,
        decision: "cancelled".into(),
        feedback: Some(reason.to_string()),
        resolved_by: owner.to_string(),
        client: client.to_string(),
        resolved_at: now,
        effect_ref: Some(format!("task:{task_id}")),
    }
}

/// 在编排锁内写入取消终态（仅应在停止已确认后调用；`finalize_attempt=false` 用于无活动尝试的直接取消）。
fn apply_cancelled_state_in(
    o: &mut Orchestration,
    task_id: &str,
    attempt_id: Option<&str>,
    child_id: Option<&str>,
    reason: &str,
    owner: &str,
    client: &str,
    now: i64,
    finalize_attempt: bool,
) {
    let resolved_attempt = attempt_id.map(str::to_string)
        .or_else(|| task_by_id(o, task_id).and_then(|t| t.current_attempt_id.clone()));
    let resolved_child = child_id.map(str::to_string)
        .or_else(|| resolved_attempt.as_deref().and_then(|id| attempt_by_id(o, id)).and_then(|a| a.child_session_id.clone()));
    if finalize_attempt {
        if let Some(aid) = attempt_id {
            if let Some(a) = attempt_by_id_mut(o, aid) {
                a.status = "cancelled".into();
                a.ended_at = Some(now);
                a.execution_outcome = Some(ExecutionOutcome { kind: "cancelled".into(), code: "user_stopped".into(), message: Some(reason.to_string()), evidence_at: now });
                a.failure = Some(TaskFailure { code: "user_stopped".into(), message: reason.to_string(), child_session_status: None, child_error: None, at: now });
                a.stop_intent = None;
                if let Some(child) = resolved_child.clone() { if a.child_session_id.is_none() { a.child_session_id = Some(child); } }
            }
        }
    }
    let title = task_by_id(o, task_id).map(|t| t.title.clone()).unwrap_or_default();
    if let Some(t) = task_by_id_mut(o, task_id) {
        t.execution_status = "cancelled".into();
        t.block_reason = Some(BlockReason { code: "cancelled".into(), message: reason.to_string() });
        t.updated_at = now;
        t.revision = t.revision.saturating_add(1);
    }
    cancel_task_gates(o, task_id, None);
    mark_dependents_blocked(o, task_id, BlockReason { code: "upstream_cancelled".into(), message: format!("上游任务「{}」已取消，后继保持锁定", title) });
    let receipt = cancelled_receipt_for(o, task_id, resolved_attempt.as_deref(), resolved_child.as_deref(), reason, owner, client, now);
    o.inbox_receipts.push(receipt);
    graph::refresh_status(o);
}

/// 停止未确认：保留停止意图与子会话关联，转待对账并禁止重派；不写 cancelled 终态。
fn apply_stop_unconfirmed_in(
    o: &mut Orchestration,
    attempt_id: &str,
    task_id: &str,
    child_id: Option<&str>,
    stop_error: &str,
    owner: &str,
    now: i64,
) {
    let client = attempt_by_id(o, attempt_id)
        .and_then(|a| a.stop_intent.as_ref())
        .and_then(|i| i.client.clone())
        .filter(|c| !c.trim().is_empty())
        .unwrap_or_else(|| "unknown".into());
    let title = task_by_id(o, task_id).map(|t| t.title.clone()).unwrap_or_default();
    if let Some(a) = attempt_by_id_mut(o, attempt_id) {
        let mut intent = a.stop_intent.clone().unwrap_or_default();
        if intent.reason.trim().is_empty() { intent.reason = "用户取消任务".into(); }
        if intent.client.is_none() { intent.client = Some(client.clone()); }
        intent.last_error = Some(truncate_chars(stop_error, 500));
        intent.last_attempt_at = Some(now);
        intent.attempts = intent.attempts.saturating_add(1);
        a.stop_intent = Some(intent);
        a.status = "needs_reconciliation".into();
        a.ended_at = None;
        a.execution_outcome = None;
        if let Some(child) = child_id { if a.child_session_id.is_none() { a.child_session_id = Some(child.to_string()); } }
        a.failure = Some(TaskFailure {
            code: "stop_unconfirmed".into(),
            message: truncate_chars(stop_error, 800),
            child_session_status: None, child_error: None, at: now,
        });
    }
    if let Some(t) = task_by_id_mut(o, task_id) {
        t.execution_status = "interrupted".into();
        t.block_reason = Some(BlockReason { code: "stop_unconfirmed".into(), message: truncate_chars(&format!("停止请求失败，子会话可能仍在运行：{stop_error}"), 400) });
        t.updated_at = now;
        t.revision = t.revision.saturating_add(1);
    }
    cancel_task_gates(o, task_id, None);
    mark_dependents_blocked(o, task_id, BlockReason { code: "upstream_cancelled".into(), message: "上游任务停止未确认，后继保持锁定".into() });
    let current_attempt = task_by_id(o, task_id).and_then(|t| t.current_attempt_id.clone()).or_else(|| Some(attempt_id.to_string()));
    let item_id = format!("task_blocked:{}:{}", task_id, current_attempt.clone().unwrap_or_default());
    let feedback = truncate_chars(&format!("停止请求失败：{stop_error}"), 400);
    let existing = o.inbox_receipts.iter_mut().rev()
        .find(|r| r.kind == "task_blocked" && r.item_id == item_id && matches!(r.decision.as_str(), "cancelled" | "stop_unconfirmed"));
    if let Some(receipt) = existing {
        receipt.decision = "stop_unconfirmed".into();
        receipt.feedback = Some(feedback);
        receipt.resolved_at = now;
    } else {
        let child = child_id.map(str::to_string)
            .or_else(|| attempt_by_id(o, attempt_id).and_then(|a| a.child_session_id.clone()));
        o.inbox_receipts.push(InboxReceipt {
            receipt_id: new_id("rcpt"),
            item_id,
            kind: "task_blocked".into(),
            orchestration_id: o.id.clone(),
            parent_session_id: Some(o.parent_session_id.clone()),
            task_id: Some(task_id.to_string()),
            attempt_id: current_attempt,
            child_session_id: child,
            gate_id: None,
            delivery_id: None,
            review_id: None,
            decision: "stop_unconfirmed".into(),
            feedback: Some(feedback),
            resolved_by: owner.to_string(),
            client,
            resolved_at: now,
            effect_ref: Some(format!("task:{task_id}")),
        });
        let _ = title;
    }
    graph::refresh_status(o);
}

/// 确认停止后写入取消终态；落盘失败时 store 回滚到持久化的停止意图（不会出现“已取消但仍在运行”）。
fn confirm_cancellation(
    owner: &str,
    plan_id: &str,
    attempt_id: &str,
    task_id: &str,
    child_id: Option<&str>,
) -> OrchResult<()> {
    let now = now_ms();
    let (_value, _cell) = store::mutate(owner, plan_id, |o| {
        let Some(attempt) = attempt_by_id(o, attempt_id).cloned() else { return Ok(((), false)); };
        let needs_finalize = attempt.stop_intent.is_some() || attempt.is_active() || attempt.status == "needs_reconciliation";
        if !needs_finalize {
            return Ok(((), false));
        }
        let intent = attempt.stop_intent.clone().unwrap_or_default();
        let reason = if intent.reason.trim().is_empty() { "用户取消任务".to_string() } else { intent.reason };
        let client = intent.client.unwrap_or_else(|| "unknown".into());
        apply_cancelled_state_in(o, task_id, Some(attempt_id), child_id, &reason, owner, &client, now, true);
        Ok(((), true))
    })?;
    Ok(())
}

/// 停止请求失败时的补偿：不得显示为已取消/已停止；保留子会话关联并转入待对账，
/// 后继保持锁定，任务状态回退为 interrupted（等待用户再次取消或对账）。落盘失败必须向上返回。
fn compensate_stop_failure(
    owner: &str,
    plan_id: &str,
    attempt_id: &str,
    task_id: &str,
    child_id: Option<&str>,
    stop_error: &str,
) -> OrchResult<()> {
    let now = now_ms();
    let (_value, _cell) = store::mutate(owner, plan_id, |o| {
        apply_stop_unconfirmed_in(o, attempt_id, task_id, child_id, stop_error, owner, now);
        Ok(((), true))
    })?;
    Ok(())
}

fn publish_cancel_notice(owner: &str, orch_id: &str, task_id: &str, reason: &str, final_snapshot: &Orchestration) {
    let final_task = task_by_id(final_snapshot, task_id);
    let final_status = final_task.map(|t| graph::task_status(final_snapshot, t)).unwrap_or("cancelled");
    let cancelled_ok = final_status == "cancelled";
    let attempt_id = final_task.and_then(|t| t.current_attempt_id.clone());
    let child_session = attempt_id.as_deref().and_then(|id| attempt_by_id(final_snapshot, id)).and_then(|a| a.child_session_id.clone());
    let receipt_id = final_snapshot.inbox_receipts.iter().rev()
        .find(|r| r.kind == "task_blocked" && r.task_id.as_deref() == Some(task_id))
        .map(|r| r.receipt_id.clone());
    wake::publish_orchestration_event(wake::OrchestrationNotice {
        owner,
        orchestration_id: orch_id,
        kind: "orchestration_receipt",
        title: if cancelled_ok { "任务已取消" } else { "停止请求未确认" },
        summary: &format!("任务 {task_id} {}：{reason}", if cancelled_ok { "已取消" } else { "停止未确认，需对账或再次停止" }),
        parent_session_id: Some(final_snapshot.parent_session_id.as_str()),
        child_session_id: child_session.as_deref(),
        task_id: Some(task_id),
        attempt_id: attempt_id.as_deref(),
        gate_id: None,
        delivery_id: None,
        receipt_id: receipt_id.as_deref(),
        focus: Some("task"),
    });
}

fn spec_client_key(dedupe_key: &Option<String>, opts: &DispatchOptions) -> Option<String> {
    dedupe_key.clone().or_else(|| opts.retry_request_id.clone())
}

fn dedupe_key_clone(key: &Option<String>) -> Option<String> {
    key.clone().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// 显式按逻辑任务重试：校验旧尝试终态、保留历史与显式选择，创建 attemptNo+1。
pub fn retry_task(owner: &str, orch_id: &str, task_id: &str, req: TaskRetryRequest) -> OrchResult<DispatchOutcome> {
    let request_id = req.request_id.trim().to_string();
    if request_id.is_empty() {
        return orch_err("invalid_argument", "requestId 不能为空");
    }
    let snapshot = ensure_reconciled(owner, orch_id)?;
    let task = task_by_id(&snapshot, task_id).cloned()
        .ok_or_else(|| OrchError::new("task_not_found", "未找到该逻辑任务"))?;
    let current = task.current_attempt_id.as_deref().and_then(|id| attempt_by_id(&snapshot, id)).cloned();
    let target_override = req.target.clone();
    let selection = match target_override.as_ref() {
        Some(sel) => {
            if task.target_explicit {
                return orch_err("target_selection_locked", "任务已绑定用户显式目标，重试不得更换引擎/供应商/模型/档位");
            }
            graph::normalize_target(sel, &snapshot.requested_targets)?
        }
        None => task.target.clone(),
    };
    if selection.agent.trim().is_empty() {
        return orch_err("target_unavailable", "任务没有可用的冻结执行目标");
    }
    let (pid, model, _) = ai_chat_service::resolve_handoff_selection(
        &selection.agent,
        selection.provider_id.as_deref().unwrap_or(""),
        selection.model.as_deref().unwrap_or(""),
        None,
    ).map_err(|e| OrchError::new("target_unavailable", e))?;
    let canonical_pid = crate::services::ai_catalog_service::selection(&selection.agent, Some(&pid), model.as_deref())
        .ok().flatten().map(|(id, _)| id).unwrap_or(pid);
    let resolved = AgentSelection {
        agent: selection.agent.clone(),
        provider_id: Some(canonical_pid),
        model: model.or_else(|| selection.model.clone()),
        reasoning_effort: selection.reasoning_effort.clone(),
    };
    let isolation = req.isolation.clone().filter(|s| !s.trim().is_empty())
        .or_else(|| current.as_ref().map(|c| c.isolation.clone()))
        .unwrap_or_else(|| "shared".into());
    if !matches!(isolation.as_str(), "shared" | "worktree") {
        return orch_err("invalid_argument", format!("isolation 只允许 shared 或 worktree：{isolation}"));
    }
    let worktree_choice = req.worktree_choice.clone().filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| if isolation == "worktree" { "new".into() } else { "shared".into() });
    let permission_mode = current.as_ref().and_then(|c| c.permission_mode.clone());
    let retry_of = req.retry_of_attempt_id.clone().filter(|s| !s.trim().is_empty())
        .or_else(|| task.current_attempt_id.clone());
    let spec = DelegatedChildCreate {
        task: task.brief.clone(),
        title: Some(task.title.clone()),
        agent: resolved.agent.clone(),
        provider_id: resolved.provider_id.clone(),
        model: resolved.model.clone(),
        reasoning_effort: resolved.reasoning_effort.clone(),
        role: task.role.clone(),
        wake_mode: "orchestrated".into(),
        permission_mode,
        use_worktree: isolation == "worktree" && !worktree_choice.starts_with("reuseAttempt:"),
        client_request_id: Some(request_id.clone()),
        max_concurrency: None,
        orchestration: None,
        raw_prompt: true,
        reuse_worktree: None,
    };
    dispatch_attempt(owner, &snapshot.parent_session_id, orch_id, &task.key, spec, DispatchOptions {
        retry_of_attempt_id: retry_of,
        retry_request_id: Some(request_id),
        isolation: Some(isolation),
        worktree_choice: Some(worktree_choice),
        target_override: None,
        client: req.client,
    })
}

struct CancelPlan {
    action: &'static str,
    attempt_id: Option<String>,
    child_id: Option<String>,
    publish: bool,
}

/// 显式取消任务：保留历史与 Worktree；先持久化停止意图，确认子会话停止后才写入 cancelled 终态。
/// 停止请求失败时回退为待对账（不显示已停止），用户可再次取消/对账确认；落盘失败向上返回。
pub fn cancel_task(owner: &str, orch_id: &str, task_id: &str, req: TaskCancelRequest) -> OrchResult<Orchestration> {
    let now = now_ms();
    let reason = req.reason.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "用户取消任务".into());
    let client = req.client.clone().unwrap_or_else(|| "unknown".into());
    ensure_reconciled(owner, orch_id)?;
    let (plan, _cell) = store::mutate(owner, orch_id, |o| {
        let task = task_by_id(o, task_id).cloned()
            .ok_or_else(|| OrchError::new("task_not_found", "未找到该逻辑任务"))?;
        let status = graph::task_status(o, &task);
        if status == "cancelled" {
            return Ok((CancelPlan { action: "noop", attempt_id: None, child_id: None, publish: false }, false));
        }
        if status == "completed" {
            return orch_err("task_not_cancellable", "任务已完成，不能取消");
        }
        let attempt_snapshot = task.current_attempt_id.as_deref().and_then(|id| attempt_by_id(o, id)).cloned();
        let needs_stop = attempt_snapshot.as_ref().is_some_and(|a|
            a.is_active() || a.status == "needs_reconciliation" || a.stop_intent.is_some());
        if needs_stop {
            let attempt = attempt_snapshot.expect("needs_stop 已检查尝试存在");
            if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                let existing = a.stop_intent.clone();
                a.stop_intent = Some(StopIntent {
                    requested_at: existing.as_ref().map(|e| e.requested_at).unwrap_or(now),
                    reason: reason.clone(),
                    client: Some(client.clone()),
                    request_id: req.request_id.clone().or_else(|| existing.as_ref().and_then(|e| e.request_id.clone())),
                    last_error: existing.as_ref().and_then(|e| e.last_error.clone()),
                    last_attempt_at: existing.as_ref().and_then(|e| e.last_attempt_at),
                    attempts: existing.as_ref().map(|e| e.attempts).unwrap_or(0),
                });
            }
            if let Some(t) = task_by_id_mut(o, task_id) {
                t.updated_at = now;
                t.revision = t.revision.saturating_add(1);
            }
            graph::refresh_status(o);
            return Ok((CancelPlan {
                action: "stop",
                attempt_id: Some(attempt.id.clone()),
                child_id: attempt.child_session_id.clone(),
                publish: true,
            }, true));
        }
        // 没有运行中的子会话：确认无可停止对象后直接写入取消终态。
        let attempt_id = attempt_snapshot.as_ref().map(|a| a.id.clone());
        let child_id = attempt_snapshot.as_ref().and_then(|a| a.child_session_id.clone());
        apply_cancelled_state_in(o, task_id, attempt_id.as_deref(), child_id.as_deref(), &reason, owner, &client, now, false);
        let publish = attempt_id.is_some();
        Ok((CancelPlan { action: "final", attempt_id, child_id, publish }, true))
    })?;
    if plan.action == "noop" {
        return store::snapshot(owner, orch_id);
    }
    if plan.action == "final" {
        after_commit(owner, orch_id);
        let final_snapshot = store::snapshot(owner, orch_id)?;
        if plan.publish {
            publish_cancel_notice(owner, orch_id, task_id, &reason, &final_snapshot);
        }
        return Ok(final_snapshot);
    }
    #[cfg(test)]
    {
        // 模拟进程在“停止意图已落盘、尚未调用 stop”窗口中断：不发送停止、不写 cancelled 终态。
        let crash = TEST_AFTER_STOP_INTENT_HOOK.with(|slot| {
            if let Some(hook) = slot.borrow_mut().take() { hook() } else { false }
        });
        if crash {
            return Err(OrchError::new("simulated_crash", "测试模拟进程在停止意图落盘后中断"));
        }
    }
    let attempt_id = plan.attempt_id.clone().unwrap_or_default();
    let mut stop_error: Option<String> = None;
    if let Some(child_id) = plan.child_id.as_deref() {
        if let Err(error) = stop_delegated_child(child_id, owner) {
            stop_error = Some(error);
        }
    }
    if let Some(error) = stop_error {
        compensate_stop_failure(owner, orch_id, &attempt_id, task_id, plan.child_id.as_deref(), &error)
            .map_err(|e| OrchError::new("stop_unconfirmed_persist_failed", format!("停止子会话失败且补偿落盘失败：{error}；{}", e.message)))?;
        after_commit(owner, orch_id);
        let final_snapshot = store::snapshot(owner, orch_id)?;
        if plan.publish {
            publish_cancel_notice(owner, orch_id, task_id, &reason, &final_snapshot);
        }
        return Ok(final_snapshot);
    }
    let mut confirmed = false;
    if plan.child_id.is_some() {
        confirm_cancellation(owner, orch_id, &attempt_id, task_id, plan.child_id.as_deref())
            .map_err(|e| OrchError::new("cancel_persist_failed", format!("停止已确认但取消终态落盘失败：{}", e.message)))?;
        confirmed = true;
    }
    after_commit(owner, orch_id);
    let final_snapshot = store::snapshot(owner, orch_id)?;
    let final_status = task_by_id(&final_snapshot, task_id)
        .map(|t| graph::task_status(&final_snapshot, t))
        .unwrap_or("running");
    if plan.publish && (confirmed || final_status == "cancelled") {
        publish_cancel_notice(owner, orch_id, task_id, &reason, &final_snapshot);
    }
    Ok(final_snapshot)
}

fn derived_failure_code(error: Option<&str>) -> &'static str {
    let Some(text) = error else { return "agent_error" };
    if ai_chat_service::is_rate_limit_error(text) {
        return "rate_limit_exhausted";
    }
    let lower = text.to_ascii_lowercase();
    for needle in ["503", "502", "504", "service unavailable", "connection refused", "connection reset", "network error", "timeout", "timed out", "断链", "不可用", "连接"] {
        if lower.contains(needle) {
            return "provider_unavailable";
        }
    }
    "agent_error"
}

fn record_late_for_attempt(o: &mut Orchestration, attempt_id: &str, child_session_id: &str, kind: &str, now: i64) {
    deliveries::record_late_event(o, attempt_id, child_session_id, kind, now);
}

/// 子会话事件钩子：尝试围栏 + 执行状态事实推进；旧/迟到/重复事件只记审计，不改状态、不解锁、不唤醒。
pub fn on_child_session_event(event: ChildSessionEvent) {
    let Some((orch_id, attempt_id)) = find_attempt_by_child_session(&event.owner, &event.child_session_id) else {
        return;
    };
    let child_id = event.child_session_id.clone();
    let mut wake_to_flush = false;
    let mut changed = false;
    let mut notice: Option<(String, String, String)> = None; // kind, title, summary
    let result = store::mutate(&event.owner, &orch_id, |o| {
        let now = now_ms();
        let Some(attempt) = attempt_by_id(o, &attempt_id).cloned() else { return Ok(((), false)) };
        let Some(task) = task_by_id(o, &attempt.task_id).cloned() else { return Ok(((), false)) };
        let status = event.status.as_str();
        let kind = match status {
            "idle" => "completed",
            "error" => "failed",
            "interrupted" => "interrupted",
            "forceStopped" | "stopped" => "force_stopped",
            "approval" => if event.business_question.is_some() { "waiting_input" } else { "waiting_approval" },
            _ => "running",
        };
        let stamp = format!(
            "{kind}|{}|{}|{}",
            event.approval_count,
            event.error.as_deref().map(|e| sha256_hex(e)[..12].to_string()).unwrap_or_default(),
            event.business_question.as_deref().map(|q| sha256_hex(q)[..12].to_string()).unwrap_or_default(),
        );
        let is_current = task.current_attempt_id.as_deref() == Some(attempt.id.as_str());
        if !is_current || attempt.superseded_by.is_some() {
            record_late_for_attempt(o, &attempt.id, &child_id, &format!("stale_{kind}"), now);
            return Ok(((), true));
        }
        // 已持久化停止意图：确认停止前的事件不得把尝试/任务推向其它终态（由停止确认或重启对账收敛）。
        if attempt.stop_intent.is_some() {
            if matches!(kind, "completed" | "failed" | "interrupted" | "force_stopped") {
                record_late_for_attempt(o, &attempt.id, &child_id, &format!("stopping_{kind}"), now);
                return Ok(((), true));
            }
            return Ok(((), false));
        }
        if attempt.last_event_stamp.as_deref() == Some(stamp.as_str()) {
            return Ok(((), false));
        }
        if attempt.is_terminal() {
            // 当前尝试已进入终态后的重复/迟到终态：只记审计，不重复唤醒。
            record_late_for_attempt(o, &attempt.id, &child_id, &format!("late_{kind}"), now);
            return Ok(((), true));
        }
        let mut wake: Option<(String, String)> = None;
        match kind {
            "running" | "waiting_approval" | "waiting_input" => {
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.status = if kind == "running" { "running".into() } else { kind.to_string() };
                    a.last_event_stamp = Some(stamp);
                }
                if kind == "running" {
                    if let Some(t) = task_by_id_mut(o, &task.id) {
                        if t.execution_status == "pending" {
                            t.execution_status = "running".into();
                        }
                    }
                }
                // 普通进度/审批等待不唤醒主控、不创建收件箱条目（审批由会话投影承载）。
            }
            "completed" => {
                let summary = event.summary.clone().unwrap_or_default();
                let valid_delivery = attempt.delivery_id.is_some() && task.latest_delivery_id == attempt.delivery_id;
                let valid_review = task.role == "review" && task.review_submitted;
                let structured_ok = valid_delivery || valid_review;
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.status = "completed".into();
                    a.ended_at = Some(now);
                    a.execution_outcome = Some(ExecutionOutcome {
                        kind: "completed".into(), code: "child_idle".into(),
                        message: if summary.is_empty() { None } else { Some(truncate_chars(&summary, 600)) },
                        evidence_at: now,
                    });
                    a.last_event_stamp = Some(stamp);
                    if !structured_ok {
                        a.failure = Some(TaskFailure { code: "delivery_missing".into(), message: "执行结束但未提交结构化交付/审阅结果".into(), child_session_status: Some(status.into()), child_error: None, at: now });
                    }
                }
                if let Some(t) = task_by_id_mut(o, &task.id) {
                    t.execution_status = "completed".into();
                    t.updated_at = now;
                    t.revision = t.revision.saturating_add(1);
                    if structured_ok {
                        t.block_reason = None;
                        if t.role == "review" {
                            t.review_status = "not_required".into();
                        } else if t.review_required {
                            if t.review_status != "approved" { t.review_status = "pending".into(); }
                        } else {
                            t.review_status = "not_required".into();
                        }
                    } else {
                        t.block_reason = Some(BlockReason { code: "delivery_missing".into(), message: "执行结束但未提交结构化交付/审阅结果；请使用 tb_task_report 提交".into() });
                        t.review_status = if t.review_required { "pending".into() } else { "not_required".into() };
                    }
                }
                let _ = graph::activate_task_gates(o, &task.id, now);
                if structured_ok {
                    let current_task = task_by_id(o, &task.id).cloned().unwrap();
                    if graph::task_status(o, &current_task) == "completed" {
                        if let Some(t) = task_by_id_mut(o, &task.id) {
                            t.accepted_delivery_id = t.latest_delivery_id.clone();
                        }
                    }
                }
                graph::activate_gates(o, now);
                graph::refresh_status(o);
                let updated = task_by_id(o, &task.id).cloned().unwrap();
                let status_now = graph::task_status(o, &updated).to_string();
                let ready_next: Vec<String> = o.tasks.iter()
                    .filter(|t| matches!(graph::task_status(o, t), "ready" | "waiting_decision"))
                    .map(|t| t.key.clone()).collect();
                let key = format!("attempt-terminal:{}", attempt.id);
                let body = if structured_ok {
                    format!("attemptNo={} executionStatus=completed taskStatus={status_now} readyOrGated={} deliveryId={}\n执行已结束。",
                        attempt.attempt_no, ready_next.join(","), updated.latest_delivery_id.clone().unwrap_or_default())
                } else {
                    format!("attemptNo={} executionStatus=completed taskStatus=blocked failure=delivery_missing\n执行结束但缺少结构化交付：请让子代理调用 tb_task_report(kind=\"delivery\") 提交，或按规则重试。", attempt.attempt_no)
                };
                let text = format_wake_event(o, "attempt_completed", &updated.key, Some(&attempt), &body);
                wake::enqueue_wake(o, &key, "attempt_completed", text, None, Some(updated.id.clone()), None);
                wake = Some((key, updated.key.clone()));
                notice = Some(("delivery_review".into(), "子任务执行结束".into(), format!("任务「{}」状态：{status_now}", updated.title)));
            }
            "failed" | "interrupted" => {
                let (failure_code, outcome_kind, next_exec) = if kind == "interrupted" {
                    let code = if event.error.as_deref().is_some_and(|e| e.contains("重启")) { "restart_interrupted" } else { "interrupted" };
                    (code.to_string(), "interrupted", "interrupted")
                } else {
                    (derived_failure_code(event.error.as_deref()).to_string(), "failed", "failed")
                };
                let message = event.error.clone().or_else(|| event.summary.clone()).unwrap_or_else(|| "执行失败".into());
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.status = if next_exec == "interrupted" { "interrupted".into() } else { "failed".into() };
                    a.ended_at = Some(now);
                    a.execution_outcome = Some(ExecutionOutcome { kind: outcome_kind.into(), code: failure_code.clone(), message: Some(truncate_chars(&message, 600)), evidence_at: now });
                    a.failure = Some(TaskFailure {
                        code: failure_code.clone(), message: truncate_chars(&message, 800),
                        child_session_status: Some(status.into()), child_error: event.error.clone().map(|e| truncate_chars(&e, 800)), at: now,
                    });
                    a.last_event_stamp = Some(stamp);
                }
                if let Some(t) = task_by_id_mut(o, &task.id) {
                    t.execution_status = next_exec.into();
                    t.block_reason = Some(BlockReason { code: failure_code.clone(), message: truncate_chars(&message, 400) });
                    t.updated_at = now;
                    t.revision = t.revision.saturating_add(1);
                }
                cancel_task_gates(o, &task.id, None);
                graph::refresh_status(o);
                let updated = task_by_id(o, &task.id).cloned().unwrap();
                let key = format!("attempt-terminal:{}", attempt.id);
                let body = format!("attemptNo={} executionStatus={next_exec} taskStatus={} failureCode={failure_code}\n{message}\n服务端不自动重试；任务后继保持锁定，需主控/用户显式重试或处理。", attempt.attempt_no, graph::task_status(o, &updated));
                let text = format_wake_event(o, "attempt_failed", &updated.key, Some(&attempt), &body);
                wake::enqueue_wake(o, &key, "attempt_failed", text, None, Some(updated.id.clone()), None);
                wake = Some((key, updated.key.clone()));
                notice = Some(("task_blocked".into(), if next_exec == "interrupted" { "任务已中断".into() } else { "任务失败".into() }, format!("任务「{}」{}：{failure_code}", updated.title, next_exec)));
            }
            "force_stopped" => {
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.status = "cancelled".into();
                    a.ended_at = Some(now);
                    a.execution_outcome = Some(ExecutionOutcome { kind: "cancelled".into(), code: "user_stopped".into(), message: Some("子会话被停止".into()), evidence_at: now });
                    a.failure = Some(TaskFailure { code: "user_stopped".into(), message: "子会话被停止".into(), child_session_status: Some(status.into()), child_error: None, at: now });
                    a.last_event_stamp = Some(stamp);
                }
                if let Some(t) = task_by_id_mut(o, &task.id) {
                    t.execution_status = "cancelled".into();
                    t.block_reason = Some(BlockReason { code: "user_stopped".into(), message: "子会话被停止".into() });
                    t.updated_at = now;
                    t.revision = t.revision.saturating_add(1);
                }
                cancel_task_gates(o, &task.id, None);
                mark_dependents_blocked(o, &task.id, BlockReason { code: "upstream_cancelled".into(), message: "上游任务已停止".into() });
                graph::refresh_status(o);
                let updated = task_by_id(o, &task.id).cloned().unwrap();
                let key = format!("attempt-terminal:{}", attempt.id);
                let text = format_wake_event(o, "attempt_stopped", &updated.key, Some(&attempt), &format!("attemptNo={} executionStatus=cancelled taskStatus={}\n子会话被停止；后继保持锁定。", attempt.attempt_no, graph::task_status(o, &updated)));
                wake::enqueue_wake(o, &key, "attempt_stopped", text, None, Some(updated.id.clone()), None);
                wake = Some((key, updated.key.clone()));
                notice = Some(("task_blocked".into(), "任务已停止".into(), format!("任务「{}」子会话被停止", updated.title)));
            }
            _ => {
                return Ok(((), false));
            }
        }
        changed = true;
        if let Some((_, _)) = wake.as_ref() {
            wake_to_flush = true;
        }
        Ok(((), true))
    });
    if result.is_err() {
        return;
    }
    let _ = changed;
    after_commit(&event.owner, &orch_id);
    if wake_to_flush {
        let _ = store::snapshot(&event.owner, &orch_id);
    }
    if let Some((kind, title, summary)) = notice {
        let snap = store::snapshot(&event.owner, &orch_id).ok();
        let task_id = snap.as_ref().and_then(|o| attempt_by_id(o, &attempt_id)).map(|a| a.task_id.clone());
        let delivery_id = snap.as_ref().and_then(|o| attempt_by_id(o, &attempt_id)).and_then(|a| a.delivery_id.clone());
        let focus = if kind == "delivery_review" { "delivery" } else { "attempt" };
        wake::publish_orchestration_event(wake::OrchestrationNotice {
            owner: &event.owner,
            orchestration_id: &orch_id,
            kind: "orchestration_inbox",
            title: &title,
            summary: &summary,
            parent_session_id: Some(event.parent_session_id.as_str()),
            child_session_id: Some(child_id.as_str()),
            task_id: task_id.as_deref(),
            attempt_id: Some(attempt_id.as_str()),
            gate_id: None,
            delivery_id: delivery_id.as_deref(),
            receipt_id: None,
            focus: Some(focus),
        });
    }
}

/// 对账（重启/冷加载/程序化恢复触发）：活动尝试若对应子会话已终态或不存在则收敛；
/// 无法读取子会话标记 needs_reconciliation（不等于已停止）；不自动重试、不自动清理 Worktree。
pub fn reconcile_orchestration(owner: &str, orch_id: &str) -> OrchResult<Orchestration> {
    if let Ok(mut set) = reconciled_run().lock() {
        set.insert(orch_id.to_string());
    }
    reconcile_guarded(owner, orch_id)
}

/// 本次服务运行首次访问编排时执行一次对账（按运行代次而非持久时间戳；收件箱预加载也走这里）。
pub(crate) fn ensure_reconciled(owner: &str, orch_id: &str) -> OrchResult<Orchestration> {
    let first = reconciled_run().lock().map(|mut set| set.insert(orch_id.to_string())).unwrap_or(false);
    if first {
        if let Err(error) = reconcile_guarded(owner, orch_id) {
            if let Ok(mut set) = reconciled_run().lock() {
                set.remove(orch_id);
            }
            return Err(error);
        }
    }
    store::snapshot(owner, orch_id)
}

/// 防止对账过程中（after_commit→get_orchestration）同线程重入造成递归。
fn reconcile_guarded(owner: &str, orch_id: &str) -> OrchResult<Orchestration> {
    let reentrant = RECONCILING.with(|stack| stack.borrow().contains(orch_id));
    if reentrant {
        return store::snapshot(owner, orch_id);
    }
    RECONCILING.with(|stack| { stack.borrow_mut().insert(orch_id.to_string()); });
    let result = reconcile_body(owner, orch_id);
    RECONCILING.with(|stack| { stack.borrow_mut().remove(orch_id); });
    result
}

fn is_terminal_child_status(status: &str) -> bool {
    matches!(status, "idle" | "error" | "interrupted" | "forceStopped" | "stopped")
}

/// 子会话持久化的编排来源是否精确匹配该编排/父子/逻辑任务/尝试（用于重启找回未绑定关联）。
fn session_matches_attempt_origin(session: &AiSession, snapshot: &Orchestration, attempt: &TaskAttempt) -> bool {
    if session.owner != snapshot.owner { return false; }
    session.delegated_from.as_ref().is_some_and(|origin| {
        origin.parent_session_id == snapshot.parent_session_id
            && origin.orchestration_id.as_deref() == Some(snapshot.id.as_str())
            && origin.logical_task_id.as_deref() == Some(attempt.task_id.as_str())
            && origin.attempt_id.as_deref() == Some(attempt.id.as_str())
    })
}

/// 重启后按子会话中保存的持久元数据找回尚未绑定的 child_session_id / agent_task_id / 工作区与 Worktree 关联。
fn recover_child_binding(owner: &str, orch_id: &str, attempt_id: &str, child: &AiSession) -> OrchResult<()> {
    let child_id = child.id.clone();
    let origin_task = child.delegated_from.as_ref().map(|o| o.task_id.clone());
    let workspace = child.worktree.as_ref().map(|w| w.path.clone()).unwrap_or_else(|| child.project_path.clone());
    let wt = child.worktree.clone();
    let now = now_ms();
    let (_value, _cell) = store::mutate(owner, orch_id, |o| {
        let Some(a) = attempt_by_id_mut(o, attempt_id) else { return Ok(((), false)); };
        let mut changed = false;
        if a.child_session_id.is_none() { a.child_session_id = Some(child_id.clone()); changed = true; }
        if a.agent_task_id.is_none() {
            if let Some(task) = origin_task.clone() { a.agent_task_id = Some(task); changed = true; }
        }
        if a.workspace_path.is_none() { a.workspace_path = Some(workspace.clone()); changed = true; }
        if let Some(wt) = wt.as_ref() {
            if a.baseline_commit.as_deref().map_or(true, |s| s.trim().is_empty()) {
                if let Some(base) = wt.base_commit.clone() { a.baseline_commit = Some(base); changed = true; }
            }
            if a.baseline_branch.is_none() {
                if let Some(branch) = wt.base_branch.clone() { a.baseline_branch = Some(branch); changed = true; }
            }
        }
        if let Some(wid) = a.worktree_id.clone() {
            if let Some(rec) = o.worktrees.iter_mut().find(|w| w.id == wid) {
                if rec.session_id.is_none() { rec.session_id = Some(child_id.clone()); changed = true; }
                if let Some(wt) = wt.as_ref() {
                    if rec.branch.is_empty() { rec.branch = wt.branch.clone(); changed = true; }
                    if rec.path.is_empty() { rec.path = wt.path.clone(); changed = true; }
                    if rec.origin_repo.is_empty() { rec.origin_repo = wt.origin_repo.clone(); changed = true; }
                    if rec.base_commit.trim().is_empty() {
                        if let Some(base) = wt.base_commit.clone() { rec.base_commit = base; changed = true; }
                    }
                    if rec.base_branch.is_none() { rec.base_branch = wt.base_branch.clone(); changed = true; }
                }
                if matches!(rec.stage.as_str(), "planned" | "creating" | "created" | "agent_starting") {
                    rec.stage = "active".into();
                    rec.updated_at = now;
                    rec.initialized_at.get_or_insert(now);
                    rec.agent_started_at.get_or_insert(now);
                    changed = true;
                }
            }
        }
        if changed {
            let snap = o.clone();
            index_orchestration(&snap);
            graph::refresh_status(o);
        }
        Ok(((), changed))
    })?;
    Ok(())
}

/// 无法确认关联/状态：保留待对账（不写终态），后继锁定且禁止重派。
fn mark_attempt_needs_reconciliation(
    owner: &str,
    orch_id: &str,
    attempt_id: &str,
    task_id: &str,
    code: &str,
    message: &str,
) -> OrchResult<()> {
    let now = now_ms();
    let (_value, _cell) = store::mutate(owner, orch_id, |o| {
        if let Some(a) = attempt_by_id_mut(o, attempt_id) {
            a.status = "needs_reconciliation".into();
            a.failure = Some(TaskFailure {
                code: code.to_string(),
                message: truncate_chars(message, 800),
                child_session_status: a.failure.as_ref().and_then(|f| f.child_session_status.clone()),
                child_error: None,
                at: now,
            });
        }
        if let Some(t) = task_by_id_mut(o, task_id) {
            if t.current_attempt_id.as_deref() == Some(attempt_id) {
                t.block_reason = Some(BlockReason { code: "needs_reconciliation".into(), message: truncate_chars(message, 400) });
                t.updated_at = now;
                t.revision = t.revision.saturating_add(1);
            }
        }
        graph::refresh_status(o);
        Ok(((), true))
    })?;
    Ok(())
}

/// 确认没有子会话 / 子会话从未开始执行：转 failed(restart_interrupted)，保留历史并允许显式重试。
fn mark_restart_interrupted(
    owner: &str,
    orch_id: &str,
    attempt_id: &str,
    task_id: &str,
    message: &str,
) -> OrchResult<()> {
    let now = now_ms();
    let (_value, _cell) = store::mutate(owner, orch_id, |o| {
        let Some(task_id) = task_by_id(o, task_id).map(|t| t.id.clone()) else { return Ok(((), false)); };
        if let Some(a) = attempt_by_id_mut(o, attempt_id) {
            a.status = "failed".into();
            a.ended_at = Some(now);
            a.stop_intent = None;
            a.failure = Some(TaskFailure { code: "restart_interrupted".into(), message: message.to_string(), child_session_status: None, child_error: None, at: now });
            a.execution_outcome = Some(ExecutionOutcome { kind: "failed".into(), code: "restart_interrupted".into(), message: Some(message.to_string()), evidence_at: now });
        }
        if let Some(t) = task_by_id_mut(o, &task_id) {
            if t.current_attempt_id.as_deref() == Some(attempt_id) {
                t.execution_status = "failed".into();
                t.block_reason = Some(BlockReason { code: "restart_interrupted".into(), message: message.to_string() });
                t.updated_at = now;
                t.revision = t.revision.saturating_add(1);
            }
        }
        graph::refresh_status(o);
        Ok(((), true))
    })?;
    Ok(())
}

fn reconcile_body(owner: &str, orch_id: &str) -> OrchResult<Orchestration> {
    // 对账期间延后 outbox 投递，结束后统一尝试一次，避免同一恢复流程重复投递。
    let _defer_flush = wake::FlushDeferGuard::new();
    let snapshot = store::snapshot(owner, orch_id)?;
    // 严格扫描：任一子会话文件不可读/不可解析或目录枚举失败都视为不完整，不能据此确认“不存在匹配子会话”。
    let sessions_list = ai_chat_service::list_for_reconciliation(owner);
    // 对账范围：活动 / 待对账尝试、持久化停止意图，以及旧快照中已写 cancelled 但未确认停止的记录。
    let candidates: Vec<TaskAttempt> = snapshot.attempts.iter().filter(|a| {
        a.is_active() || a.status == "needs_reconciliation" || a.stop_intent.is_some() || a.status == "cancelled"
    }).cloned().collect();
    for attempt in candidates {
        let task_id = attempt.task_id.clone();
        let stop_pending = attempt.stop_intent.is_some();
        let legacy_cancelled = attempt.status == "cancelled" && !stop_pending;
        let resolved_child: AiSession;
        if let Some(child_id) = attempt.child_session_id.clone() {
            match ai_chat_service::metadata(&child_id, owner) {
                Ok(meta) => resolved_child = meta,
                Err(error) => {
                    // 无法读取子会话：不能确认停止/终态，保留待对账并禁止重派。
                    let detail = format!("无法读取子会话，无法确认状态：{error}");
                    if stop_pending || legacy_cancelled {
                        compensate_stop_failure(owner, orch_id, &attempt.id, &task_id, Some(&child_id), &detail)?;
                    } else {
                        mark_attempt_needs_reconciliation(owner, orch_id, &attempt.id, &task_id, "needs_reconciliation", &detail)?;
                    }
                    continue;
                }
            }
        } else {
            // 尚未绑定 child_session_id：按子会话中保存的编排/任务/尝试标识 + owner + 父子关系找回关联。
            let sessions = match &sessions_list {
                Ok(list) => list,
                Err(error) => {
                    let detail = format!("无法完整枚举/读取子会话找回关联：{error}");
                    if stop_pending || legacy_cancelled {
                        compensate_stop_failure(owner, orch_id, &attempt.id, &task_id, None, &detail)?;
                    } else {
                        mark_attempt_needs_reconciliation(owner, orch_id, &attempt.id, &task_id, "needs_reconciliation", &detail)?;
                    }
                    continue;
                }
            };
            let matches: Vec<&AiSession> = sessions.iter().filter(|s| session_matches_attempt_origin(s, &snapshot, &attempt)).collect();
            if matches.len() > 1 {
                let ids = matches.iter().map(|s| s.id.clone()).collect::<Vec<_>>().join(",");
                let detail = format!("发现多个匹配同一编排尝试的子会话（{ids}），无法确认关联；保留待对账并禁止重派");
                if stop_pending {
                    let now = now_ms();
                    let (_value, _cell) = store::mutate(owner, orch_id, |o| {
                        if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                            let mut intent = a.stop_intent.clone().unwrap_or_default();
                            intent.last_error = Some(truncate_chars(&detail, 500));
                            intent.last_attempt_at = Some(now);
                            intent.attempts = intent.attempts.saturating_add(1);
                            a.stop_intent = Some(intent);
                            a.status = "needs_reconciliation".into();
                            a.failure = Some(TaskFailure { code: "reconciliation_ambiguous".into(), message: truncate_chars(&detail, 800), child_session_status: None, child_error: None, at: now });
                        }
                        if let Some(t) = task_by_id_mut(o, &task_id) {
                            if t.current_attempt_id.as_deref() == Some(attempt.id.as_str()) {
                                t.execution_status = "interrupted".into();
                                t.block_reason = Some(BlockReason { code: "needs_reconciliation".into(), message: truncate_chars(&detail, 400) });
                                t.updated_at = now;
                                t.revision = t.revision.saturating_add(1);
                            }
                        }
                        graph::refresh_status(o);
                        Ok(((), true))
                    })?;
                } else {
                    mark_attempt_needs_reconciliation(owner, orch_id, &attempt.id, &task_id, "reconciliation_ambiguous", &detail)?;
                }
                continue;
            }
            if matches.len() == 1 {
                let child = matches[0].clone();
                // 先持久化找回的关联，再读取最新状态收敛；绝不重复创建或派发。
                recover_child_binding(owner, orch_id, &attempt.id, &child)?;
                match ai_chat_service::metadata(&child.id, owner) {
                    Ok(meta) => resolved_child = meta,
                    Err(error) => {
                        let detail = format!("已找回子会话关联但无法读取状态确认：{error}");
                        if stop_pending || legacy_cancelled {
                            compensate_stop_failure(owner, orch_id, &attempt.id, &task_id, Some(&child.id), &detail)?;
                        } else {
                            mark_attempt_needs_reconciliation(owner, orch_id, &attempt.id, &task_id, "needs_reconciliation", &detail)?;
                        }
                        continue;
                    }
                }
            } else {
                // 确认账号下没有任何匹配子会话：停止意图直接确认取消；活动尝试标记 restart_interrupted 供显式重试。
                if stop_pending {
                    confirm_cancellation(owner, orch_id, &attempt.id, &task_id, None)?;
                } else if !legacy_cancelled {
                    mark_restart_interrupted(owner, orch_id, &attempt.id, &task_id, "服务重启前尚未完成子会话创建")?;
                }
                continue;
            }
        }
        let child_id = resolved_child.id.clone();
        if stop_pending || legacy_cancelled {
            // 已持久化停止意图（或旧快照已写 cancelled）：子会话仍活动时必须确认停止后才写/保持取消终态。
            if is_terminal_child_status(&resolved_child.status) {
                if stop_pending {
                    confirm_cancellation(owner, orch_id, &attempt.id, &task_id, Some(&child_id))?;
                }
            } else {
                match stop_delegated_child(&child_id, owner) {
                    Ok(()) => {
                        if stop_pending {
                            confirm_cancellation(owner, orch_id, &attempt.id, &task_id, Some(&child_id))?;
                        }
                    }
                    Err(stop_error) => {
                        compensate_stop_failure(owner, orch_id, &attempt.id, &task_id, Some(&child_id), &stop_error)?;
                    }
                }
            }
            continue;
        }
        if is_terminal_child_status(&resolved_child.status) {
            // 子会话已创建但首条消息从未送达（idle 且无消息）：确认停止后判 restart_interrupted，允许显式重试。
            if resolved_child.status == "idle" && ai_chat_service::has_messages(&child_id, owner).ok() == Some(false) {
                match stop_delegated_child(&child_id, owner) {
                    Ok(()) => mark_restart_interrupted(owner, orch_id, &attempt.id, &task_id, "服务重启前子会话尚未开始执行")?,
                    Err(stop_error) => {
                        let detail = format!("空子会话停止未确认：{stop_error}");
                        let now = now_ms();
                        let (_value, _cell) = store::mutate(owner, orch_id, |o| {
                            if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                                a.stop_intent = Some(StopIntent {
                                    requested_at: now,
                                    reason: "重启对账清理未启动子会话".into(),
                                    client: Some("system".into()),
                                    request_id: None,
                                    last_error: Some(truncate_chars(&detail, 500)),
                                    last_attempt_at: Some(now),
                                    attempts: 1,
                                });
                                a.status = "needs_reconciliation".into();
                                a.failure = Some(TaskFailure { code: "stop_unconfirmed".into(), message: truncate_chars(&detail, 800), child_session_status: Some(resolved_child.status.clone()), child_error: None, at: now });
                            }
                            if let Some(t) = task_by_id_mut(o, &task_id) {
                                if t.current_attempt_id.as_deref() == Some(attempt.id.as_str()) {
                                    t.execution_status = "interrupted".into();
                                    t.block_reason = Some(BlockReason { code: "stop_unconfirmed".into(), message: truncate_chars(&detail, 400) });
                                    t.updated_at = now;
                                    t.revision = t.revision.saturating_add(1);
                                }
                            }
                            graph::refresh_status(o);
                            Ok(((), true))
                        })?;
                    }
                }
                continue;
            }
            let summary = resolved_child.messages.iter().rev().find(|m| m.role == "assistant" && !m.text.trim().is_empty()).map(|m| m.text.trim().to_string());
            on_child_session_event(ChildSessionEvent {
                child_session_id: child_id.clone(),
                parent_session_id: snapshot.parent_session_id.clone(),
                owner: owner.to_string(),
                agent_task_id: resolved_child.delegated_from.as_ref().map(|o| o.task_id.clone()).or(attempt.agent_task_id.clone()).unwrap_or_default(),
                status: resolved_child.status.clone(),
                error: resolved_child.error.clone(),
                summary,
                has_pending_approval: false,
                business_question: None,
                approval_count: 0,
                provider: resolved_child.provider.clone(),
                title: resolved_child.title.clone(),
            });
        } else if attempt.status == "needs_reconciliation" {
            // 无停止意图的待对账尝试，子会话实际仍在活动：恢复活动语义并解除对账阻塞。
            let mapped = match resolved_child.status.as_str() {
                "approval" => "waiting_approval",
                _ => "running",
            };
            let now = now_ms();
            let (_value, _cell) = store::mutate(owner, orch_id, |o| {
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.status = mapped.into();
                    a.failure = None;
                }
                if let Some(t) = task_by_id_mut(o, &task_id) {
                    if t.current_attempt_id.as_deref() == Some(attempt.id.as_str()) {
                        t.execution_status = "running".into();
                        if t.block_reason.as_ref().is_some_and(|b| b.code == "needs_reconciliation") {
                            t.block_reason = None;
                        }
                        t.updated_at = now;
                        t.revision = t.revision.saturating_add(1);
                    }
                }
                graph::refresh_status(o);
                Ok(((), true))
            })?;
        }
    }
    let now = now_ms();
    let _ = store::mutate(owner, orch_id, |o| {
        if o.reconciled_at.is_some() {
            return Ok(((), false));
        }
        o.reconciled_at = Some(now);
        Ok(((), true))
    });
    let latest = store::snapshot(owner, orch_id)?;
    sync_parent_projection(owner, &latest);
    // 独立恢复触发：此前投递失败/退避中的 outbox 立即尝试一次（每项至多一次，失败继续退避）。
    wake::flush_outbox(owner, orch_id, true);
    store::snapshot(owner, orch_id)
}

/// 有界、幂等的到期 outbox 恢复入口：仅投递已到期项（每项每次至多一次），依赖父会话 send 的 requestId 幂等
/// 保证并发/确认丢失后不重复通知；不触发对账、自动重派或轮询，供收件箱读取等非计划读取路径复用。
pub(crate) fn recover_due_outbox(owner: &str, orch_id: &str) {
    if wake::flush_deferred() { return; }
    let Ok(snapshot) = store::snapshot(owner, orch_id) else { return; };
    if wake::has_due_outbox(&snapshot, now_ms()) {
        wake::flush_outbox(owner, orch_id, false);
    }
}

/// 读取编排快照；每次服务运行首次读取（含收件箱预加载）会执行一次对账，随后按退避恢复 outbox。
pub fn get_orchestration(owner: &str, id: &str) -> OrchResult<Orchestration> {
    let snapshot = ensure_reconciled(owner, id)?;
    if !wake::flush_deferred() && wake::has_due_outbox(&snapshot, now_ms()) {
        wake::flush_outbox(owner, id, false);
        return store::snapshot(owner, id);
    }
    Ok(snapshot)
}
