use super::*;
use std::collections::{HashMap, HashSet};

pub(crate) const ROLES: [&str; 6] = ["implementation", "research", "review", "design", "test", "general"];

/// 逻辑任务派生状态：执行状态、审核状态与等待中的决策门/阻断原因统一投影，不单独落盘。
pub(crate) fn task_status(o: &Orchestration, task: &LogicalTask) -> &'static str {
    match task.execution_status.as_str() {
        "cancelled" => return "cancelled",
        "failed" => return "failed",
        "interrupted" => return "interrupted",
        _ => {}
    }
    if task.block_reason.is_some() {
        return "blocked";
    }
    if task.execution_status == "running" {
        return "running";
    }
    if task.execution_status == "completed" {
        if task.review_status == "changes_requested" {
            return "changes_requested";
        }
        if has_gate_status(o, task, "before_accept", &["open"]) {
            return "waiting_decision";
        }
        if task.review_required && task.review_status != "approved" {
            return "awaiting_review";
        }
        return "completed";
    }
    // execution_status == pending
    if has_gate_status(o, task, "before_start", &["open"]) {
        return "waiting_decision";
    }
    if all_deps_satisfied(o, task) {
        return "ready";
    }
    "pending"
}

pub(crate) fn has_gate_status(o: &Orchestration, task: &LogicalTask, phase: &str, statuses: &[&str]) -> bool {
    task.gates.iter().any(|binding| {
        binding.phase == phase
            && o.gates.iter().any(|g| g.id == binding.gate_id && statuses.contains(&g.status.as_str()))
    })
}

/// 依赖是否满足：普通任务要求依赖任务 `completed`；
/// 审阅角色任务依赖目标任务的交付物：目标执行完成且已提交有效交付即可就绪（即使等待审阅）。
pub(crate) fn dependency_satisfied(o: &Orchestration, dependent: &LogicalTask, dep_id: &str) -> bool {
    let Some(dep) = task_by_id(o, dep_id) else { return false };
    if dependent.role == "review" && dep.execution_status == "completed" && dep.block_reason.is_none() && dep.latest_delivery_id.is_some() {
        return true;
    }
    task_status(o, dep) == "completed"
}

pub(crate) fn all_deps_satisfied(o: &Orchestration, task: &LogicalTask) -> bool {
    task.depends_on.iter().all(|dep| dependency_satisfied(o, task, dep))
}

/// 激活满足条件的决策门：`before_start` 在依赖就绪时打开；`before_accept` 在执行完成且审阅通过后打开。
pub(crate) fn activate_gates(o: &mut Orchestration, now: i64) -> bool {
    let mut changed = false;
    let task_ids: Vec<String> = o.tasks.iter().map(|t| t.id.clone()).collect();
    for task_id in task_ids {
        if activate_task_gates(o, &task_id, now) {
            changed = true;
        }
    }
    changed
}

pub(crate) fn activate_task_gates(o: &mut Orchestration, task_id: &str, now: i64) -> bool {
    let Some(task) = task_by_id(o, task_id).cloned() else { return false };
    let deps_ok = all_deps_satisfied(o, &task);
    let mut changed = false;
    if task.execution_status == "pending" && task.block_reason.is_none() && deps_ok {
        changed |= open_phase_gates(o, &task, "before_start", now);
    }
    if task.execution_status == "completed" && task.block_reason.is_none() && task.latest_delivery_id.is_some() {
        let review_ok = !task.review_required || task.review_status == "approved";
        if review_ok {
            changed |= open_phase_gates(o, &task, "before_accept", now);
        }
    }
    changed
}

fn open_phase_gates(o: &mut Orchestration, task: &LogicalTask, phase: &str, now: i64) -> bool {
    let mut changed = false;
    let input_refs = phase_input_refs(o, task);
    for binding in task.gates.iter().filter(|b| b.phase == phase) {
        if let Some(gate) = o.gates.iter_mut().find(|g| g.id == binding.gate_id) {
            if gate.status == "pending" {
                gate.status = "open".into();
                gate.opened_at = Some(now);
                gate.input_refs = input_refs.clone();
                gate.revision = gate.revision.saturating_add(1);
                changed = true;
            }
        }
    }
    changed
}

fn phase_input_refs(o: &Orchestration, task: &LogicalTask) -> Vec<String> {
    let mut refs = Vec::new();
    if let Some(attempt_id) = task.current_attempt_id.as_deref() {
        refs.push(format!("attempt:{attempt_id}"));
    }
    if let Some(delivery_id) = task.latest_delivery_id.as_deref() {
        if let Some(delivery) = o.deliveries.iter().find(|d| d.id == delivery_id) {
            refs.push(format!("delivery:{}", delivery.id));
            refs.push(format!("digest:{}", delivery.change_digest));
        }
    }
    for dep in &task.depends_on {
        if let Some(dep_task) = task_by_id(o, dep) {
            if let Some(delivery_id) = dep_task.latest_delivery_id.as_deref() {
                refs.push(format!("dep:{}:delivery:{}", dep_task.key, delivery_id));
            }
        }
    }
    refs
}

pub(crate) fn refresh_status(o: &mut Orchestration) -> bool {
    if o.tasks.is_empty() {
        return false;
    }
    let statuses: Vec<&'static str> = o.tasks.iter().map(|t| task_status(o, t)).collect();
    let all = |set: &[&str]| statuses.iter().all(|s| set.contains(s));
    let any = |set: &[&str]| statuses.iter().any(|s| set.contains(s));
    let next = if all(&["completed"]) {
        "completed"
    } else if all(&["cancelled"]) || (any(&["cancelled"]) && !any(&["running", "ready", "pending", "waiting_decision", "awaiting_review"])) {
        "cancelled"
    } else if any(&["waiting_decision"]) {
        "waiting_human"
    } else if any(&["failed", "blocked", "interrupted", "changes_requested"]) {
        "blocked"
    } else {
        "active"
    };
    if o.status != next {
        o.status = next.into();
        true
    } else {
        false
    }
}

fn validate_graph_inputs(tasks: &[PlanTaskInput]) -> OrchResult<Vec<String>> {
    if tasks.is_empty() {
        return orch_err("invalid_plan", "tasks 不能为空");
    }
    let mut keys = Vec::new();
    let mut seen = HashSet::new();
    for task in tasks {
        let key = task.key.trim().to_string();
        if key.is_empty() {
            return orch_err("invalid_plan", "任务 key 不能为空");
        }
        if !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') || key.len() > 64 {
            return orch_err("invalid_plan", format!("任务 key 仅允许字母数字与 -_：{key}"));
        }
        if !seen.insert(key.clone()) {
            return orch_err("duplicate_task_key", format!("任务 key 重复：{key}"));
        }
        if task.brief.trim().is_empty() {
            return orch_err("invalid_plan", format!("任务 {key} 的 brief 不能为空"));
        }
        let role = task.role.as_deref().unwrap_or("general");
        if !ROLES.contains(&role) {
            return orch_err("invalid_plan", format!("任务 {key} 的角色无效：{role}"));
        }
        for gate in &task.gates {
            if !matches!(gate.phase.as_str(), "before_start" | "before_accept") {
                return orch_err("invalid_plan", format!("任务 {key} 的决策门阶段无效：{}", gate.phase));
            }
            if let Some(kind) = gate.kind.as_deref() {
                if !matches!(kind, "plan_approval" | "review_approval" | "custom") {
                    return orch_err("invalid_plan", format!("任务 {key} 的决策门类型无效：{kind}"));
                }
            }
        }
        keys.push(key);
    }
    let known: HashSet<&str> = keys.iter().map(String::as_str).collect();
    // 依赖存在性、自依赖与环检测（三色 DFS）。
    let mut edges: HashMap<&str, Vec<&str>> = HashMap::new();
    for task in tasks {
        let key = task.key.trim();
        let mut deps = Vec::new();
        for dep in &task.depends_on {
            let dep = dep.trim();
            if dep.is_empty() {
                continue;
            }
            if dep == key {
                return orch_err("dependency_cycle", format!("任务 {key} 不能依赖自身"));
            }
            if !known.contains(dep) {
                return orch_err("unknown_dependency", format!("任务 {key} 依赖了未知任务：{dep}"));
            }
            if !deps.contains(&dep) {
                deps.push(dep);
            }
        }
        edges.insert(key, deps);
    }
    fn visit<'a>(node: &'a str, edges: &HashMap<&'a str, Vec<&'a str>>, state: &mut HashMap<&'a str, u8>) -> bool {
        match state.get(node).copied().unwrap_or(0) {
            1 => return false,
            2 => return true,
            _ => {}
        }
        state.insert(node, 1);
        if let Some(next) = edges.get(node) {
            for dep in next {
                if !visit(dep, edges, state) {
                    return false;
                }
            }
        }
        state.insert(node, 2);
        true
    }
    let mut state = HashMap::new();
    for key in &keys {
        if !visit(key, &edges, &mut state) {
            return orch_err("dependency_cycle", "任务依赖图存在循环依赖");
        }
    }
    Ok(keys)
}

fn default_gate_kind(phase: &str) -> &'static str {
    if phase == "before_accept" { "review_approval" } else { "plan_approval" }
}

pub(crate) fn normalize_target(selection: &AgentSelection, requested: &[AgentSelection]) -> OrchResult<AgentSelection> {
    let agent = selection.agent.trim().to_ascii_lowercase();
    if !matches!(agent.as_str(), "claude" | "codex" | "antigravity") {
        return orch_err("invalid_plan", format!("任务目标引擎无效：{}", selection.agent));
    }
    let provider_id = selection.provider_id.as_deref().unwrap_or("").trim();
    let model = selection.model.as_deref().unwrap_or("").trim();
    let effort = selection.reasoning_effort.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if !requested.is_empty() {
        let (pid, resolved_model, resolved_effort) =
            ai_chat_service::enforce_agent_selection(requested, &agent, provider_id, model, effort)
                .map_err(|e| OrchError::new("target_selection_mismatch", e))?;
        return Ok(AgentSelection {
            agent,
            provider_id: if pid.trim().is_empty() { selection.provider_id.clone() } else { Some(pid) },
            model: if resolved_model.trim().is_empty() { selection.model.clone() } else { Some(resolved_model) },
            reasoning_effort: resolved_effort.or_else(|| selection.reasoning_effort.clone()),
        });
    }
    Ok(AgentSelection {
        agent,
        provider_id: selection.provider_id.clone().filter(|s| !s.trim().is_empty()),
        model: selection.model.clone().filter(|s| !s.trim().is_empty()),
        reasoning_effort: effort.map(str::to_string),
    })
}

/// 计划声明/修订串行锁：保证“首次建图幂等查找 + 落盘”与并发修订校验原子化（修订本身仍在持久化锁内重检）。
fn plan_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 声明或修订任务依赖图。校验失败整次请求不落盘；同 `planId + clientRequestId` 幂等，
/// 首次建图未带 planId 时按 `(parentSessionId, clientRequestId)` 重放返回同一份计划。
pub fn plan_tasks(owner: &str, parent_session_id: &str, req: PlanTasksRequest) -> OrchResult<Orchestration> {
    let _plan_guard = plan_lock().lock().map_err(|_| OrchError::new("orchestration_busy", "编排计划锁不可用"))?;
    let crid_trim = req.client_request_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let explicit_plan_id = req.plan_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    // 读取父会话冻结上下文（锁外调用会话服务）。
    let existing = match explicit_plan_id.as_deref() {
        Some(plan_id) => Some(store::snapshot(owner, plan_id).map_err(|e| {
            if e.code == "orchestration_unavailable" { OrchError::new("orchestration_not_found", "未找到该编排计划") } else { e }
        })?),
        None => {
            let mut found = None;
            if let Some(crid) = crid_trim.as_deref() {
                // 首次建图响应丢失后客户端会以相同 clientRequestId、不带 planId 重发：只命中同一父会话的既有计划。
                let listed = store::list_owner_orchestrations(owner)
                    .map_err(|e| OrchError::new("orchestration_unavailable", e))?;
                found = listed.into_iter().find(|o| {
                    o.parent_session_id == parent_session_id && o.plan_client_request_id.as_deref() == Some(crid)
                });
            }
            found
        }
    };
    if let Some(o) = existing.as_ref() {
        if o.parent_session_id != parent_session_id {
            return orch_err("orchestration_forbidden", "编排不属于当前父会话");
        }
        if let Some(crid) = crid_trim.as_deref() {
            if o.plan_client_request_id.as_deref() == Some(crid) {
                return Ok(o.clone());
            }
        }
        if let Some(base) = req.base_plan_revision {
            if base != o.plan_revision {
                return orch_err("plan_revision_conflict", format!("计划修订冲突：当前 planRevision={}，请求 basePlanRevision={base}", o.plan_revision));
            }
        }
    }
    let input_keys = validate_graph_inputs(&req.tasks)?;

    let now = now_ms();
    let parent_meta = ai_chat_service::orchestration_parent_meta(parent_session_id, owner)
        .map_err(|e| OrchError::new("parent_unavailable", e))?;
    let context = if existing.is_none() { Some(parent_context(parent_session_id, owner)?) } else { None };

    let build = |o: &mut Orchestration, is_new: bool| -> OrchResult<bool> {
        let main_target = o.main_target.clone();
        let requested = o.requested_targets.clone();
        let existing_tasks: HashMap<String, LogicalTask> = o.tasks.iter().map(|t| (t.key.clone(), t.clone())).collect();
        // 为新增任务预分配 id。
        let mut key_to_id: HashMap<String, String> = HashMap::new();
        for task in &existing_tasks {
            key_to_id.insert(task.0.clone(), task.1.id.clone());
        }
        for key in &input_keys {
            key_to_id.entry(key.clone()).or_insert_with(|| new_id("task"));
        }
        let input_key_set: HashSet<&str> = input_keys.iter().map(String::as_str).collect();
        // 删除被引用或已执行的节点 → 拒绝整次修订。
        for (key, old) in existing_tasks.iter() {
            if input_key_set.contains(key.as_str()) {
                continue;
            }
            let referenced = o.tasks.iter().any(|t| t.key != *key && t.depends_on.iter().any(|d| d == &old.id))
                || req.tasks.iter().any(|t| t.depends_on.iter().any(|d| d.trim() == key.as_str()));
            if referenced {
                return orch_err("task_not_editable", format!("任务 {key} 仍被依赖，不能删除"));
            }
            if !old.attempt_ids.is_empty() || old.execution_status != "pending" {
                return orch_err("task_not_editable", format!("任务 {key} 已执行，不能删除"));
            }
            if o.gates.iter().any(|g| g.task_id == old.id && (g.opened_at.is_some() || g.decision.is_some())) {
                return orch_err("task_not_editable", format!("任务 {key} 的决策门已开启，不能删除"));
            }
        }
        let mut next_tasks: Vec<LogicalTask> = Vec::new();
        let mut next_gates_add: Vec<StageGate> = Vec::new();
        for input in &req.tasks {
            let key = input.key.trim().to_string();
            let id = key_to_id.get(&key).cloned().unwrap_or_else(|| new_id("task"));
            let role = input.role.clone().unwrap_or_else(|| "general".into());
            let brief = input.brief.trim().to_string();
            let title = input.title.clone().map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
                .unwrap_or_else(|| if brief.chars().count() > 24 { format!("{}…", brief.chars().take(24).collect::<String>()) } else { brief.clone() });
            let target_input = input.target.clone().unwrap_or_else(|| main_target.clone());
            let target_explicit = input.target.is_some() || !requested.is_empty();
            let target = normalize_target(&target_input, &requested)?;
            let depends_on: Vec<String> = {
                let mut deps = Vec::new();
                for dep in &input.depends_on {
                    let dep = dep.trim();
                    if dep.is_empty() { continue; }
                    let dep_id = key_to_id.get(dep).cloned()
                        .ok_or_else(|| OrchError::new("unknown_dependency", format!("任务 {key} 依赖了未知任务：{dep}")))?;
                    if !deps.contains(&dep_id) { deps.push(dep_id); }
                }
                deps
            };
            let review_required = input.review_required.unwrap_or(false);
            let old = existing_tasks.get(&key);
            if let Some(old) = old {
                let locked = !old.attempt_ids.is_empty() || old.execution_status != "pending"
                    || o.gates.iter().any(|g| g.task_id == old.id && (g.opened_at.is_some() || g.decision.is_some()));
                if locked {
                    let old_dep_keys: Vec<String> = old.depends_on.iter().filter_map(|d| task_by_id(o, d).map(|t| t.key.clone())).collect();
                    let old_gates: Vec<(String, String, Option<String>)> = old.gates.iter().filter_map(|b| {
                        o.gates.iter().find(|g| g.id == b.gate_id).map(|g| (g.phase.clone(), g.kind.clone(), Some(g.prompt.clone())))
                    }).collect();
                    let new_gates: Vec<(String, String, Option<String>)> = input.gates.iter().map(|g| {
                        (g.phase.clone(), g.kind.clone().unwrap_or_else(|| default_gate_kind(&g.phase).to_string()), g.prompt.clone())
                    }).collect();
                    let same = old.title == title && old.brief == brief && old.role == role
                        && old.target == target && old.review_required == review_required
                        && old_dep_keys == input.depends_on.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>()
                        && old_gates == new_gates;
                    if !same {
                        return orch_err("task_not_editable", format!("任务 {key} 已执行或决策门已开启，禁止修改"));
                    }
                    next_tasks.push(old.clone());
                    continue;
                }
            }
            // 新的或可编辑的 pending 任务：重建决策门（保留未开启旧门会被替换）。
            let mut bindings = Vec::new();
            for gate_input in &input.gates {
                let phase = gate_input.phase.clone();
                let kind = gate_input.kind.clone().unwrap_or_else(|| default_gate_kind(&phase).to_string());
                let prompt = gate_input.prompt.clone().filter(|p| !p.trim().is_empty())
                    .unwrap_or_else(|| if phase == "before_start" { format!("请确认是否开始任务：{title}") } else { format!("请确认是否接受任务交付：{title}") });
                let gate_id = new_id("gate");
                bindings.push(GateBinding { gate_id: gate_id.clone(), phase: phase.clone(), kind: kind.clone(), prompt: Some(prompt.clone()) });
                next_gates_add.push(StageGate {
                    id: gate_id, task_id: id.clone(), phase, kind, prompt,
                    input_refs: Vec::new(), status: "pending".into(), revision: 0, round: 0,
                    opened_at: None, decided_at: None, decision: None,
                });
            }
            let task = match old {
                Some(old) => {
                    let mut t = old.clone();
                    t.title = title; t.brief = brief; t.role = role; t.target = target; t.target_explicit = target_explicit;
                    t.depends_on = depends_on; t.review_required = review_required;
                    t.review_status = if review_required { "pending".into() } else { "not_required".into() };
                    t.gates = bindings; t.revision += 1; t.updated_at = now;
                    t
                }
                None => LogicalTask {
                    id, key, title, brief, role, target, target_explicit, depends_on, review_required, gates: bindings,
                    execution_status: "pending".into(),
                    review_status: if review_required { "pending".into() } else { "not_required".into() },
                    current_attempt_id: None, attempt_ids: Vec::new(), latest_delivery_id: None, accepted_delivery_id: None,
                    block_reason: None, review_submitted: false, revision: 1, created_at: now, updated_at: now,
                },
            };
            next_tasks.push(task);
        }
        // 清理被删除/替换任务留下的旧决策门。
        let next_task_ids: HashSet<String> = next_tasks.iter().map(|t| t.id.clone()).collect();
        let next_gate_ids: HashSet<String> = next_tasks.iter().flat_map(|t| t.gates.iter().map(|b| b.gate_id.clone())).collect();
        o.gates.retain(|g| next_task_ids.contains(&g.task_id) && next_gate_ids.contains(&g.id));
        o.gates.extend(next_gates_add);
        o.tasks = next_tasks;
        o.plan_revision = if is_new { 1 } else { o.plan_revision.saturating_add(1) };
        o.plan_client_request_id = req.client_request_id.clone().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        activate_gates(o, now);
        refresh_status(o);
        Ok(true)
    };

    let result = match existing {
        Some(o) => {
            let plan_id = o.id.clone();
            let (_v, _cell) = store::mutate(owner, &plan_id, |data| {
                // 持久化锁内重检幂等与修订：并发修订/重放中最多一个成功，绝不丢更新。
                if let Some(crid) = crid_trim.as_deref() {
                    if data.plan_client_request_id.as_deref() == Some(crid) {
                        return Ok(((), false));
                    }
                }
                if let Some(base) = req.base_plan_revision {
                    if base != data.plan_revision {
                        return Err(OrchError::new("plan_revision_conflict", format!("计划修订冲突：当前 planRevision={}，请求 basePlanRevision={base}", data.plan_revision)));
                    }
                }
                if data.parent_session_id != parent_session_id {
                    return Err(OrchError::new("orchestration_forbidden", "编排不属于当前父会话"));
                }
                let changed = build(data, false)?;
                Ok(((), changed))
            })?;
            store::snapshot(owner, &plan_id)?
        }
        None => {
            let plan_id = req.plan_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| new_id("orch"));
            if !store::valid_id(&plan_id) {
                return orch_err("invalid_plan", "planId 无效");
            }
            if crate::services::orchestration_service::store::load_cell(&plan_id, owner).is_ok() {
                return orch_err("plan_conflict", format!("计划 ID 已存在：{plan_id}"));
            }
            let mut o = Orchestration {
                id: plan_id.clone(),
                schema_version: ORCHESTRATION_SCHEMA_VERSION,
                owner: owner.to_string(),
                parent_session_id: parent_session_id.to_string(),
                project_path: parent_meta.project_path.clone(),
                status: "active".into(),
                revision: 0,
                plan_revision: 0,
                created_at: now,
                updated_at: now,
                main_target: context.as_ref().map(|c| c.main_target.clone()).unwrap_or_default(),
                requested_targets: context.as_ref().map(|c| c.requested_targets.clone()).unwrap_or_default(),
                original_request: context.as_ref().and_then(|c| c.original_request.clone()),
                plan_client_request_id: None,
                tasks: Vec::new(), attempts: Vec::new(), gates: Vec::new(), deliveries: Vec::new(),
                reviews: Vec::new(), worktrees: Vec::new(), outbox: Vec::new(), inbox_receipts: Vec::new(),
                reconciled_at: None,
            };
            build(&mut o, true)?;
            store::save_new(o).map_err(|e| OrchError::new("persist_failed", e))?;
            store::snapshot(owner, &plan_id)?
        }
    };
    after_commit(owner, &result.id);
    Ok(result)
}
