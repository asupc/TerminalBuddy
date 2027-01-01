use super::*;
use std::collections::HashSet;

use crate::models::ai_chat::{AiApproval, AiSession};
use crate::models::orchestration::{InboxDeepLink, InboxItem, InboxReceipt, InboxSnapshot};

fn truncate_chars(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max { trimmed.to_string() } else { format!("{}…", trimmed.chars().take(max).collect::<String>()) }
}

fn approval_question_text(approval: &AiApproval) -> Option<String> {
    if approval.details["toolName"].as_str() == Some("ExitPlanMode") { return None; }
    if approval.details["input"]["url"].as_str().is_some_and(|u| !u.trim().is_empty()) { return None; }
    let questions = approval.details["questions"].as_array()?;
    let mut lines = Vec::new();
    for q in questions {
        let text = q["question"].as_str().or_else(|| q["title"].as_str()).unwrap_or("").trim();
        if !text.is_empty() { lines.push(text.to_string()); }
    }
    if lines.is_empty() { None } else { Some(lines.join("\n")) }
}

fn approval_summary(approval: &AiApproval) -> String {
    let tool = approval.details["toolName"].as_str()
        .or_else(|| approval.details["command"].as_str())
        .unwrap_or(&approval.method);
    let input = approval.details["input"].as_str().map(str::to_string)
        .or_else(|| approval.details["input"].as_object().and_then(|o| o.get("command").and_then(|v| v.as_str()).map(str::to_string)))
        .unwrap_or_default();
    if input.trim().is_empty() { format!("工具调用 {tool} 等待审批") } else { format!("工具调用 {tool} 等待审批：{}", truncate_chars(&input, 140)) }
}

fn find_receipt<'a>(o: &'a Orchestration, item_id: &str) -> Option<InboxReceipt> {
    o.inbox_receipts.iter().rev().find(|r| r.item_id == item_id).cloned()
}

/// 服务端从持久编排+会话状态实时投影统一收件箱（阶段门、任务阻塞、交付待审、业务提问、工具审批）与持久回执。
pub fn inbox_snapshot(owner: &str, project_filter: Option<&str>, status_filter: Option<&str>) -> OrchResult<InboxSnapshot> {
    let listed = store::list_owner_orchestrations(owner)
        .map_err(|e| OrchError::new("orchestration_unavailable", e))?;
    // 收件箱预加载同样属于本次服务运行首次访问：逐个确保完成对账（不能因先读收件箱跳过对账）。
    let mut orchestrations = Vec::with_capacity(listed.len());
    for item in listed {
        match attempts::ensure_reconciled(owner, &item.id) {
            Ok(fresh) => {
                // 收件箱预加载/重连读取同样复用有界幂等的到期 outbox 恢复入口（仅到期项、每项每次至多一次）。
                attempts::recover_due_outbox(owner, &fresh.id);
                orchestrations.push(fresh);
            }
            Err(_) => orchestrations.push(item),
        }
    }
    let project_filter = project_filter.map(str::trim).filter(|s| !s.is_empty())
        .map(PathService::normalize_child_process_path_str);
    let status_filter = status_filter.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let sessions: Vec<AiSession> = ai_chat_service::list(owner).unwrap_or_default();
    let mut items: Vec<InboxItem> = Vec::new();
    let mut receipts: Vec<InboxReceipt> = Vec::new();
    let mut seen_receipt_items: HashSet<String> = HashSet::new();
    let mut total_revision: u64 = 0;
    let mut known_children: HashSet<String> = HashSet::new();

    for o in &orchestrations {
        total_revision = total_revision.saturating_add(o.revision);
        receipts.extend(o.inbox_receipts.iter().cloned());
        let default_session = o.parent_session_id.clone();

        // 阶段决策门条目。
        for gate in &o.gates {
            let Some(task) = task_by_id(o, &gate.task_id) else { continue };
            if !matches!(gate.status.as_str(), "open" | "approved" | "rejected" | "changes_requested" | "superseded") {
                continue;
            }
            if gate.opened_at.is_none() && gate.decision.is_none() {
                continue;
            }
            let item_id = format!("gate:{}", gate.id);
            let attempt_id = task.current_attempt_id.clone();
            let child_session_id = attempt_id.as_deref().and_then(|aid| attempt_by_id(o, aid)).and_then(|a| a.child_session_id.clone());
            let receipt = find_receipt(o, &item_id);
            let resolved = gate.decision.is_some() || !matches!(gate.status.as_str(), "open");
            let summary = match gate.decision.as_ref() {
                Some(d) => format!(
                    "{} 决策：{}{}",
                    gate.prompt,
                    d.decision,
                    d.feedback.as_ref().map(|f| format!("（{f}）")).unwrap_or_default(),
                ),
                None => gate.prompt.clone(),
            };
            seen_receipt_items.insert(item_id.clone());
            items.push(InboxItem {
                id: item_id,
                kind: "stage_gate".into(),
                status: if resolved && receipt.is_some() { "resolved".into() } else if resolved { "resolved".into() } else { "open".into() },
                revision: o.revision,
                orchestration_id: Some(o.id.clone()),
                parent_session_id: Some(o.parent_session_id.clone()),
                task_id: Some(task.id.clone()),
                attempt_id: attempt_id.clone(),
                child_session_id: child_session_id.clone(),
                gate_id: Some(gate.id.clone()),
                delivery_id: task.latest_delivery_id.clone(),
                approval_id: None,
                review_id: None,
                title: format!("阶段决策：{}", task.title),
                summary: truncate_chars(&summary, 260),
                project_path: o.project_path.clone(),
                updated_at: gate.decided_at.or(gate.opened_at).unwrap_or(o.updated_at),
                deep_link: InboxDeepLink {
                    session_id: child_session_id.unwrap_or(default_session.clone()),
                    task_id: Some(task.id.clone()),
                    attempt_id,
                    focus: Some("gate".into()),
                    gate_id: Some(gate.id.clone()),
                    delivery_id: task.latest_delivery_id.clone(),
                },
                receipt,
            });
        }

        // 交付待审 / 审阅退回待处理。
        for task in &o.tasks {
            let Some(delivery_id) = task.latest_delivery_id.as_deref() else { continue };
            let Some(delivery) = o.deliveries.iter().find(|d| d.id == delivery_id) else { continue };
            let status = graph::task_status(o, task);
            let item_id = format!("delivery_review:{delivery_id}");
            let receipt = find_receipt(o, &item_id);
            let attempt = task.current_attempt_id.as_deref().and_then(|id| attempt_by_id(o, id));
            let child_session_id = attempt.and_then(|a| a.child_session_id.clone());
            match status {
                "awaiting_review" | "changes_requested" | "waiting_decision" => {
                    let review = o.reviews.iter().rev().find(|r| r.delivery_id == delivery_id);
                    let (title, summary) = match (status, review) {
                        ("changes_requested", Some(r)) => (
                            format!("审阅退回待处理：{}", task.title),
                            format!("审阅 {} 退回交付第 {} 轮：{}", r.id, delivery.round, r.comments),
                        ),
                        ("changes_requested", None) => (
                            format!("审阅退回待处理：{}", task.title),
                            format!("交付第 {} 轮被退回，需要新尝试重新交付", delivery.round),
                        ),
                        ("waiting_decision", _) => (
                            format!("交付待验收决策：{}", task.title),
                            truncate_chars(&delivery.summary, 200),
                        ),
                        _ => (
                            format!("交付待审：{}", task.title),
                            format!("第 {} 轮交付（{}）等待审阅；执行完成不等于审核通过", delivery.round, truncate_chars(&delivery.summary, 160)),
                        ),
                    };
                    items.push(InboxItem {
                        id: item_id,
                        kind: "delivery_review".into(),
                        status: "open".into(),
                        revision: o.revision,
                        orchestration_id: Some(o.id.clone()),
                        parent_session_id: Some(o.parent_session_id.clone()),
                        task_id: Some(task.id.clone()),
                        attempt_id: task.current_attempt_id.clone(),
                        child_session_id: child_session_id.clone(),
                        gate_id: None,
                        delivery_id: Some(delivery_id.to_string()),
                        approval_id: None,
                        review_id: review.map(|r| r.id.clone()),
                        title,
                        summary: truncate_chars(&summary, 260),
                        project_path: o.project_path.clone(),
                        updated_at: review.map(|r| r.created_at).unwrap_or(delivery.submitted_at),
                        deep_link: InboxDeepLink {
                            session_id: child_session_id.unwrap_or(default_session.clone()),
                            task_id: Some(task.id.clone()),
                            attempt_id: task.current_attempt_id.clone(),
                            focus: Some("delivery".into()),
                            gate_id: None,
                            delivery_id: Some(delivery_id.to_string()),
                        },
                        receipt: None,
                    });
                }
                _ if receipt.is_some() => {
                    let r = receipt.clone().unwrap();
                    items.push(InboxItem {
                        id: item_id,
                        kind: "delivery_review".into(),
                        status: "resolved".into(),
                        revision: o.revision,
                        orchestration_id: Some(o.id.clone()),
                        parent_session_id: Some(o.parent_session_id.clone()),
                        task_id: Some(task.id.clone()),
                        attempt_id: task.current_attempt_id.clone(),
                        child_session_id: child_session_id.clone(),
                        gate_id: None,
                        delivery_id: Some(delivery_id.to_string()),
                        approval_id: None,
                        review_id: r.review_id.clone(),
                        title: format!("审阅已通过：{}", task.title),
                        summary: format!("交付第 {} 轮审阅通过（{}）", delivery.round, r.decision),
                        project_path: o.project_path.clone(),
                        updated_at: r.resolved_at,
                        deep_link: InboxDeepLink {
                            session_id: child_session_id.unwrap_or(default_session.clone()),
                            task_id: Some(task.id.clone()),
                            attempt_id: task.current_attempt_id.clone(),
                            focus: Some("delivery".into()),
                            gate_id: None,
                            delivery_id: Some(delivery_id.to_string()),
                        },
                        receipt: Some(r),
                    });
                }
                _ => {}
            }
        }

        // 任务阻塞/失败/中断/待对账。
        for task in &o.tasks {
            let status = graph::task_status(o, task);
            if !matches!(status, "failed" | "blocked" | "interrupted") {
                continue;
            }
            let attempt = task.current_attempt_id.as_deref().and_then(|id| attempt_by_id(o, id));
            let item_id = format!("task_blocked:{}:{}", task.id, task.current_attempt_id.clone().unwrap_or_default());
            let receipt = find_receipt(o, &item_id);
            let resolved = receipt.as_ref().is_some_and(|r| r.decision == "cancelled" || r.decision == "retried");
            let reason = task.block_reason.clone().or_else(|| attempt.and_then(|a| a.failure.clone()).map(|f| BlockReason { code: f.code, message: f.message }));
            let (code, message) = reason.map(|r| (r.code, r.message)).unwrap_or_else(|| (status.to_string(), "任务阻塞".into()));
            let child_session_id = attempt.and_then(|a| a.child_session_id.clone());
            items.push(InboxItem {
                id: item_id.clone(),
                kind: "task_blocked".into(),
                status: if resolved { "resolved".into() } else { "open".into() },
                revision: o.revision,
                orchestration_id: Some(o.id.clone()),
                parent_session_id: Some(o.parent_session_id.clone()),
                task_id: Some(task.id.clone()),
                attempt_id: task.current_attempt_id.clone(),
                child_session_id: child_session_id.clone(),
                gate_id: None,
                delivery_id: task.latest_delivery_id.clone(),
                approval_id: None,
                review_id: None,
                title: match status {
                    "failed" => format!("任务失败：{}", task.title),
                    "interrupted" => format!("任务已中断：{}", task.title),
                    _ => format!("任务阻塞：{}", task.title),
                },
                summary: truncate_chars(&format!("{code}：{message}"), 260),
                project_path: o.project_path.clone(),
                updated_at: task.updated_at,
                deep_link: InboxDeepLink {
                    session_id: child_session_id.unwrap_or(default_session.clone()),
                    task_id: Some(task.id.clone()),
                    attempt_id: task.current_attempt_id.clone(),
                    focus: Some("attempt".into()),
                    gate_id: None,
                    delivery_id: task.latest_delivery_id.clone(),
                },
                receipt: receipt.filter(|_| resolved),
            });
        }
    }

    // 工具审批/业务提问：来自编排尝试关联子会话的 approvals[]。
    let attempt_by_child: HashMap<String, (String, String)> = orchestrations.iter()
        .flat_map(|o| o.attempts.iter().filter_map(|a| a.child_session_id.as_ref().map(|c| (c.clone(), (o.id.clone(), a.id.clone(), a.task_id.clone())))))
        .map(|(c, (oid, aid, tid))| (c, (oid, format!("{aid}|{tid}"))))
        .collect();
    for session in &sessions {
        let Some(origin) = session.delegated_from.as_ref() else { continue };
        let Some(orch_id) = origin.orchestration_id.as_deref() else { continue };
        let Some((_, aid_tid)) = attempt_by_child.get(&session.id) else { continue };
        let (attempt_id, task_id) = aid_tid.split_once('|').map(|(a, t)| (a.to_string(), t.to_string()))
            .unwrap_or((aid_tid.clone(), String::new()));
        let Some(o) = orchestrations.iter().find(|o| o.id == orch_id) else { continue };
        known_children.insert(session.id.clone());
        for approval in &session.approvals {
            let question = approval_question_text(approval);
            let kind = if question.is_some() { "business_question" } else { "tool_approval" };
            let item_id = format!("approval:{}:{}", session.id, approval.id);
            seen_receipt_items.insert(item_id.clone());
            items.push(InboxItem {
                id: item_id,
                kind: kind.into(),
                status: "open".into(),
                revision: o.revision,
                orchestration_id: Some(orch_id.to_string()),
                parent_session_id: Some(o.parent_session_id.clone()),
                task_id: Some(task_id.clone()),
                attempt_id: Some(attempt_id.clone()),
                child_session_id: Some(session.id.clone()),
                gate_id: None,
                delivery_id: None,
                approval_id: Some(approval.id.clone()),
                review_id: None,
                title: if kind == "business_question" { "业务提问待作答".into() } else { "工具审批待处理".into() },
                summary: truncate_chars(&question.unwrap_or_else(|| approval_summary(approval)), 240),
                project_path: o.project_path.clone(),
                updated_at: session.updated_at,
                deep_link: InboxDeepLink {
                    session_id: session.id.clone(),
                    task_id: Some(task_id.clone()),
                    attempt_id: Some(attempt_id.clone()),
                    focus: Some("approval".into()),
                    gate_id: None,
                    delivery_id: None,
                },
                receipt: None,
            });
        }
    }
    // 已处理的审批/提问从持久回执重建已解决条目。
    for o in &orchestrations {
        for receipt in &o.inbox_receipts {
            if !matches!(receipt.kind.as_str(), "tool_approval" | "business_question") {
                continue;
            }
            if seen_receipt_items.contains(&receipt.item_id) {
                continue;
            }
            seen_receipt_items.insert(receipt.item_id.clone());
            let child_session_id = receipt.child_session_id.clone();
            items.push(InboxItem {
                id: receipt.item_id.clone(),
                kind: receipt.kind.clone(),
                status: "resolved".into(),
                revision: o.revision,
                orchestration_id: Some(o.id.clone()),
                parent_session_id: Some(o.parent_session_id.clone()),
                task_id: receipt.task_id.clone(),
                attempt_id: receipt.attempt_id.clone(),
                child_session_id: child_session_id.clone(),
                gate_id: None,
                delivery_id: receipt.delivery_id.clone(),
                approval_id: receipt.effect_ref.as_ref().and_then(|e| e.strip_prefix("approval:")).map(str::to_string),
                review_id: None,
                title: if receipt.kind == "business_question" { "业务提问已作答".into() } else { "工具审批已处理".into() },
                summary: format!("处理决定：{}", receipt.decision),
                project_path: o.project_path.clone(),
                updated_at: receipt.resolved_at,
                deep_link: InboxDeepLink {
                    session_id: child_session_id.unwrap_or_else(|| o.parent_session_id.clone()),
                    task_id: receipt.task_id.clone(),
                    attempt_id: receipt.attempt_id.clone(),
                    focus: Some("approval".into()),
                    gate_id: receipt.gate_id.clone(),
                    delivery_id: receipt.delivery_id.clone(),
                },
                receipt: Some(receipt.clone()),
            });
        }
    }

    // 过滤与排序。
    items.retain(|item| {
        if let Some(filter) = project_filter.as_deref() {
            if PathService::normalize_child_process_path_str(&item.project_path) != filter {
                return false;
            }
        }
        if let Some(status) = status_filter.as_deref() {
            if item.status != status { return false; }
        }
        true
    });
    receipts.sort_by_key(|r| std::cmp::Reverse(r.resolved_at));
    items.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
    total_revision = total_revision.saturating_add(receipts.len() as u64);
    Ok(InboxSnapshot { revision: total_revision, items, receipts })
}
