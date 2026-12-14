#[test]
fn unsubscribe_releases_only_the_named_handle_and_is_idempotent() {
    let terminal_id = format!("relay-lease-{}", uuid::Uuid::new_v4());
    let first = uuid::Uuid::new_v4().to_string();
    let second = uuid::Uuid::new_v4().to_string();
    seed_lease(&terminal_id, &first, false);
    seed_lease(&terminal_id, &second, false);
    unsubscribe(&terminal_id, &first);
    unsubscribe(&terminal_id, &first); // 重复释放幂等
    let current = lock_state();
    let handle = current.watchers.get(&terminal_id).unwrap();
    assert!(!handle.leases.contains_key(&first));
    assert!(handle.leases.contains_key(&second), "不得误删其他租约");
    drop(current);
    unsubscribe(&terminal_id, &second);
    assert!(lock_state().watchers.get(&terminal_id).is_none_or(|handle| handle.leases.is_empty()));
    lock_state().watchers.remove(&terminal_id);
}

#[test]
fn heartbeat_renews_only_same_actor_event_leases() {
    let terminal_id = format!("relay-heartbeat-{}", uuid::Uuid::new_v4());
    let subscription = uuid::Uuid::new_v4().to_string();
    seed_lease(&terminal_id, &subscription, false);
    // Pc 续不上 Web 的租约。
    let alive = heartbeat(TerminalActor::Pc, &[HeartbeatLease { terminal_id: terminal_id.clone(), subscription_id: subscription.clone() }]);
    assert!(alive.is_empty());
    // Web 本人续租成功且返回存活。
    let alive = heartbeat(TerminalActor::Web, &[HeartbeatLease { terminal_id: terminal_id.clone(), subscription_id: subscription.clone() }]);
    assert_eq!(alive.len(), 1);
    // 不存在的句柄不复活。
    let alive = heartbeat(TerminalActor::Web, &[HeartbeatLease { terminal_id: terminal_id.clone(), subscription_id: "missing-handle-000".to_string() }]);
    assert!(alive.is_empty());
    lock_state().watchers.remove(&terminal_id);
}

#[tokio::test]
async fn terminal_close_pushes_error_frame_and_clears_state() {
    let terminal_id = format!("relay-close-{}", uuid::Uuid::new_v4());
    let subscription = uuid::Uuid::new_v4().to_string();
    let mut receiver = seed_lease(&terminal_id, &subscription, true).expect("WS 租约应有接收端");
    on_terminal_closed(None, &terminal_id);
    let frame = receiver.recv().await.expect("应收到 terminal_closed 错误帧");
    assert_eq!(frame.r#type, "error");
    assert_eq!(frame.code.as_deref(), Some("terminal_closed"));
    // 状态全部清理。
    let current = lock_state();
    assert!(!current.watchers.contains_key(&terminal_id));
    assert!(!current.mirrors.contains_key(&terminal_id));
}

// ── 桌面 / Web 错误适配：错误码与业务字段保留，不统一降级 ──

#[test]
fn relay_error_codes_and_business_fields_survive_both_adapters() {
    let conflict = RelayError::Conflict {
        message: "有待确认的决策".to_string(),
        decision_id: Some("d-1".to_string()),
        reply_blocked_reason: None,
    };
    assert_eq!(conflict.code(), "conflict");
    assert_eq!(conflict.decision_id().as_deref(), Some("d-1"));
    let rate = RelayError::TooManyRequests { message: "太快".to_string(), retry_after_secs: 3 };
    assert_eq!(rate.code(), "too_many_requests");
    assert_eq!(rate.retry_after_secs(), Some(3));
    assert_eq!(RelayError::NotFound("终端不存在或已关闭".to_string()).code(), "not_found");
    assert_eq!(RelayError::Forbidden("无权".to_string()).code(), "forbidden");
    assert_eq!(RelayError::BadRequest("参数".to_string()).code(), "bad_request");
}

// ── 双身份：canReply 的授权原因可区分（权限矩阵本身见 models::terminal_access 测试） ──

#[test]
fn can_reply_reports_actionable_denied_reason() {
    let (allowed, reason) = evaluate_can_reply(true, None, "running", Some(now_ms()), 0, now_ms());
    assert!(allowed);
    assert!(reason.is_none());
    let (allowed, reason) = evaluate_can_reply(false, Some("该终端由桌面端创建，Web 端当前无权输入。".to_string()), "running", None, 0, now_ms());
    assert!(!allowed);
    assert!(reason.as_ref().is_some_and(|reason| reason.contains("共享终端会话") || reason.contains("无权")));
    let (allowed, reason) = evaluate_can_reply(true, None, "running", Some(now_ms()), 2, now_ms());
    assert!(!allowed);
    assert!(reason.unwrap().contains("待确认"));
}

#[test]
fn claude_turn_end_reverse_scan_matches_edge_cases() {
    let ts = "2026-11-21T04:00:00Z";
    let turn_duration = format!(
        "{{\"type\":\"system\",\"subtype\":\"turn_duration\",\"timestamp\":\"{ts}\"}}"
    );
    let user_msg = format!(
        "{{\"type\":\"user\",\"timestamp\":\"{ts}\",\"message\":{{\"content\":\"hi\"}}}}"
    );
    let interrupted = format!(
        "{{\"type\":\"user\",\"timestamp\":\"{ts}\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"[Request interrupted by user]\"}}]}}}}"
    );
    let sidechain_turn_duration = format!(
        "{{\"type\":\"system\",\"subtype\":\"turn_duration\",\"isSidechain\":true,\"timestamp\":\"{ts}\"}}"
    );

    // 正常完成：assistant 后跟 turn_duration
    let normal = format!("{user_msg}\n{{\"type\":\"assistant\",\"timestamp\":\"{ts}\",\"message\":{{\"content\":\"ok\"}}}}\n{turn_duration}\n");
    assert!(matches!(claude_turn_end(&normal), Some(ClaudeTurnEnd::Completed(_))));

    // 中断后即使 CLI 随后写入 turn_duration，也不得把中断改写成 Completed
    let interrupt_then_duration = format!("{user_msg}\n{interrupted}\n{turn_duration}\n");
    assert!(matches!(claude_turn_end(&interrupt_then_duration), Some(ClaudeTurnEnd::Interrupted(_))));

    // 中断后开启新轮次且新轮次尚未结束 -> None
    let new_turn_after_interrupt = format!("{user_msg}\n{interrupted}\n{user_msg}\n");
    assert_eq!(claude_turn_end(&new_turn_after_interrupt), None);

    // sidechain 的 turn_duration 忽略
    let sidechain_only = format!("{user_msg}\n{sidechain_turn_duration}\n");
    assert_eq!(claude_turn_end(&sidechain_only), None);
}

#[test]
fn reply_ledger_ignores_expired_entries_without_prune() {
    let mut ledger = ReplyLedger::default();
    let key = RequestKey {
        actor_web: false,
        terminal_id: "term-ttl".to_string(),
        request_id: "req-12345678".to_string(),
    };
    ledger.entries.insert(
        key.clone(),
        LedgerEntry {
            normalized_text: "hello".to_string(),
            status: LedgerStatus::Unknown,
            at: Instant::now() - REPLY_FAILURE_TTL - Duration::from_secs(1),
        },
    );
    assert!(matches!(ledger.check(&key, "hello"), LedgerCheck::Fresh));
    assert!(ledger.status_of(&key).is_none());
}
