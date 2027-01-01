use super::*;
use crate::models::orchestration::{
    Delivery, DeliveryBaseline, DeliveryChangeRef, DeliveryReportRef, DeliveryTest,
    InboxReceipt, Review, TaskReportRequest, TaskReportResult,
};

fn valid_test_status(status: &str) -> bool {
    matches!(status, "passed" | "failed" | "not_run")
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>()) }
}

fn update_task_after_valid_delivery(o: &mut Orchestration, task_id: &str, now: i64) {
    let Some(task) = task_by_id(o, task_id).cloned() else { return };
    let was_blocked = task.block_reason.as_ref().is_some_and(|b| b.code == "delivery_missing");
    if !was_blocked && task.execution_status != "completed" {
        return;
    }
    if let Some(t) = task_by_id_mut(o, task_id) {
        t.block_reason = None;
        t.updated_at = now;
        t.revision = t.revision.saturating_add(1);
        if t.role == "review" {
            t.review_status = "not_required".into();
        } else if t.review_required {
            if t.review_status != "approved" {
                t.review_status = "pending".into();
            }
        } else {
            t.review_status = "not_required".into();
        }
    }
    let _ = graph::activate_task_gates(o, task_id, now);
    let current = task_by_id(o, task_id).cloned();
    if let Some(t) = current {
        if graph::task_status(o, &t) == "completed" && t.accepted_delivery_id.is_none() {
            if let Some(tm) = task_by_id_mut(o, task_id) {
                tm.accepted_delivery_id = tm.latest_delivery_id.clone().or_else(|| tm.attempt_ids.last().cloned());
            }
        }
    }
}

/// 当前尝试提交结构化交付或审阅结果；服务端校验尝试身份与变更摘要，不信任自报。
pub fn submit_report(owner: &str, caller_session_id: &str, req: TaskReportRequest) -> OrchResult<TaskReportResult> {
    let kind = req.kind.trim().to_string();
    if kind != "delivery" && kind != "review" {
        return orch_err("invalid_report", "kind 只允许 delivery 或 review");
    }
    let (orch_id, attempt_id) = find_attempt_by_child_session(owner, caller_session_id)
        .ok_or_else(|| OrchError::new("attempt_not_found", "当前子会话不属于任何编排尝试"))?;
    let client_request_id = req.client_request_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let mut wake_key: Option<String> = None;
    let mut wake_task_key = String::new();
    let mut publish_decision: Option<String> = None;
    let (outcome, _cell) = store::mutate(owner, &orch_id, |o| {
        let now = now_ms();
        let attempt = attempt_by_id(o, &attempt_id).cloned()
            .ok_or_else(|| OrchError::new("attempt_not_found", "编排尝试不存在"))?;
        let task = task_by_id(o, &attempt.task_id).cloned()
            .ok_or_else(|| OrchError::new("task_not_found", "逻辑任务不存在"))?;
        let is_current = task.current_attempt_id.as_deref() == Some(attempt.id.as_str()) && attempt.superseded_by.is_none();
        if !is_current {
            record_late_event(o, &attempt.id, caller_session_id, "stale_report", now);
            return Err(OrchError::new("stale_attempt", "只有当前尝试可以提交交付或审阅，旧尝试结果已围栏"));
        }
        match kind.as_str() {
            "delivery" => {
                if task.role == "review" {
                    return orch_err("invalid_report", "审阅任务请通过 kind=review 提交审阅结果");
                }
                let can_deliver = attempt.is_active()
                    || (attempt.status == "completed" && task.block_reason.as_ref().is_some_and(|b| b.code == "delivery_missing"));
                if !can_deliver {
                    if attempt.is_terminal() {
                        record_late_event(o, &attempt.id, caller_session_id, "late_delivery", now);
                        // 迟到审计需要落盘，因此通过 Ok(Err(..)) 提交内存变更后再返回业务错误。
                        return Ok((Err(OrchError::new("stale_attempt", format!("尝试状态为 {}，不可提交交付", attempt.status))), true));
                    }
                    return orch_err("stale_attempt", format!("尝试状态为 {}，不可提交交付", attempt.status));
                }
                if let Some(crid) = client_request_id.as_deref() {
                    if let Some(existing) = o.deliveries.iter().find(|d| d.attempt_id == attempt.id && d.idempotency_key.as_deref() == Some(crid)) {
                        let result = TaskReportResult {
                            kind: "delivery".into(), delivery_id: Some(existing.id.clone()), review_id: None,
                            change_digest: Some(existing.change_digest.clone()), task_id: task.id.clone(),
                            task_status: graph::task_status(o, &task).to_string(), receipt_id: None,
                            duplicate: true, orchestration_revision: o.revision,
                        };
                        return Ok((Ok(result), false));
                    }
                }
                let summary = req.summary.as_deref().map(str::trim).filter(|s| !s.is_empty())
                    .ok_or_else(|| OrchError::new("delivery_invalid", "交付 summary 不能为空"))?.to_string();
                for test in &req.tests {
                    if test.command.trim().is_empty() {
                        return orch_err("delivery_invalid", "测试证据 command 不能为空");
                    }
                    if !valid_test_status(test.status.as_str()) {
                        return orch_err("delivery_invalid", format!("测试证据状态无效：{}（允许 passed/failed/not_run）", test.status));
                    }
                }
                let base_commit = attempt.baseline_commit.clone().unwrap_or_default();
                if base_commit.trim().is_empty() {
                    return orch_err("delivery_invalid", "尝试未记录基线提交，无法计算变更摘要");
                }
                let workspace_path = attempt.workspace_path.clone()
                    .filter(|p| !p.trim().is_empty())
                    .unwrap_or_else(|| o.project_path.clone());
                let snap = worktrees::compute_change_snapshot(&workspace_path, &base_commit)
                    .map_err(|e| OrchError::new("delivery_invalid", format!("无法计算变更摘要：{e}")))?;
                let change_digest = worktrees::compute_change_digest(&base_commit, &snap.head_commit, &snap.diff_digest);
                let round = o.deliveries.iter().filter(|d| d.task_id == task.id).count() as u32 + 1;
                let worktree_branch = attempt.worktree_id.as_deref()
                    .and_then(|wid| o.worktrees.iter().find(|w| w.id == wid))
                    .map(|w| w.branch.clone());
                let delivery = Delivery {
                    id: new_id("deliv"),
                    task_id: task.id.clone(),
                    attempt_id: attempt.id.clone(),
                    round,
                    submitted_at: now,
                    baseline: DeliveryBaseline {
                        base_branch: attempt.baseline_branch.clone(),
                        base_commit: base_commit.clone(),
                        isolation: attempt.isolation.clone(),
                    },
                    change_ref: DeliveryChangeRef {
                        branch: if attempt.isolation == "worktree" { worktree_branch } else { None },
                        path: workspace_path.clone(),
                        head_commit: snap.head_commit.clone(),
                        dirty: snap.dirty,
                        diff_digest: snap.diff_digest.clone(),
                        stat: snap.stat.clone(),
                    },
                    tests: req.tests.iter().map(|t| DeliveryTest {
                        command: t.command.trim().to_string(),
                        status: t.status.clone(),
                        excerpt: t.excerpt.clone().filter(|e| !e.trim().is_empty()).map(|e| truncate_chars(&e, 600)),
                    }).collect(),
                    known_issues: req.known_issues.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
                    summary,
                    report_ref: DeliveryReportRef { child_session_id: caller_session_id.to_string(), message_id: None },
                    previous_delivery_id: task.latest_delivery_id.clone(),
                    change_digest: change_digest.clone(),
                    idempotency_key: client_request_id.clone(),
                };
                if let Some(a) = attempt_by_id_mut(o, &attempt.id) {
                    a.delivery_id = Some(delivery.id.clone());
                    a.last_event_stamp = None;
                    if a.status == "created" || a.status == "dispatched" {
                        a.status = "running".into();
                    }
                }
                let delivery_id = delivery.id.clone();
                o.deliveries.push(delivery);
                if let Some(t) = task_by_id_mut(o, &task.id) {
                    t.latest_delivery_id = Some(delivery_id.clone());
                    t.updated_at = now;
                    t.revision = t.revision.saturating_add(1);
                }
                update_task_after_valid_delivery(o, &task.id, now);
                graph::activate_gates(o, now);
                graph::refresh_status(o);
                let updated_task = task_by_id(o, &task.id).cloned().unwrap();
                let status = graph::task_status(o, &updated_task).to_string();
                if updated_task.execution_status == "completed" {
                    // 执行已完成但因缺交付被阻断，现在补交：解除阻断并通知受影响步骤。
                    let key = format!("delivery:{delivery_id}:submitted");
                    let text = format_wake_event(o, "delivery_submitted", &updated_task.key, Some(&attempt), &format!(
                        "deliveryId=\"{delivery_id}\" round={round} changeDigest=\"{change_digest}\" taskStatus=\"{status}\"\n交付已由服务端登记并计算变更摘要；执行完成与审核通过分离。请根据任务状态派发审阅任务或继续后继。"
                    ));
                    wake::enqueue_wake(o, &key, "delivery_submitted", text, None, Some(updated_task.id.clone()), None);
                    wake_key = Some(key);
                    wake_task_key = updated_task.key.clone();
                }
                let result = TaskReportResult {
                    kind: "delivery".into(),
                    delivery_id: Some(delivery_id),
                    review_id: None,
                    change_digest: Some(change_digest),
                    task_id: updated_task.id.clone(),
                    task_status: status,
                    receipt_id: None,
                    duplicate: false,
                    orchestration_revision: o.revision.saturating_add(1),
                };
                Ok((Ok(result), true))
            }
            "review" => {
                if task.role != "review" {
                    return orch_err("invalid_report", "仅审阅角色任务可以提交审阅结果，非指定审阅节点不得变更审核结论");
                }
                if !attempt.is_active() {
                    if attempt.is_terminal() {
                        record_late_event(o, &attempt.id, caller_session_id, "late_review", now);
                        return Ok((Err(OrchError::new("stale_attempt", "审阅尝试已结束，审阅结果不再生效")), true));
                    }
                    return orch_err("stale_attempt", "审阅尝试已结束，审阅结果不再生效");
                }
                let delivery_id = req.delivery_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
                    .ok_or_else(|| OrchError::new("invalid_report", "审阅必须指定 deliveryId"))?.to_string();
                let decision = req.decision.as_deref().map(str::trim).unwrap_or("").to_string();
                if !matches!(decision.as_str(), "approved" | "changes_requested" | "rejected") {
                    return orch_err("invalid_report", "审阅 decision 只允许 approved / changes_requested / rejected");
                }
                if let Some(crid) = client_request_id.as_deref() {
                    if let Some(existing) = o.reviews.iter().find(|r| r.reviewer_attempt_id == attempt.id && r.idempotency_key.as_deref() == Some(crid)) {
                        let task_now = task_by_id(o, &task.id).cloned().unwrap_or(task.clone());
                        let result = TaskReportResult {
                            kind: "review".into(), delivery_id: Some(existing.delivery_id.clone()), review_id: Some(existing.id.clone()),
                            change_digest: Some(existing.referenced_change_digest.clone()), task_id: task_now.id.clone(),
                            task_status: graph::task_status(o, &task_now).to_string(), receipt_id: Some(existing.receipt_id.clone()),
                            duplicate: true, orchestration_revision: o.revision,
                        };
                        return Ok((Ok(result), false));
                    }
                }
                let delivery = o.deliveries.iter().find(|d| d.id == delivery_id).cloned()
                    .ok_or_else(|| OrchError::new("delivery_not_found", "未找到引用的交付"))?;
                let target_task = task_by_id(o, &delivery.task_id).cloned()
                    .ok_or_else(|| OrchError::new("task_not_found", "交付关联任务不存在"))?;
                if !task.depends_on.contains(&target_task.id) {
                    return orch_err("invalid_report", "审阅任务未依赖被审阅任务，不能审阅其交付");
                }
                if target_task.latest_delivery_id.as_deref() != Some(delivery.id.as_str()) {
                    return orch_err("delivery_stale", "该交付已被更新的交付替代，不能据此审阅");
                }
                if target_task.execution_status != "completed" {
                    return orch_err("delivery_stale", "被审阅任务尚未执行完成，不能提交审阅");
                }
                // 服务端重新计算当前工作区相对基线的摘要：交付后代码再变化 → delivery_stale。
                let current_snap = worktrees::compute_change_snapshot(&delivery.change_ref.path, &delivery.baseline.base_commit)
                    .map_err(|e| OrchError::new("delivery_stale", format!("无法重新计算交付变更摘要：{e}")))?;
                let current_digest = worktrees::compute_change_digest(&delivery.baseline.base_commit, &current_snap.head_commit, &current_snap.diff_digest);
                if current_digest != delivery.change_digest {
                    return orch_err("delivery_stale", "交付后工作区代码已变化，变更摘要不一致，请重新交付");
                }
                if let Some(referenced) = req.change_digest.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    if referenced != delivery.change_digest {
                        return orch_err("delivery_stale", "审阅引用的变更摘要与目标交付不一致");
                    }
                }
                let comments = req.comments.as_deref().map(str::trim).unwrap_or("").to_string();
                let receipt_id = new_id("rcpt");
                let review = Review {
                    id: new_id("rev"),
                    task_id: delivery.task_id.clone(),
                    delivery_id: delivery.id.clone(),
                    reviewer_task_id: task.id.clone(),
                    reviewer_attempt_id: attempt.id.clone(),
                    decision: decision.clone(),
                    comments: comments.clone(),
                    referenced_change_digest: delivery.change_digest.clone(),
                    created_at: now,
                    receipt_id: receipt_id.clone(),
                    idempotency_key: client_request_id.clone(),
                };
                let review_id = review.id.clone();
                o.reviews.push(review);
                o.inbox_receipts.push(InboxReceipt {
                    receipt_id: receipt_id.clone(),
                    item_id: format!("delivery_review:{}", delivery.id),
                    kind: "delivery_review".into(),
                    orchestration_id: o.id.clone(),
                    parent_session_id: Some(o.parent_session_id.clone()),
                    task_id: Some(target_task.id.clone()),
                    attempt_id: target_task.current_attempt_id.clone(),
                    child_session_id: delivery.report_ref.child_session_id.clone().into(),
                    gate_id: None,
                    delivery_id: Some(delivery.id.clone()),
                    review_id: Some(review_id.clone()),
                    decision: decision.clone(),
                    feedback: if comments.trim().is_empty() { None } else { Some(comments.clone()) },
                    resolved_by: "subagent".into(),
                    client: "mcp".into(),
                    resolved_at: now,
                    effect_ref: Some(format!("review:{review_id}")),
                });
                // 审阅任务自身标记结构化报告完成。
                if let Some(rt) = task_by_id_mut(o, &task.id) {
                    rt.review_submitted = true;
                    rt.updated_at = now;
                    rt.revision = rt.revision.saturating_add(1);
                }
                // 更新被审阅任务（只有任务当前有效交付且执行完成才推进）。
                if let Some(tt) = task_by_id_mut(o, &delivery.task_id) {
                    tt.review_status = if decision == "approved" { "approved".into() } else { "changes_requested".into() };
                    if decision != "approved" {
                        tt.accepted_delivery_id = None;
                    }
                    tt.updated_at = now;
                    tt.revision = tt.revision.saturating_add(1);
                }
                if decision == "approved" {
                    let _ = graph::activate_task_gates(o, &delivery.task_id, now);
                    let target_now = task_by_id(o, &delivery.task_id).cloned().unwrap();
                    if graph::task_status(o, &target_now) == "completed" {
                        if let Some(tt) = task_by_id_mut(o, &delivery.task_id) {
                            tt.accepted_delivery_id = Some(delivery.id.clone());
                        }
                    }
                    graph::activate_gates(o, now);
                    // 仅当审核通过解锁了后继且需要主控派发时定向唤醒一次。
                    let unlocked: Vec<String> = o.tasks.iter().filter(|t| {
                        t.depends_on.contains(&delivery.task_id) && matches!(graph::task_status(o, t), "ready" | "waiting_decision")
                    }).map(|t| t.key.clone()).collect();
                    if !unlocked.is_empty() || graph::task_status(o, task_by_id(o, &delivery.task_id).unwrap()) == "completed" {
                        let key = format!("review:{review_id}:approved");
                        let text = format_wake_event(o, "review_approved", &target_task.key, None, &format!(
                            "reviewId=\"{review_id}\" deliveryId=\"{}\" changeDigest=\"{}\" taskStatus=\"{}\" unlocked=\"{}\"\n审阅通过；执行完成与审核通过已同时满足。请按服务端任务状态派发已就绪的后继步骤。",
                            delivery.id, delivery.change_digest,
                            graph::task_status(o, task_by_id(o, &delivery.task_id).unwrap()),
                            unlocked.join(","),
                        ));
                        wake::enqueue_wake(o, &key, "review_approved", text, None, Some(delivery.task_id.clone()), Some(receipt_id.clone()));
                        wake_key = Some(key);
                        wake_task_key = target_task.key.clone();
                    }
                }
                graph::refresh_status(o);
                let target_now = task_by_id(o, &delivery.task_id).cloned().unwrap();
                publish_decision = Some(decision.clone());
                let result = TaskReportResult {
                    kind: "review".into(),
                    delivery_id: Some(delivery.id.clone()),
                    review_id: Some(review_id),
                    change_digest: Some(delivery.change_digest.clone()),
                    task_id: target_now.id.clone(),
                    task_status: graph::task_status(o, &target_now).to_string(),
                    receipt_id: Some(receipt_id),
                    duplicate: false,
                    orchestration_revision: o.revision.saturating_add(1),
                };
                Ok((Ok(result), true))
            }
            _ => unreachable!(),
        }
    })?;
    let result = outcome?;
    after_commit(owner, &orch_id);
    if let Some(decision) = publish_decision {
        let snap = store::snapshot(owner, &orch_id).ok();
        let target_attempt_id = snap.as_ref()
            .and_then(|o| task_by_id(o, &result.task_id))
            .and_then(|t| t.current_attempt_id.clone());
        let parent_session_id = snap.as_ref().map(|o| o.parent_session_id.clone());
        let summary = format!("交付 {} 审阅决定：{}", result.delivery_id.clone().unwrap_or_default(), decision);
        wake::publish_orchestration_event(wake::OrchestrationNotice {
            owner,
            orchestration_id: &orch_id,
            kind: "orchestration_receipt",
            title: "审阅结果已记录",
            summary: &summary,
            parent_session_id: parent_session_id.as_deref(),
            child_session_id: Some(caller_session_id),
            task_id: Some(result.task_id.as_str()),
            attempt_id: target_attempt_id.as_deref(),
            gate_id: None,
            delivery_id: result.delivery_id.as_deref(),
            receipt_id: result.receipt_id.as_deref(),
            focus: Some("delivery"),
        });
    }
    let _ = (wake_key, wake_task_key);
    Ok(result)
}

pub(crate) fn record_late_event(o: &mut Orchestration, attempt_id: &str, child_session_id: &str, kind: &str, now: i64) {
    if let Some(attempt) = attempt_by_id_mut(o, attempt_id) {
        if attempt.late_events.len() >= 20 {
            attempt.late_events.remove(0);
        }
        attempt.late_events.push(LateEventAudit {
            event_id: format!("late-{}", new_id("ev")),
            child_session_id: child_session_id.to_string(),
            kind: kind.to_string(),
            received_at: now,
        });
    }
}
