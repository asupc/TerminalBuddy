/// 提交不可用状态。进入不可用不提升代次（恢复时 +1）；重复的相同原因不再发帧。
fn commit_unavailable(
    terminal_id: &str,
    record: &AgentSessionRecord,
    existing: Option<&MirrorEntry>,
    reason: &str,
) -> PollContent {
    let already_unavailable = existing.is_some_and(|entry| {
        !entry.available && entry.reason.as_deref() == Some(reason) && entry.provider == record.provider && entry.session_id == record.session_id
    });
    let revision = existing
        .filter(|entry| entry.provider == record.provider && entry.session_id == record.session_id)
        .map(|entry| entry.revision)
        .unwrap_or_else(|| existing.map(|entry| entry.revision.wrapping_add(1)).unwrap_or(1));
    // 只有身份相同才允许沿用旧条目的转录路径；换绑后进入不可用时保留旧路径
    // 会让同身份分支把旧会话的内容当成新会话的镜像（且 stamp 不再变化、永不自愈）。
    let same_identity = existing
        .is_some_and(|entry| entry.provider == record.provider && entry.session_id == record.session_id);
    let entry = MirrorEntry {
        provider: record.provider.clone(),
        session_id: record.session_id.clone(),
        path: if same_identity { existing.and_then(|entry| entry.path.clone()) } else { None },
        revision,
        available: false,
        reason: Some(reason.to_string()),
        messages: Arc::new(Vec::new()),
        total: 0,
        truncated: false,
        file_stamp: None,
        turn_end: None,
        last_access: Instant::now(),
    };
    let result = if already_unavailable { PollContent::None } else { PollContent::Unavailable { reason: reason.to_string() } };
    // observed 取 poll 起点的身份：换绑后进入不可用时，起点身份 != 新身份是合法路径。
    let observed = existing.map(|old| old.identity());
    commit_entry(terminal_id, entry, result, observed)
}

// ───────────────────────── 会话元数据 ─────────────────────────

fn pending_decision_ids(terminal_id: &str) -> Vec<String> {
    crate::services::ClaudeHookService::list_pending_decisions()
        .into_iter()
        .filter(|decision| decision.terminal_id == terminal_id)
        .map(|decision| decision.decision_id)
        .collect()
}

fn file_mtime_ms(path: Option<&std::path::Path>) -> Option<i64> {
    let metadata = std::fs::metadata(path?).ok();
    metadata?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|value| value.as_millis() as i64)
}

/// lastActivityAt = max(转录文件 mtime, phaseAt)，都取不到为 None。
/// 不用 AgentSessionRecord.updated_at——它恒为读取时刻，没有信息量。
fn last_activity_ms(path: Option<&std::path::Path>, phase_at: Option<i64>) -> Option<i64> {
    match (file_mtime_ms(path), phase_at) {
        (Some(mtime), Some(at)) => Some(mtime.max(at)),
        (value, None) | (None, value) => value,
    }
}

/// 从转录补齐正常结束 / 用户中断事件，电脑和手机沿用同一状态通道。
fn reconcile_transcript_end(
    app: &AppHandle, info: &crate::models::web_api::TerminalInfo, record: &AgentSessionRecord,
) {
    if record.provider != "claude" { return; }
    if terminal_task_service::current_binding(&info.id) != Some((record.provider.clone(), record.session_id.clone())) {
        return;
    }
    let decision_prefix = format!("{}:", record.session_id);
    let pending = super::ClaudeHookService::list_pending_decisions().into_iter()
        .filter(|decision| decision.terminal_id == info.id && decision.decision_id.starts_with(&decision_prefix))
        .collect::<Vec<_>>();
    let key = PhaseKey {
        terminal_id: info.id.clone(), provider: record.provider.clone(), session_id: record.session_id.clone(),
    };
    let (end, occurred_at, summary) = {
        let mut current = lock_state();
        let Some(entry) = current.mirrors.get(&info.id)
            .filter(|entry| entry.available && entry.provider == record.provider && entry.session_id == record.session_id)
        else { return; };
        let Some(end) = entry.turn_end else { return; };
        // 中断前的决策已失效；正常完成仍须等待当前决策处理完毕。
        if pending.iter().any(|decision| end.phase() != "idle" || decision.occurred_at >= end.at()) { return; }
        let summary = if matches!(end, ClaudeTurnEnd::Interrupted(_)) {
            Some("用户已中断，等待输入".to_string())
        } else {
            entry.messages.iter().rev()
                .find(|message| message.role == "assistant" && !message.text.trim().is_empty())
                .map(|message| super::codex_transcript::excerpt(&message.text, 220))
        };
        if !current.phases.settle_from_transcript(&key, end) { return; }
        (end, current.phases.entries[&key].occurred_at, summary)
    };
    for decision in pending {
        super::ClaudeHookService::expire_decision(&decision.decision_id);
        let _ = app.emit(
            "claude-hook-decision-expired",
            serde_json::json!({
                "decisionId": decision.decision_id,
                "terminalId": info.id,
                "occurredAt": occurred_at,
            }),
        );
        crate::services::AppNotificationService::publish_resolved(
            &info.id,
            info.profile_name.clone(),
            &decision.decision_id,
        );
    }
    let event = crate::services::ClaudeHookTerminalEvent {
        event_id: uuid::Uuid::new_v4().to_string(), terminal_id: info.id.clone(),
        session_id: record.session_id.clone(),
        event_name: if matches!(end, ClaudeTurnEnd::Interrupted(_)) { "TranscriptTurnInterrupted" } else { "TranscriptTurnComplete" }.to_string(),
        phase: end.phase().to_string(), occurred_at, provider: Some(record.provider.clone()),
        notification_type: None, title: None, message: None, task_title: None, summary,
    };
    eprintln!("[TerminalActivity] 从转录补齐回合结束 terminal={} session={} phase={} occurred_at={}",
        info.id, record.session_id, event.phase, event.occurred_at);
    let _ = app.emit("claude-hook-terminal-event", event.clone());
    crate::services::AppNotificationService::publish_terminal_result(&event, info.profile_name.clone());
}

/// 不依赖用户打开聊天接力页：Hook 进入活动态后每秒检查一次转录，文件未变化时复用镜像缓存。
/// 同一终端只启动一个监测任务，始终跟随当前绑定，回合结束或终端关闭后自动停止。
pub(crate) fn monitor_claude_activity(app: &AppHandle, terminal_id: &str) {
    if !lock_state().activity_monitors.insert(terminal_id.to_string()) { return; }
    let app = app.clone();
    let terminal_id = terminal_id.to_string();
    crate::runtime::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(WATCH_TICK).await;
            let poll_app = app.clone();
            let poll_id = terminal_id.clone();
            let result = crate::runtime::async_runtime::spawn_blocking(move || {
                let record = terminal_task_service::session_bindings().remove(&poll_id);
                let info = find_terminal_info(&poll_app, &poll_id);
                {
                    let mut current = lock_state();
                    let active = record.as_ref().filter(|record| record.provider == "claude")
                        .and_then(|record| current.phases.current(&poll_id, &record.provider, &record.session_id))
                        .is_some_and(|(phase, _)| matches!(phase.as_str(), "running" | "attention"));
                    if info.is_none() || !active {
                        current.activity_monitors.remove(&poll_id);
                        return false;
                    }
                }
                if let (Some(record), Some(info)) = (record, info) {
                    let scan = ScanData {
                        summaries: HashMap::new(), bindings: HashMap::from([(poll_id.clone(), record.clone())]),
                    };
                    let content = poll_mirror(&poll_id, &scan);
                    reconcile_transcript_end(&poll_app, &info, &record);
                    if lock_state().watchers.contains_key(&poll_id) {
                        // 有聊天订阅时沿用完整发现链的摘要，避免活动监测发出缺失标题的状态帧。
                        let delivery_scan = relay_scan(&poll_app);
                        deliver_poll_result(&poll_app, &poll_id, &delivery_scan, &content);
                    }
                }
                true
            }).await;
            match result {
                Ok(true) => {}
                Ok(false) => break,
                Err(_) => {
                    lock_state().activity_monitors.remove(&terminal_id);
                    break;
                }
            }
        }
    });
}

/// 组装某个终端的会话元数据。`info` 由调用方按可见性过滤后传入。
/// 返回 None 表示该终端当前没有可接力的 Agent 绑定；Some 附带镜像缓存条目。
fn build_session_meta_with_mirror(
    app: &AppHandle,
    info: &crate::models::web_api::TerminalInfo,
    scan: &ScanData,
    actor: TerminalActor,
    include_mirror: bool,
) -> Option<(TerminalAgentSession, Option<MirrorEntry>)> {
    let record = scan.bindings.get(&info.id)?;
    if !is_relay_provider(&record.provider) {
        return None;
    }
    reconcile_transcript_end(app, info, record);
    let summary = scan.summaries.get(&info.id);
    let (entry, phase, phase_at, revision, mirror, mirror_path) = {
        let current = lock_state();
        let entry_ref = current.mirrors.get(&info.id);
        let (phase, phase_at) = current
            .phases
            .current(&info.id, &record.provider, &record.session_id)
            .map(|(phase, at)| (phase, Some(at)))
            .unwrap_or_else(|| inferred_phase(entry_ref));
        let revision = entry_ref.map_or(1, |entry| entry.revision);
        let mirror = entry_ref
            .map(|entry| MirrorStatus { available: entry.available, reason: entry.reason.clone() })
            .unwrap_or(MirrorStatus { available: true, reason: None });
        let mirror_path = entry_ref.and_then(|entry| entry.path.clone());
        let cloned_entry = if include_mirror { entry_ref.cloned() } else { None };
        (cloned_entry, phase, phase_at, revision, mirror, mirror_path)
    };
    let pending = pending_decision_ids(&info.id);
    let authorize = app
        .state::<TerminalService>()
        .authorize(&info.id, actor, TerminalAction::Input);
    let (input_allowed, denied_message) = match authorize {
        Ok(()) => (true, None),
        Err(error) => (false, Some(error.to_string())),
    };
    let (can_reply, reply_blocked_reason) = evaluate_can_reply(
        input_allowed,
        denied_message,
        &phase,
        phase_at,
        pending.len(),
        now_ms(),
    );
    // 尚未打开过镜像的会话也有发现链定位的转录路径，列表据此取得真实活动时间。
    let transcript_path = mirror_path
        .or_else(|| record.session_file.as_ref().map(std::path::PathBuf::from));
    let session = TerminalAgentSession {
        terminal_id: info.id.clone(),
        profile_name: info.profile_name.clone(),
        terminal_type: info.terminal_type.clone(),
        directory: info.directory.clone().or_else(|| record.cwd.clone()),
        provider: record.provider.clone(),
        session_id: record.session_id.clone(),
        title: summary.map(|summary| summary.summary.clone()),
        model: summary.and_then(|summary| summary.model.clone()),
        phase,
        phase_at,
        last_activity_at: last_activity_ms(transcript_path.as_deref(), phase_at),
        pending_decision_id: pending.first().cloned(),
        pending_decision_count: pending.len(),
        can_reply,
        reply_blocked_reason,
        revision,
        mirror,
    };
    Some((session, entry))
}

fn build_session_meta(
    app: &AppHandle,
    info: &crate::models::web_api::TerminalInfo,
    scan: &ScanData,
    actor: TerminalActor,
) -> Option<(TerminalAgentSession, Option<MirrorEntry>)> {
    build_session_meta_with_mirror(app, info, scan, actor, true)
}

fn build_session_meta_only(
    app: &AppHandle,
    info: &crate::models::web_api::TerminalInfo,
    scan: &ScanData,
    actor: TerminalActor,
) -> Option<TerminalAgentSession> {
    build_session_meta_with_mirror(app, info, scan, actor, false).map(|(session, _)| session)
}

fn find_terminal_info(app: &AppHandle, terminal_id: &str) -> Option<crate::models::web_api::TerminalInfo> {
    app.state::<TerminalService>()
        .list_terminals_info()
        .into_iter()
        .find(|info| info.id == terminal_id)
}

// ───────────────────────── 用例：列表与消息页 ─────────────────────────

/// 可接力的终端会话列表。发现链：可见终端 → PID → summaries → 绑定。
pub async fn sessions_for(app: &AppHandle, actor: TerminalActor) -> Vec<TerminalAgentSession> {
    let app = app.clone();
    let result = crate::runtime::async_runtime::spawn_blocking(move || {
        let scan = relay_scan(&app);
        let service = app.state::<TerminalService>();
        let sessions = service
            .list_terminals_info_for(actor)
            .into_iter()
            .filter_map(|info| build_session_meta_only(&app, &info, &scan, actor))
            .collect::<Vec<_>>();
        // 列表请求也会路过镜像缓存：顺带做无人访问条目的回收
        //（watcher 停止后只剩这条路径能清理这些终端的镜像）。
        housekeeping();
        sessions
    })
    .await;
    result.unwrap_or_default()
}

/// 消息页：不带 afterSeq 为首屏尾页；带 afterSeq 为限界增量或 reset 尾页。
pub async fn page_for(
    app: &AppHandle,
    actor: TerminalActor,
    terminal_id: &str,
    after_seq: Option<i64>,
    revision: Option<u64>,
    limit: Option<usize>,
) -> Result<TerminalAgentPage, RelayError> {
    if !valid_terminal_id(terminal_id) {
        return Err(RelayError::BadRequest("终端标识符无效".to_string()));
    }
    let limit = limit.unwrap_or(DEFAULT_PAGE_LIMIT);
    if !(1..=MAX_PAGE_LIMIT).contains(&limit) {
        return Err(RelayError::BadRequest(format!("limit 必须在 1..={MAX_PAGE_LIMIT} 之间")));
    }
    if let Some(after) = after_seq {
        if after < MIN_AFTER_SEQ {
            return Err(RelayError::BadRequest("afterSeq 必须是不小于 -1 的整数".to_string()));
        }
    }
    app.state::<TerminalService>()
        .authorize(terminal_id, actor, TerminalAction::View)
        .map_err(access_error)?;
    let terminal_id = terminal_id.to_string();
    let app = app.clone();
    crate::runtime::async_runtime::spawn_blocking(move || {
        let scan = relay_scan(&app);
        // page 请求也驱动一次镜像构建/刷新（首屏不依赖 watcher）；有订阅者时
        // 提交的新内容立即下发（提交即交付），不依赖下一次 watcher tick。
        let content = poll_mirror(&terminal_id, &scan);
        if !matches!(content, PollContent::None)
            && lock_state().watchers.contains_key(&terminal_id)
        {
            deliver_poll_result(&app, &terminal_id, &scan, &content);
        }
        let Some(info) = find_terminal_info(&app, &terminal_id) else {
            return Err(RelayError::NotFound("终端不存在或已关闭".to_string()));
        };
        let Some((session, entry)) = build_session_meta(&app, &info, &scan, actor) else {
            return Err(RelayError::NotFound("该终端没有正在运行的 Agent".to_string()));
        };
        let current_revision = entry.as_ref().map_or(1, |entry| entry.revision);
        let (source, total, truncated): (&[SessionReplayMessage], i64, bool) = match entry.as_ref() {
            Some(entry) => (&entry.messages, entry.total, entry.truncated),
            None => (&[], 0, false),
        };
        let (core, reset_required) = match after_seq {
            None => (TailCore::tail_slice(source, total, truncated, current_revision, limit), false),
            Some(after) => {
                if incremental_requires_reset_slice(source, truncated, current_revision, after, revision) {
                    (TailCore::tail_slice(source, total, truncated, current_revision, RETAIN_TAIL), true)
                } else {
                    (TailCore::incremental_slice(source, total, truncated, current_revision, after, limit), false)
                }
            }
        };
        Ok(TerminalAgentPage {
            session,
            messages: core.messages,
            cursor: core.cursor,
            total: core.total,
            truncated: core.truncated,
            has_more: core.has_more,
            next_cursor: core.next_cursor,
            oldest_retained_seq: core.oldest_retained_seq,
            reset_required,
        })
    })
    .await
    .map_err(|error| RelayError::Internal(error.to_string()))?
}

// ───────────────────────── 用例：订阅（WS 直发租约） ─────────────────────────

/// `terminal_agent_subscribe` / WS 握手共用。
/// socket=true 时返回接收端（Android / 浏览器直连 WS）；socket=false 是事件租约
/// （桌面 React / 浏览器事件通道，帧经 `AGENT_UPDATE_EVENT` 推送）。
pub async fn subscribe(
    app: &AppHandle,
    actor: TerminalActor,
    terminal_id: &str,
    socket: bool,
) -> Result<(SubscribeOutcome, Option<tokio::sync::mpsc::Receiver<TerminalAgentFrame>>), RelayError> {
    if !valid_terminal_id(terminal_id) {
        return Err(RelayError::BadRequest("终端标识符无效".to_string()));
    }
    app.state::<TerminalService>()
        .authorize(terminal_id, actor, TerminalAction::View)
        .map_err(access_error)?;
    let terminal_id = terminal_id.to_string();
    let app = app.clone();
    let app_for_task = app.clone();
    let terminal_for_task = terminal_id.clone();
    let prepared = crate::runtime::async_runtime::spawn_blocking(move || {
        let app = &app_for_task;
        let terminal_id = &terminal_for_task;
        let scan = relay_scan(app);
        let has_agent = scan
            .bindings
            .get(terminal_id)
            .is_some_and(|record| is_relay_provider(&record.provider));
        if !has_agent {
            return Err(RelayError::NotFound("该终端没有正在运行的 Agent".to_string()));
        }
        let Some(info) = find_terminal_info(app, terminal_id) else {
            return Err(RelayError::NotFound("终端不存在或已关闭".to_string()));
        };
        let subscription_id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = if socket {
            let pair = tokio::sync::mpsc::channel(OUTBOUND_QUEUE);
            (Some(pair.0), Some(pair.1))
        } else {
            // 事件通道：帧经 Emitter 广播，不占用每租约出站队列。
            (None, None)
        };
        // 先注册租约、再 poll：首帧从最新已提交状态构建，poll 之后提交的任何
        // 内容都会经 deliver 到达本租约，不存在「快照与注册之间」的漏帧窗口。
        {
            let mut spawn_watcher = false;
            let mut current = lock_state();
            if !current.watchers.contains_key(terminal_id) {
                current.watchers.insert(
                    terminal_id.clone(),
                    WatcherHandle { leases: HashMap::new(), last_meta: HashMap::new(), linger_since: None },
                );
                spawn_watcher = true;
            }
            if let Some(handle) = current.watchers.get_mut(terminal_id) {
                handle.leases.insert(
                    subscription_id.clone(),
                    Lease {
                        actor,
                        kind: if socket { "socket" } else { "event" },
                        sender,
                        expires: if socket { None } else { Some(Instant::now() + LEASE_TTL) },
                    },
                );
            }
            drop(current);
            if spawn_watcher {
                crate::runtime::async_runtime::spawn(run_watcher(app.clone(), terminal_id.clone()));
            }
        }
        poll_and_deliver(app, terminal_id);
        let Some((session, entry)) = build_session_meta(app, &info, &scan, actor) else {
            // 绑定在注册后消失（极端窗口）：回收刚注册的租约再报错。
            let mut current = lock_state();
            if let Some(handle) = current.watchers.get_mut(terminal_id) {
                handle.leases.remove(&subscription_id);
            }
            return Err(RelayError::NotFound("该终端没有正在运行的 Agent".to_string()));
        };
        let initial = if session.mirror.available {
            let revision = entry.as_ref().map_or(1, |entry| entry.revision);
            let (source, total, truncated): (&[SessionReplayMessage], i64, bool) = match entry.as_ref() {
                Some(entry) => (&entry.messages, entry.total, entry.truncated),
                None => (&[], 0, false),
            };
            let core = TailCore::tail_slice(source, total, truncated, revision, RETAIN_TAIL);
            TerminalAgentFrame::content("mirror", terminal_id, session, &core)
        } else {
            TerminalAgentFrame::unavailable(terminal_id, session)
        };
        Ok((
            SubscribeOutcome { subscription_id, initial_frame: initial },
            receiver,
        ))
    })
    .await
    .map_err(|error| RelayError::Internal(error.to_string()))?;
    prepared
}

/// 释放指定租约；重复释放幂等。
pub fn unsubscribe(terminal_id: &str, subscription_id: &str) {
    if !valid_terminal_id(terminal_id) || !valid_request_id(subscription_id) {
        return;
    }
    let mut current = lock_state();
    if let Some(handle) = current.watchers.get_mut(terminal_id) {
        handle.leases.remove(subscription_id);
    }
}

/// 事件租约续租：只续本人身份的租约，返回仍然存活的子集。
/// 心跳失败或 alive 不含当前句柄时，客户端应退订旧句柄再重新 subscribe。
pub fn heartbeat(actor: TerminalActor, leases: &[HeartbeatLease]) -> Vec<HeartbeatLease> {
    let now = Instant::now();
    let mut alive = Vec::new();
    let mut current = lock_state();
    for lease in leases {
        if !valid_terminal_id(&lease.terminal_id) || !valid_request_id(&lease.subscription_id) {
            continue;
        }
        let renewed = current
            .watchers
            .get_mut(&lease.terminal_id)
            .and_then(|handle| handle.leases.get_mut(&lease.subscription_id))
            .filter(|entry| entry.actor == actor)
            .map(|entry| {
                if entry.kind == "event" {
                    entry.expires = Some(now + LEASE_TTL);
                }
                true
            })
            .unwrap_or(false);
        if renewed {
            alive.push(lease.clone());
        }
    }
    alive
}

// ───────────────────────── 用例：回复（七闸门 + 幂等 + 每终端串行） ─────────────────────────

enum ReplyDecision {
    Accepted { duplicated: bool, phase: String },
    Failed(RelayError),
    WriteFailed,
    /// 文本已写入 PTY，等待停顿后单独写入提交回车。
    TextWritten { phase: String },
}

/// 等待正文入框期间若切到了另一会话或确认框，不再补按 Enter。
fn reply_target_can_submit(terminal_id: &str, binding: Option<&(String, String)>) -> bool {
    let Some((provider, session_id)) = binding else { return false; };
    if terminal_task_service::current_binding(terminal_id).as_ref() != binding
        || !pending_decision_ids(terminal_id).is_empty()
    {
        return false;
    }
    lock_state()
        .phases
        .current(terminal_id, provider, session_id)
        .is_none_or(|(phase, at)| phase_allows_reply(&phase, Some(at), now_ms()).is_ok())
}

/// 受限回复。校验链顺序固定，任何一步失败都不写 PTY；
/// writer 失败标记 write_outcome_unknown，不自动重试。
pub async fn reply(
    app: &AppHandle,
    actor: TerminalActor,
    terminal_id: &str,
    text: &str,
    request_id: &str,
) -> Result<ReplyOutcome, RelayError> {
    if !valid_terminal_id(terminal_id) {
        return Err(RelayError::BadRequest("终端标识符无效".to_string()));
    }
    if !valid_request_id(request_id) {
        return Err(RelayError::BadRequest("requestId 必须是 8-64 位字母、数字、- 或 _".to_string()));
    }
    // CRLF / CR 统一成 LF：多行草稿只允许 LF，避免 \r 被 TUI 当成回车提交。
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.as_str();
    app.state::<TerminalService>()
        .authorize(terminal_id, actor, TerminalAction::Input)
        .map_err(access_error)?;
    // 预取扫描数据（spawn_blocking）：必须在每终端临界区之外执行，
    // 临界区不包裹文件扫描。
    let terminal_id_owned = terminal_id.to_string();
    let app_clone = app.clone();
    let binding = crate::runtime::async_runtime::spawn_blocking(move || {
        let scan = relay_scan(&app_clone);
        scan.bindings
            .get(&terminal_id_owned)
            .filter(|record| is_relay_provider(&record.provider))
            .map(|record| (record.provider.clone(), record.session_id.clone()))
    })
    .await
    .map_err(|error| RelayError::Internal(error.to_string()))?;
    // 每终端串行临界区：重新授权 → 重读绑定/阶段/决策 → 幂等/文本/限流 → 写 PTY。
    let lock = {
        let mut current = lock_state();
        Arc::clone(current.reply_locks.entry(terminal_id.to_string()).or_default())
    };
    let _guard = lock.lock().await;
    let key = RequestKey {
        actor_web: actor == TerminalActor::Web,
        terminal_id: terminal_id.to_string(),
        request_id: request_id.to_string(),
    };
    let normalized = text.trim().to_string();
    // ── 临界区：重新授权 → 重读绑定/阶段/决策 → 幂等/文本/限流 → 写 PTY ──
    let (write_phase, early_decision) = {
        // 第 1 条（重新授权）：任何一步失败都不写 PTY。
        if let Err(error) = app
            .state::<TerminalService>()
            .authorize(terminal_id, actor, TerminalAction::Input)
        {
            (None, Some(ReplyDecision::Failed(access_error(error))))
        } else {
            // 第 2–7 条为纯函数判定（可单测）：幂等表与限流快照在锁内读取。
            // 待决策与阶段同样在锁内重读（审查 M-17）：预取发生在拿锁之前，
            // attention/待决策窗口期内状态可能已被其他事件改变；绑定来自文件
            // 扫描，不在临界区重跑，维持预取值。
            let (pending, phase, phase_at) = {
                let current = lock_state();
                let pending = pending_decision_ids(terminal_id);
                let (phase, phase_at) = binding
                    .as_ref()
                    .and_then(|(provider, session_id)| current.phases.current(terminal_id, provider, session_id))
                    .map(|(phase, at)| (phase, Some(at)))
                    .unwrap_or_else(|| {
                        let entry = current
                            .mirrors
                            .get(terminal_id)
                            .filter(|entry| binding.as_ref().is_some_and(|identity| &entry.identity() == identity));
                        inferred_phase(entry)
                    });
                (pending, phase, phase_at)
            };
            let (mirror_identity, last_success) = {
                let current = lock_state();
                (
                    current.mirrors.get(terminal_id).map(|entry| entry.identity()),
                    current.rate.get(terminal_id).copied(),
                )
            };
            let outcome = {
                let current = lock_state();
                evaluate_reply_gates(
                    ReplyGateContext {
                        binding: binding.as_ref(),
                        mirror_identity: mirror_identity.as_ref(),
                        pending: &pending,
                        phase: &phase,
                        phase_at,
                        text,
                        request_id,
                        terminal_id,
                        actor_web: actor == TerminalActor::Web,
                    },
                    &current.ledger,
                    last_success,
                )
            };
            match outcome {
                GateOutcome::Write => (Some(phase), None),
                GateOutcome::Duplicated => (None, Some(ReplyDecision::Accepted { duplicated: true, phase })),
                GateOutcome::Rejected(error) => (None, Some(ReplyDecision::Failed(error))),
            }
        }
    };
    let decision = match (write_phase, early_decision) {
        (_, Some(decision)) => decision,
        (Some(phase), None) => {
            let app_write = app.clone();
            let tid_write = terminal_id.to_string();
            let provider = binding.as_ref().map(|(provider, _)| provider.as_str()).unwrap_or_default();
            let payload = reply_payload(text, provider, cfg!(windows));
            match crate::runtime::async_runtime::spawn_blocking(move || {
                app_write
                    .state::<TerminalService>()
                    .write_to_terminal(&tid_write, &payload, actor)
            })
            .await
            {
                Ok(Ok(())) => ReplyDecision::TextWritten { phase },
                _ => ReplyDecision::WriteFailed,
            }
        }
        (None, None) => ReplyDecision::WriteFailed,
    };
    // 文本写成功后，停顿再单独写回车：长文本与 "\r" 同一批到达会被 TUI
    // 当作粘贴整体插入，回车被吞掉，消息停在输入框里不发送。
    let decision = match decision {
        ReplyDecision::TextWritten { phase } => {
            tokio::time::sleep(REPLY_SUBMIT_DELAY).await;
            let app_write = app.clone();
            let tid_write = terminal_id.to_string();
            match crate::runtime::async_runtime::spawn_blocking(move || {
                reply_target_can_submit(&tid_write, binding.as_ref())
                    && app_write
                        .state::<TerminalService>()
                        .write_to_terminal(&tid_write, "\r", actor)
                        .is_ok()
            })
            .await
            {
                Ok(true) => ReplyDecision::Accepted { duplicated: false, phase },
                _ => ReplyDecision::WriteFailed,
            }
        }
        other => other,
    };
    match decision {
        ReplyDecision::Accepted { duplicated, phase } => {
            let mut current = lock_state();
            current.ledger.record(key, &normalized, LedgerStatus::Completed);
            if !duplicated {
                current.rate.insert(terminal_id.to_string(), Instant::now());
            }
            Ok(ReplyOutcome { accepted: true, duplicated, phase, at: now_ms() })
        }
        ReplyDecision::WriteFailed => {
            // PTY 的 write_all/flush 无法报告已写字节数：不保证恰好一次。
            // 服务端与客户端均不自动重试，由用户确认后用新 requestId 主动重发。
            lock_state().ledger.record(key, &normalized, LedgerStatus::Unknown);
            Err(RelayError::Conflict {
                message: "终端写入结果未知，请打开终端确认；如未生效请用新的 requestId 重新发送".to_string(),
                decision_id: None,
                reply_blocked_reason: None,
            })
        }
        ReplyDecision::Failed(error) => Err(error),
        // 上面的提交步骤已把 TextWritten 转换为具体结果；到此说明后续改动破坏了该约定。
        ReplyDecision::TextWritten { .. } => Err(RelayError::Internal("回复状态异常，请重试".to_string())),
    }
}

// ───────────────────────── 定时任务：终端 Agent 快照与任务描述注入 ─────────────────────────

/// 定时任务用的单终端快照。与 relay 列表不同：未绑定时也返回（phase = "unknown"），
/// 让调度器能区分「终端还活着、Agent 还没起来」和「终端已被关闭」。
pub(crate) struct ScheduledAgentSnapshot {
    pub provider: Option<String>,
    pub phase: String,
    pub pending_decision_count: usize,
    pub last_assistant_message: Option<String>,
    /// "completed" | "interrupted"；仅 Claude 转录可识别。
    pub turn_end: Option<String>,
}

/// None = 终端已不存在。内部调用，不做 actor 可见性过滤（actor 只用于授权校验）。
pub(crate) async fn scheduled_snapshot(
    app: &AppHandle,
    actor: TerminalActor,
    terminal_id: &str,
) -> Option<ScheduledAgentSnapshot> {
    let app = app.clone();
    let terminal_id = terminal_id.to_string();
    crate::runtime::async_runtime::spawn_blocking(move || {
        let scan = relay_scan(&app);
        // 与 page_for 一致：快照请求顺带驱动镜像刷新，首轮不依赖 watcher。
        let _ = poll_mirror(&terminal_id, &scan);
        let info = find_terminal_info(&app, &terminal_id)?;
        // Antigravity CLI 没有 Hook，也不参与镜像接力：直接按转录末尾步骤判断回合状态。
        if let Some((provider, session_id)) = terminal_task_service::current_binding(&terminal_id) {
            if provider == "antigravity" {
                return Some(antigravity_snapshot(&terminal_id, &session_id));
            }
        }
        // 新会话在用户发出第一条消息前可能还没有 conversation id / 转录目录。
        // 启动命令本身已能识别出 `agy`，据此报告「已启动、空回合」，让调度器
        // 有机会键入任务描述；conversation 建立后自然切到真实转录。
        if terminal_task_service::launch_hints(&terminal_id)
            .and_then(|hints| hints.provider)
            .as_deref() == Some("antigravity")
        {
            return Some(ScheduledAgentSnapshot {
                provider: Some("antigravity".to_string()),
                phase: "idle".to_string(),
                pending_decision_count: 0,
                last_assistant_message: None,
                turn_end: None,
            });
        }
        let Some((session, entry)) = build_session_meta(&app, &info, &scan, actor) else {
            return Some(ScheduledAgentSnapshot {
                provider: None,
                phase: "unknown".to_string(),
                pending_decision_count: pending_decision_ids(&terminal_id).len(),
                last_assistant_message: None,
                turn_end: None,
            });
        };
        let last_assistant_message = entry.as_ref().and_then(|entry| {
            entry
                .messages
                .iter()
                .rev()
                .find(|message| message.role == "assistant" && !message.text.trim().is_empty())
                .map(|message| truncate_text(message.text.trim(), 500))
        });
        let turn_end = entry.as_ref().and_then(|entry| entry.turn_end).map(|end| match end {
            ClaudeTurnEnd::Completed(_) => "completed".to_string(),
            ClaudeTurnEnd::Interrupted(_) => "interrupted".to_string(),
        });
        Some(ScheduledAgentSnapshot {
            provider: Some(session.provider),
            phase: session.phase,
            pending_decision_count: session.pending_decision_count,
            last_assistant_message,
            turn_end,
        })
    })
    .await
    .ok()
    .flatten()
}

/// Antigravity 转录尾部窗口：只读最后 2 MiB 即可拿到最后一条步骤与最终回答，
/// 避免长会话在每 5 秒一次的快照里整文件重读。
const ANTIGRAVITY_TAIL_BYTES: u64 = 2 * 1024 * 1024;

