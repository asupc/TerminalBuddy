use super::*;
use crate::models::orchestration::{
    BlockReason, GateAnswerRequest, GateAnswerResult, GateDecision, GateDecidedBy, InboxReceipt,
    StageGate,
};

fn gate_answer_result(o: &Orchestration, gate: &StageGate, task: &LogicalTask) -> GateAnswerResult {
    let decision = gate.decision.as_ref().map(|d| d.decision.clone()).unwrap_or_default();
    let receipt_id = gate.decision.as_ref().map(|d| d.receipt_id.clone()).unwrap_or_default();
    GateAnswerResult {
        orchestration_id: o.id.clone(),
        gate_id: gate.id.clone(),
        task_id: task.id.clone(),
        status: gate.status.clone(),
        decision,
        receipt_id,
        gate_revision: gate.revision,
        task_status: graph::task_status(o, task).to_string(),
        revision: o.revision,
    }
}

fn replace_gate_binding(o: &mut Orchestration, task_id: &str, old_gate_id: &str, replacement: &StageGate) {
    if let Some(task) = task_by_id_mut(o, task_id) {
        for binding in task.gates.iter_mut() {
            if binding.gate_id == old_gate_id {
                binding.gate_id = replacement.id.clone();
            }
        }
    }
    o.gates.push(replacement.clone());
}

/// 人类对阶段决策门作答：独立于工具权限审批，幂等并拒绝旧修订冲突。
pub fn answer_gate(owner: &str, orch_id: &str, gate_id: &str, req: GateAnswerRequest) -> OrchResult<GateAnswerResult> {
    let decision_name = req.decision.trim().to_string();
    if !matches!(decision_name.as_str(), "approved" | "rejected" | "changes_requested") {
        return orch_err("invalid_decision", "决策只允许 approved / rejected / changes_requested");
    }
    let request_id = req.request_id.trim().to_string();
    if request_id.is_empty() {
        return orch_err("invalid_argument", "requestId 不能为空");
    }
    let mut should_publish = false;
    let (result, _cell) = store::mutate(owner, orch_id, |o| {
        let gate_index = o.gates.iter().position(|g| g.id == gate_id)
            .ok_or_else(|| OrchError::new("gate_not_found", "未找到该阶段决策门"))?;
        let task_id = o.gates[gate_index].task_id.clone();
        let task_clone = task_by_id(o, &task_id).cloned()
            .ok_or_else(|| OrchError::new("task_not_found", "决策门关联任务不存在"))?;
        // 幂等重放：相同 requestId + 相同决策返回同一回执；不同决策/请求返回冲突。
        if let Some(existing) = o.gates[gate_index].decision.clone() {
            if existing.request_id == request_id && existing.decision == decision_name {
                let result = gate_answer_result(o, &o.gates[gate_index], &task_clone);
                return Ok((result, false));
            }
            return Err(OrchError::new("gate_already_decided", format!(
                "阶段决策门已由请求 {} 处理为 {}，不能覆盖", existing.request_id, existing.decision
            )));
        }
        let current_status = o.gates[gate_index].status.clone();
        if current_status != "open" {
            return Err(OrchError::new("gate_superseded", format!("阶段决策门当前状态为 {current_status}，不可作答")));
        }
        if let Some(expected) = req.expected_revision {
            if expected != o.gates[gate_index].revision {
                return Err(OrchError::new("gate_stale_revision", format!(
                    "决策门修订已变化：当前 revision={}，请求 expectedRevision={expected}", o.gates[gate_index].revision
                )));
            }
        }
        let now = now_ms();
        let client = req.client.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "unknown".into());
        let receipt_id = new_id("rcpt");
        let decision = GateDecision {
            decision: decision_name.clone(),
            feedback: req.feedback.clone().filter(|s| !s.trim().is_empty()),
            modified_brief: req.modified_brief.clone().filter(|s| !s.trim().is_empty()),
            decided_by: GateDecidedBy { owner: owner.to_string(), client: client.clone(), device_label: req.device_label.clone() },
            decided_at: now,
            receipt_id: receipt_id.clone(),
            request_id: request_id.clone(),
        };
        // 更新门本身。
        {
            let gate = &mut o.gates[gate_index];
            gate.decision = Some(decision.clone());
            gate.decided_at = Some(now);
            gate.revision = gate.revision.saturating_add(1);
            gate.status = match decision_name.as_str() {
                "approved" => "approved".into(),
                "rejected" => "rejected".into(),
                _ => "superseded".into(),
            };
        }
        let phase = o.gates[gate_index].phase.clone();
        let gate_kind = o.gates[gate_index].kind.clone();
        let gate_prompt = o.gates[gate_index].prompt.clone();
        let old_round = o.gates[gate_index].round;
        let input_refs = o.gates[gate_index].input_refs.clone();
        let attempt_id = task_clone.current_attempt_id.clone();
        let child_session_id = attempt_id.as_deref().and_then(|aid| attempt_by_id(o, aid)).and_then(|a| a.child_session_id.clone());
        let task_title = task_clone.title.clone();
        // 处理回执持久化。
        o.inbox_receipts.push(InboxReceipt {
            receipt_id: receipt_id.clone(),
            item_id: format!("gate:{gate_id}"),
            kind: "stage_gate".into(),
            orchestration_id: o.id.clone(),
            parent_session_id: Some(o.parent_session_id.clone()),
            task_id: Some(task_id.clone()),
            attempt_id: attempt_id.clone(),
            child_session_id: child_session_id.clone(),
            gate_id: Some(gate_id.to_string()),
            delivery_id: task_clone.latest_delivery_id.clone(),
            review_id: None,
            decision: decision_name.clone(),
            feedback: decision.feedback.clone(),
            resolved_by: owner.to_string(),
            client: client.clone(),
            resolved_at: now,
            effect_ref: Some(format!("task:{task_id}")),
        });
        let mut wake_key = None;
        let mut wake_body = String::new();
        match decision_name.as_str() {
            "approved" => {
                if phase == "before_start" {
                    // before_start 通过：任务保持 pending，依赖满足时派生 ready。
                } else {
                    // before_accept 通过：执行完成 + 有效交付 + 审阅通过后才允许接受。
                    let task_now = task_by_id(o, &task_id).cloned().unwrap();
                    let delivery = task_now.latest_delivery_id.as_deref()
                        .and_then(|id| o.deliveries.iter().find(|d| d.id == id)).cloned();
                    let review_ok = !task_now.review_required || task_now.review_status == "approved";
                    let Some(delivery) = delivery else {
                        return Err(OrchError::new("gate_not_ready", "任务尚未满足验收条件（缺少有效交付），不能通过接受决策门"));
                    };
                    if task_now.execution_status != "completed" || !review_ok {
                        return Err(OrchError::new("gate_not_ready", "任务尚未满足验收条件，不能通过接受决策门"));
                    }
                    // 人工验收同样重新校验同版本：交付后哪怕只改未跟踪/二进制文件内容，旧交付也不得放行。
                    let current_snap = worktrees::compute_change_snapshot(&delivery.change_ref.path, &delivery.baseline.base_commit)
                        .map_err(|e| OrchError::new("delivery_stale", format!("无法重新计算交付变更摘要：{e}")))?;
                    let current_digest = worktrees::compute_change_digest(&delivery.baseline.base_commit, &current_snap.head_commit, &current_snap.diff_digest);
                    if current_digest != delivery.change_digest {
                        return Err(OrchError::new("delivery_stale", "交付后工作区内容已变化（含未跟踪/二进制文件），旧交付不能通过验收，请重新交付"));
                    }
                    if let Some(task) = task_by_id_mut(o, &task_id) {
                        task.accepted_delivery_id = task.latest_delivery_id.clone();
                        task.block_reason = None;
                        task.updated_at = now;
                        task.revision = task.revision.saturating_add(1);
                    }
                }
                graph::activate_gates(o, now);
                wake_key = Some(format!("gate:{gate_id}:approved"));
                wake_body = format!("阶段决策门 {gate_id}（{gate_kind}）已由 {} 批准；任务「{task_title}」当前状态：{}。请按服务端任务状态继续派发受影响步骤（其他并行任务不受影响）。", owner, task_by_id(o, &task_id).map(|t| graph::task_status(o, t)).unwrap_or("pending"));
            }
            "rejected" => {
                let feedback = decision.feedback.clone().unwrap_or_else(|| "阶段决策被拒绝".into());
                if let Some(task) = task_by_id_mut(o, &task_id) {
                    task.execution_status = "cancelled".into();
                    task.block_reason = Some(BlockReason { code: "gate_rejected".into(), message: feedback.clone() });
                    task.updated_at = now;
                    task.revision = task.revision.saturating_add(1);
                }
                cancel_task_gates(o, &task_id, Some(gate_id));
                mark_dependents_blocked(o, &task_id, BlockReason { code: "upstream_cancelled".into(), message: format!("上游任务「{task_title}」被拒绝，后继保持锁定") });
                wake_key = Some(format!("gate:{gate_id}:rejected"));
                wake_body = format!("阶段决策门 {gate_id}（{gate_kind}）被拒绝；任务「{task_title}」已取消，后继保持锁定。原因：{feedback}");
            }
            "changes_requested" => {
                let feedback = decision.feedback.clone().unwrap_or_else(|| "请按反馈修改后重新提交".into());
                let new_gate = if phase == "before_start" {
                    if let Some(brief) = decision.modified_brief.clone() {
                        if let Some(task) = task_by_id_mut(o, &task_id) {
                            task.brief = brief.clone();
                            task.updated_at = now;
                            task.revision = task.revision.saturating_add(1);
                        }
                    }
                    StageGate {
                        id: new_id("gate"), task_id: task_id.clone(), phase: phase.clone(), kind: gate_kind.clone(),
                        prompt: decision.modified_brief.clone().map(|b| format!("{gate_prompt}\n\n【修订要求】\n{b}")).unwrap_or_else(|| gate_prompt.clone()),
                        input_refs: input_refs.clone(), status: "open".into(), revision: 1, round: old_round + 1,
                        opened_at: Some(now), decided_at: None, decision: None,
                    }
                } else {
                    // 退回后需新尝试重新交付；验收门在新交付+审阅通过后再次开启。
                    if let Some(task) = task_by_id_mut(o, &task_id) {
                        task.review_status = "changes_requested".into();
                        task.updated_at = now;
                        task.revision = task.revision.saturating_add(1);
                    }
                    StageGate {
                        id: new_id("gate"), task_id: task_id.clone(), phase: phase.clone(), kind: gate_kind.clone(),
                        prompt: gate_prompt.clone(), input_refs: Vec::new(), status: "pending".into(), revision: 0,
                        round: old_round + 1, opened_at: None, decided_at: None, decision: None,
                    }
                };
                let replacement = new_gate.clone();
                replace_gate_binding(o, &task_id, gate_id, &replacement);
                graph::activate_gates(o, now);
                wake_key = Some(format!("gate:{gate_id}:changes_requested"));
                wake_body = format!("阶段决策门 {gate_id}（{gate_kind}）要求修改；任务「{task_title}」的修订说明：{feedback}。后继保持锁定；请仅处理受影响步骤。");
            }
            _ => {}
        }
        graph::refresh_status(o);
        if let Some(key) = wake_key {
            let text = format_wake_event(o, "gate_decided", &task_clone.key, None, &format!(
                "gateId=\"{gate_id}\" decision=\"{decision_name}\" receiptId=\"{receipt_id}\" taskKey=\"{}\" taskStatus=\"{}\"\n{wake_body}",
                task_clone.key,
                task_by_id(o, &task_id).map(|t| graph::task_status(o, t)).unwrap_or("pending"),
            ));
            wake::enqueue_wake(o, &key, "gate_decided", text, Some(gate_id.to_string()), Some(task_id.clone()), Some(receipt_id.clone()));
        }
        should_publish = true;
        let result = gate_answer_result(o, &o.gates[gate_index], task_by_id(o, &task_id).unwrap());
        Ok((result, true))
    })?;
    after_commit(owner, orch_id);
    if should_publish {
        let snap = store::snapshot(owner, orch_id).ok();
        let task_now = snap.as_ref().and_then(|o| task_by_id(o, &result.task_id));
        let parent_session_id = snap.as_ref().map(|o| o.parent_session_id.clone());
        let attempt_id = task_now.and_then(|t| t.current_attempt_id.clone());
        let child_session_id = snap.as_ref().and_then(|o| {
            task_now.and_then(|t| t.current_attempt_id.as_deref()).and_then(|id| attempt_by_id(o, id)).and_then(|a| a.child_session_id.clone())
        });
        let delivery_id = task_now.and_then(|t| t.latest_delivery_id.clone());
        let summary = format!("阶段决策 {}：{}", result.gate_id, result.decision);
        wake::publish_orchestration_event(wake::OrchestrationNotice {
            owner,
            orchestration_id: orch_id,
            kind: "orchestration_receipt",
            title: "阶段决策已处理",
            summary: &summary,
            parent_session_id: parent_session_id.as_deref(),
            child_session_id: child_session_id.as_deref(),
            task_id: Some(result.task_id.as_str()),
            attempt_id: attempt_id.as_deref(),
            gate_id: Some(result.gate_id.as_str()),
            delivery_id: delivery_id.as_deref(),
            receipt_id: Some(result.receipt_id.as_str()),
            focus: Some("gate"),
        });
    }
    Ok(result)
}

/// 工具审批/业务提问作答后写入持久处理回执（编排尝试关联的子会话）。
pub fn record_tool_approval_receipt(
    owner: &str,
    child_session_id: &str,
    approval_id: &str,
    decision: &str,
    is_business_question: bool,
) {
    let Some((orch_id, attempt_id)) = find_attempt_by_child_session(owner, child_session_id) else { return };
    let item_id = format!("approval:{child_session_id}:{approval_id}");
    let kind = if is_business_question { "business_question" } else { "tool_approval" };
    let decision = decision.trim().to_string();
    let mut changed = false;
    let mut notice_ids: Option<(Option<String>, Option<String>, Option<String>, Option<String>)> = None;
    let now = now_ms();
    let _ = store::mutate(owner, &orch_id, |o| {
        if o.inbox_receipts.iter().any(|r| r.item_id == item_id && r.decision == decision) {
            return Ok(((), false));
        }
        let (task_id, delivery_id) = o.attempts.iter().find(|a| a.id == attempt_id)
            .map(|a| (Some(a.task_id.clone()), a.delivery_id.clone()))
            .unwrap_or((None, None));
        let receipt_id = new_id("rcpt");
        notice_ids = Some((Some(o.parent_session_id.clone()), task_id.clone(), delivery_id.clone(), Some(receipt_id.clone())));
        o.inbox_receipts.push(InboxReceipt {
            receipt_id,
            item_id: item_id.clone(),
            kind: kind.to_string(),
            orchestration_id: o.id.clone(),
            parent_session_id: Some(o.parent_session_id.clone()),
            task_id,
            attempt_id: Some(attempt_id.clone()),
            child_session_id: Some(child_session_id.to_string()),
            gate_id: None,
            delivery_id,
            review_id: None,
            decision: decision.clone(),
            feedback: None,
            resolved_by: owner.to_string(),
            client: "session_answer".into(),
            resolved_at: now,
            effect_ref: Some(format!("approval:{approval_id}")),
        });
        changed = true;
        Ok(((), true))
    });
    if changed {
        let (parent_session_id, task_id, delivery_id, receipt_id) = notice_ids.unwrap_or((None, None, None, None));
        let summary = format!("审批 {approval_id} 已处理：{decision}");
        wake::publish_orchestration_event(wake::OrchestrationNotice {
            owner,
            orchestration_id: &orch_id,
            kind: "orchestration_receipt",
            title: if is_business_question { "业务提问已作答" } else { "工具审批已处理" },
            summary: &summary,
            parent_session_id: parent_session_id.as_deref(),
            child_session_id: Some(child_session_id),
            task_id: task_id.as_deref(),
            attempt_id: Some(attempt_id.as_str()),
            gate_id: None,
            delivery_id: delivery_id.as_deref(),
            receipt_id: receipt_id.as_deref(),
            focus: Some("approval"),
        });
    }
}
