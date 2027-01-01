use super::*;

thread_local! {
    static DEFER_FLUSH_DEPTH: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// 对账等批量流程期间延后 outbox 投递，由调用方结束时统一尝试一次。
pub(crate) fn flush_deferred() -> bool {
    DEFER_FLUSH_DEPTH.with(|depth| depth.get() > 0)
}

pub(crate) struct FlushDeferGuard;
impl FlushDeferGuard {
    pub(crate) fn new() -> Self {
        DEFER_FLUSH_DEPTH.with(|depth| depth.set(depth.get().saturating_add(1)));
        Self
    }
}
impl Drop for FlushDeferGuard {
    fn drop(&mut self) {
        DEFER_FLUSH_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

#[cfg(test)]
thread_local! {
    static TEST_WAKE_FAIL_REMAINING: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static TEST_WAKE_DELIVERED_KEYS: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());
}

/// 测试故障注入：随后 N 次父会话唤醒投递模拟失败（父会话暂不可投递）。
#[cfg(test)]
pub(crate) fn test_fail_next_wake_sends(count: usize) {
    TEST_WAKE_FAIL_REMAINING.with(|remaining| remaining.set(count));
}

#[cfg(test)]
pub(crate) fn test_take_wake_delivered_keys() -> Vec<String> {
    TEST_WAKE_DELIVERED_KEYS.with(|keys| std::mem::take(&mut *keys.borrow_mut()))
}

#[cfg(test)]
pub(crate) fn test_reset_wake_hooks() {
    TEST_WAKE_FAIL_REMAINING.with(|remaining| remaining.set(0));
    TEST_WAKE_DELIVERED_KEYS.with(|keys| keys.borrow_mut().clear());
}

/// 持久化待送达唤醒意图：同一 `key` 只入队一次（幂等）。
pub(crate) fn enqueue_wake(
    o: &mut Orchestration,
    key: &str,
    kind: &str,
    text: String,
    gate_id: Option<String>,
    task_id: Option<String>,
    receipt_id: Option<String>,
) -> bool {
    if o.outbox.iter().any(|item| item.key == key) {
        return false;
    }
    let now = now_ms();
    o.outbox.push(WakeOutboxItem {
        id: new_id("wake"),
        key: key.to_string(),
        kind: kind.to_string(),
        parent_session_id: o.parent_session_id.clone(),
        text,
        created_at: now,
        attempts: 0,
        delivered_at: None,
        next_attempt_at: None,
        last_error: None,
        request_id: deterministic_uuid(&format!("orch-wake:{}:{}", o.id, key)),
        gate_id,
        task_id,
        receipt_id,
    });
    // 有界：保留最近 200 条已送达记录，避免文件无限膨胀。
    if o.outbox.len() > 256 {
        let delivered = o.outbox.iter().filter(|i| i.delivered_at.is_some()).count();
        if delivered > 200 {
            let mut to_remove = delivered - 200;
            o.outbox.retain(|item| {
                if to_remove > 0 && item.delivered_at.is_some() {
                    to_remove -= 1;
                    false
                } else {
                    true
                }
            });
        }
    }
    true
}

/// 失败退避：500ms 起步指数增长，上限 60s（持久化，避免重启后归零空转）。
fn retry_backoff_ms(attempts: u32) -> i64 {
    let exponent = attempts.saturating_sub(1).min(7);
    500i64.saturating_mul(1i64 << exponent).min(60_000)
}

/// 是否存在已到期可投递的 outbox 项（用于按需触发恢复，不轮询）。
pub(crate) fn has_due_outbox(o: &Orchestration, now: i64) -> bool {
    o.outbox.iter().any(|item| {
        item.delivered_at.is_none() && item.next_attempt_at.map_or(true, |at| at <= now)
    })
}

/// 投递 outbox 中尚未送达的唤醒：同 requestId 重放由会话 send 幂等去重。
/// 失败保留意图并按指数退避重试；`force` 用于重启/显式对账时立即恢复一次（仍受每次调用尝试一次约束）。
/// 每次调用对每条待投递项最多尝试一次，不循环空转。
pub(crate) fn flush_outbox(owner: &str, orch_id: &str, force: bool) {
    let Ok(snapshot) = store::snapshot(owner, orch_id) else { return };
    let now = now_ms();
    let pending: Vec<WakeOutboxItem> = snapshot.outbox.iter()
        .filter(|item| item.delivered_at.is_none()
            && (force || item.next_attempt_at.map_or(true, |at| at <= now)))
        .cloned().collect();
    if pending.is_empty() {
        return;
    }
    // 优先使用编排聚合持久化的冻结目标；仅旧快照缺失 main_target 时回退读取父会话当前配置。
    let context = if !snapshot.main_target.agent.trim().is_empty() {
        AiDelegationContext {
            main_target: snapshot.main_target.clone(),
            requested_targets: snapshot.requested_targets.clone(),
            original_request: snapshot.original_request.clone(),
            predecessor_session_ids: Vec::new(),
            predecessor_worktrees: HashMap::new(),
        }
    } else {
        match parent_context(&snapshot.parent_session_id, owner) {
            Ok(context) => context,
            Err(_) => {
                let failed_at = now_ms();
                let _ = store::mutate(owner, orch_id, |o| {
                    let mut changed = false;
                    for item in o.outbox.iter_mut() {
                        if item.delivered_at.is_none() && pending.iter().any(|p| p.id == item.id) {
                            item.attempts = item.attempts.saturating_add(1);
                            item.next_attempt_at = Some(failed_at + retry_backoff_ms(item.attempts));
                            item.last_error = Some("父会话暂不可用".into());
                            changed = true;
                        }
                    }
                    Ok(((), changed))
                });
                return;
            }
        }
    };
    for item in &pending {
        #[cfg(test)]
        let simulated_fail = TEST_WAKE_FAIL_REMAINING.with(|remaining| {
            let left = remaining.get();
            if left > 0 {
                remaining.set(left - 1);
                true
            } else {
                false
            }
        });
        #[cfg(not(test))]
        let simulated_fail = false;
        let result = if simulated_fail {
            Err("模拟父会话暂不可投递".to_string())
        } else {
            ai_chat_service::send_orchestration_wake(
                owner,
                &item.parent_session_id,
                &item.request_id,
                item.text.clone(),
                context.clone(),
            )
        };
        #[cfg(test)]
        if result.is_ok() {
            TEST_WAKE_DELIVERED_KEYS.with(|keys| keys.borrow_mut().push(item.key.clone()));
        }
        let now = now_ms();
        let error_text = result.as_ref().err().map(|e| truncate_chars(e, 200));
        let ok = error_text.is_none();
        let _ = store::mutate(owner, orch_id, |o| {
            if let Some(stored) = o.outbox.iter_mut().find(|i| i.id == item.id) {
                stored.attempts = stored.attempts.saturating_add(1);
                if ok {
                    if stored.delivered_at.is_none() {
                        stored.delivered_at = Some(now);
                    }
                    stored.next_attempt_at = None;
                    stored.last_error = None;
                } else {
                    stored.next_attempt_at = Some(now + retry_backoff_ms(stored.attempts));
                    stored.last_error = error_text.clone();
                }
                return Ok(((), true));
            }
            Ok(((), false))
        });
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>()) }
}

/// 通过既有通知通道广播编排事件（不替代 `/api/notifications/decisions` 语义）。
/// 调用方必须提供真实 owner 与编排/会话/任务/尝试/门标识；项目路径从持久编排读取，缺失时事件不被 Web/App 接收。
pub(crate) struct OrchestrationNotice<'a> {
    pub owner: &'a str,
    pub orchestration_id: &'a str,
    pub kind: &'a str,
    pub title: &'a str,
    pub summary: &'a str,
    pub parent_session_id: Option<&'a str>,
    pub child_session_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub attempt_id: Option<&'a str>,
    pub gate_id: Option<&'a str>,
    pub delivery_id: Option<&'a str>,
    pub receipt_id: Option<&'a str>,
    pub focus: Option<&'a str>,
}

pub(crate) fn publish_orchestration_event(notice: OrchestrationNotice<'_>) {
    let project_path = store::snapshot(notice.owner, notice.orchestration_id)
        .ok()
        .map(|o| o.project_path)
        .filter(|p| !p.trim().is_empty());
    let session_id = notice.child_session_id.or(notice.parent_session_id).map(str::to_string);
    crate::services::app_notification_service::AppNotificationService::publish_orchestration_event(
        notice.owner,
        project_path,
        session_id,
        notice.kind,
        notice.title,
        notice.summary,
        notice.orchestration_id,
        notice.parent_session_id.map(str::to_string),
        notice.child_session_id.map(str::to_string),
        notice.task_id.map(str::to_string),
        notice.attempt_id.map(str::to_string),
        notice.gate_id.map(str::to_string),
        notice.delivery_id.map(str::to_string),
        notice.receipt_id.map(str::to_string),
        notice.focus.map(str::to_string),
    );
}
