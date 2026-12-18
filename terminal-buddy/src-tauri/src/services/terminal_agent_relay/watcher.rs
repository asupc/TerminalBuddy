fn read_antigravity_tail(path: &std::path::Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let start = length.saturating_sub(ANTIGRAVITY_TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(ANTIGRAVITY_TAIL_BYTES).read_to_end(&mut bytes).ok()?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    // 从文件中间截断时丢掉第一个半行，避免 JSON 解析噪声。
    if start > 0 {
        if let Some(end) = text.find('\n') {
            text.drain(..=end);
        }
    }
    Some(text)
}

/// Antigravity 定时任务快照：进程发现链已经绑定 conversation 时，
/// 按转录文件末尾步骤判断 `running` / `idle`，并取最后一条助手文本作为执行摘要。
fn antigravity_snapshot(terminal_id: &str, session_id: &str) -> ScheduledAgentSnapshot {
    let content = terminal_task_service::locate_transcript(terminal_id)
        .filter(|location| location.provider == "antigravity" && location.session_id == session_id)
        .and_then(|location| read_antigravity_tail(&location.path));
    let Some(content) = content else {
        // 进程已启动但还没写第一条消息：视为就绪的空回合。
        return ScheduledAgentSnapshot {
            provider: Some("antigravity".to_string()),
            phase: "idle".to_string(),
            pending_decision_count: 0,
            last_assistant_message: None,
            turn_end: None,
        };
    };
    let parsed = super::antigravity_transcript::parse(&content);
    let last_assistant_message = parsed
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "assistant" && !message.text.trim().is_empty())
        .map(|message| truncate_text(message.text.trim(), 500));
    ScheduledAgentSnapshot {
        provider: Some("antigravity".to_string()),
        phase: super::antigravity_transcript::turn_phase(&content).to_string(),
        pending_decision_count: 0,
        last_assistant_message,
        turn_end: None,
    }
}

fn truncate_text(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_string();
    }
    let mut result: String = value.chars().take(limit).collect();
    result.push('…');
    result
}

/// 调度器向自己创建的 Agent 终端提交任务描述。
///
/// 与受限回复不同：允许 `/`、`!`、`@`、`#` 开头（斜杠命令必须由 REPL 输入框展开），
/// 也允许超过回复上限的长文本；仍拒绝除换行外的控制字符。不加绑定/阶段/限流闸门——
/// 这是调度器自己的任务描述，不是用户 relay 回复；写入失败也不重试（避免重复提交）。
pub(crate) async fn submit_task_prompt(
    app: &AppHandle,
    actor: TerminalActor,
    terminal_id: &str,
    text: &str,
) -> Result<(), RelayError> {
    if !valid_terminal_id(terminal_id) {
        return Err(RelayError::BadRequest("终端标识符无效".to_string()));
    }
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    if text.trim().is_empty() {
        return Err(RelayError::BadRequest("任务描述不能为空".to_string()));
    }
    if let Some(control) = text.chars().find(|character| *character != '\n' && character.is_control()) {
        return Err(RelayError::BadRequest(format!(
            "任务描述不能包含换行以外的控制字符（U+{:04X}）",
            control as u32
        )));
    }
    app.state::<TerminalService>()
        .authorize(terminal_id, actor, TerminalAction::Input)
        .map_err(access_error)?;
    // 先只写文本；回车在停顿后单独提交，避免被 Ink 输入框当成粘贴内容吞掉。
    let app_write = app.clone();
    let tid_write = terminal_id.to_string();
    // 定时任务可能以斜杠命令开头，保留单行直接键入的行为。
    let payload = if text.contains('\n') { bracketed_paste(&text) } else { text };
    crate::runtime::async_runtime::spawn_blocking(move || {
        app_write
            .state::<TerminalService>()
            .write_to_terminal(&tid_write, &payload, actor)
    })
    .await
    .map_err(|error| RelayError::Internal(format!("写入任务描述失败：{error}")))?
    .map_err(|error| RelayError::Internal(format!("写入任务描述失败：{error}")))?;
    tokio::time::sleep(REPLY_SUBMIT_DELAY).await;
    let app_enter = app.clone();
    let tid_enter = terminal_id.to_string();
    crate::runtime::async_runtime::spawn_blocking(move || {
        app_enter
            .state::<TerminalService>()
            .write_to_terminal(&tid_enter, "\r", actor)
    })
    .await
    .map_err(|error| RelayError::Internal(format!("提交任务描述失败：{error}")))?
    .map_err(|error| RelayError::Internal(format!("提交任务描述失败：{error}")))?;
    Ok(())
}

// ───────────────────────── 阶段上报与终端关闭 ─────────────────────────

/// Hook 阶段上报：键 = (terminalId, provider, sessionId)。
/// 只有与当前绑定完全匹配才写入，旧 sessionId 的延迟事件不得污染新会话。
pub fn note_phase(terminal_id: &str, provider: &str, session_id: &str, phase: &str, occurred_at: i64) {
    match terminal_task_service::current_binding(terminal_id) {
        Some((bound_provider, bound_session)) if bound_provider == provider && bound_session == session_id => {}
        _ => return,
    }
    lock_state().phases.note(
        PhaseKey {
            terminal_id: terminal_id.to_string(),
            provider: provider.to_string(),
            session_id: session_id.to_string(),
        },
        phase,
        occurred_at,
    );
}

/// Claude Hook 按提示词回合更新；返回 false 时调用方也不能向客户端广播被拒绝的状态。
pub(crate) fn note_claude_hook_phase(
    terminal_id: &str, session_id: &str, event_name: &str, prompt_id: Option<&str>, phase: &str, occurred_at: i64,
) -> bool {
    if terminal_task_service::current_binding(terminal_id) != Some(("claude".to_string(), session_id.to_string())) {
        return false;
    }
    lock_state().phases.note_claude_hook(
        PhaseKey { terminal_id: terminal_id.to_string(), provider: "claude".to_string(), session_id: session_id.to_string() },
        event_name, prompt_id, phase, occurred_at,
    )
}

/// Stop 明确携带真实后台工作时，阻止前台 turn_duration 把整个任务提前结束。
pub(crate) fn hold_for_background_work(terminal_id: &str, session_id: &str, prompt_id: Option<&str>, occurred_at: i64) -> bool {
    if terminal_task_service::current_binding(terminal_id) != Some(("claude".to_string(), session_id.to_string())) { return false; }
    let key = PhaseKey { terminal_id: terminal_id.to_string(), provider: "claude".to_string(), session_id: session_id.to_string() };
    let mut current = lock_state();
    if !current.phases.note_claude_hook(key.clone(), "Stop", prompt_id, "running", occurred_at) { return false; }
    if let Some(entry) = current.phases.entries.get_mut(&key) { entry.background_pending = true; }
    true
}

/// 审批结束等场景：会话已 ended（或已换绑）时不把 running 写回去。
pub fn note_phase_unless_ended(terminal_id: &str, provider: &str, session_id: &str, phase: &str, occurred_at: i64) {
    match terminal_task_service::current_binding(terminal_id) {
        Some((bound_provider, bound_session)) if bound_provider == provider && bound_session == session_id => {}
        _ => return,
    }
    let key = PhaseKey {
        terminal_id: terminal_id.to_string(),
        provider: provider.to_string(),
        session_id: session_id.to_string(),
    };
    lock_state().phases.note_unless_ended(&key, phase, occurred_at);
}

/// 终端真正 teardown：发 terminal_closed、清理该终端全部 relay 状态。
/// `ended` 不调用这里——PTY 仍活着，只读镜像与 watcher 都保留。
/// 除 WS 直发外，传入 AppHandle 时同时经事件通道广播 error 帧，让桌面 / 浏览器
/// 事件租约立即进入只读终态而不是等下一次心跳。
pub fn on_terminal_closed(app: Option<&AppHandle>, terminal_id: &str) {
    let senders = lock_state().remove_terminal(terminal_id);
    let frame = TerminalAgentFrame::error(terminal_id, "terminal_closed", "终端已关闭");
    for sender in &senders {
        let _ = sender.try_send(frame.clone());
    }
    if let Some(app) = app {
        let _ = app.emit(AGENT_UPDATE_EVENT, frame);
    }
}

// ───────────────────────── watcher（每终端唯一） ─────────────────────────

enum TickAction {
    Continue,
    Stop,
}

/// watcher：订阅数 0→1 启动，归零 30 秒后停止。tick 检查绑定/文件/阶段/决策，
/// 复用 2 秒扫描缓存；帧只发给仍然授权的租约；`session_change_tx` 只是唤醒信号。
async fn run_watcher(app: AppHandle, terminal_id: String) {
    let mut session_rx = app.state::<TerminalService>().session_change_tx.subscribe();
    let mut tick = tokio::time::interval(WATCH_TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            wake = session_rx.recv() => {
                if matches!(wake, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    break;
                }
                // 广播仅唤醒：创建、改名、关闭都可能触发，不据此认定目标关闭。
            }
        }
        match watcher_tick(&app, &terminal_id).await {
            TickAction::Continue => continue,
            TickAction::Stop => break,
        }
    }
}

async fn watcher_tick(app: &AppHandle, terminal_id: &str) -> TickAction {
    let service = app.state::<TerminalService>();
    // 终端真正关闭才终止；phase=ended 保留只读 watcher。
    if service.terminal_owner(terminal_id).is_none() {
        on_terminal_closed(Some(app), terminal_id);
        return TickAction::Stop;
    }
    // 状态里已无句柄（on_terminal_closed 或回收）→ 自然退出。
    if !lock_state().watchers.contains_key(terminal_id) {
        return TickAction::Stop;
    }
    // 租约到期回收 + 幽灵租约回收（WS 升级失败/接收端已关闭）+ 失权移除。
    let leases: Vec<(String, TerminalActor, Option<tokio::sync::mpsc::Sender<TerminalAgentFrame>>)> = {
        let now = Instant::now();
        let mut current = lock_state();
        if let Some(entry) = current.mirrors.get_mut(terminal_id) {
            entry.last_access = now;
        }
        let Some(handle) = current.watchers.get_mut(terminal_id) else {
            return TickAction::Stop;
        };
        handle.leases.retain(|_, lease| {
            let not_expired = lease.expires.is_none_or(|expires| expires > now);
            // socket 租约无 TTL：接收端已关闭（WS 任务结束或升级从未完成）时回收。
            let alive = lease.sender.as_ref().is_none_or(|sender| !sender.is_closed());
            not_expired && alive
        });
        handle
            .leases
            .iter()
            .map(|(id, lease)| (id.clone(), lease.actor, lease.sender.clone()))
            .collect()
    };
    if leases.is_empty() {
        // 零租约：停留 30 秒后停止 watcher；移除前在同一锁内复查，
        // 避免把快照与移除之间新注册的租约误删。
        let stop = {
            let mut current = lock_state();
            let Some(handle) = current.watchers.get_mut(terminal_id) else {
                return TickAction::Stop;
            };
            if !handle.leases.is_empty() {
                handle.linger_since = None;
                false
            } else {
                let since = *handle.linger_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= WATCHER_LINGER {
                    current.watchers.remove(terminal_id);
                    true
                } else {
                    false
                }
            }
        };
        return if stop { TickAction::Stop } else { TickAction::Continue };
    }
    {
        let mut current = lock_state();
        if let Some(handle) = current.watchers.get_mut(terminal_id) {
            handle.linger_since = None;
        }
    }
    let mut has_valid = false;
    let mut removed_forbidden = Vec::new();
    for (subscription_id, actor, sender) in leases {
        match service.authorize(terminal_id, actor, TerminalAction::View) {
            Ok(()) => has_valid = true,
            Err(_) => removed_forbidden.push((subscription_id, sender)),
        }
    }
    if !removed_forbidden.is_empty() {
        let mut current = lock_state();
        if let Some(handle) = current.watchers.get_mut(terminal_id) {
            for (subscription_id, sender) in &removed_forbidden {
                handle.leases.remove(subscription_id);
                if let Some(sender) = sender {
                    let _ = sender.try_send(TerminalAgentFrame::error(terminal_id, "forbidden", "已无权查看该终端"));
                }
            }
        }
    }
    if !has_valid {
        return TickAction::Continue;
    }
    let app = app.clone();
    let terminal_id = terminal_id.to_string();
    let _ = crate::runtime::async_runtime::spawn_blocking(move || poll_and_deliver(&app, &terminal_id)).await;
    TickAction::Continue
}

/// poll + 分发（阻塞上下文）：watcher tick 与 REST/subscribe 驱动的 poll 共用，
/// 保证「提交即交付」——任何驱动方提交的新内容都会立即到达现有订阅者，
/// 不会出现 watcher 因 stamp 未变而永久漏发某段消息。
fn poll_and_deliver(app: &AppHandle, terminal_id: &str) {
    let scan = relay_scan(app);
    let content = poll_mirror(terminal_id, &scan);
    deliver_poll_result(app, terminal_id, &scan, &content);
}

/// 组帧并下发一次 poll 的结果。帧按身份分别组（canReply / replyBlockedReason
/// 随身份不同）经 WS 直发；慢消费者（有界队列满或已关闭）直接移除租约断开，
/// 由客户端以首帧重建。
fn deliver_poll_result(
    app: &AppHandle,
    terminal_id: &str,
    scan: &ScanData,
    content: &PollContent,
) {
    let Some(info) = find_terminal_info(app, terminal_id) else {
        return;
    };
    let leases: Vec<(String, TerminalActor, Option<tokio::sync::mpsc::Sender<TerminalAgentFrame>>)> = {
        let current = lock_state();
        match current.watchers.get(terminal_id) {
            Some(handle) => handle
                .leases
                .iter()
                .map(|(id, lease)| (id.clone(), lease.actor, lease.sender.clone()))
                .collect(),
            None => Vec::new(),
        }
    };
    if leases.is_empty() {
        housekeeping();
        return;
    }
    let actors: Vec<TerminalActor> = {
        let mut actors: Vec<TerminalActor> = leases.iter().map(|(_, actor, _)| *actor).collect();
        actors.sort_by_key(|actor| matches!(actor, TerminalActor::Pc));
        actors.dedup();
        actors
    };
    let mut slow_consumers: Vec<String> = Vec::new();
    for actor in actors {
        // 帧按身份分组下发：每个 actor 只收到自己视角的 session（跨身份
        // 采纳对方视角的 canReply/replyBlockedReason 会误导客户端）。
        let actor_leases: Vec<(String, Option<tokio::sync::mpsc::Sender<TerminalAgentFrame>>)> = leases
            .iter()
            .filter(|(_, lease_actor, _)| *lease_actor == actor)
            .map(|(id, _, sender)| (id.clone(), sender.clone()))
            .collect();
        let event_subscription_ids: Vec<String> = actor_leases
            .iter()
            .filter(|(_, sender)| sender.is_none())
            .map(|(id, _)| id.clone())
            .collect();
        let Some(session) = build_session_meta_only(app, &info, &scan, actor) else {
            continue;
        };
        // 内容帧（mirror / append / rotated / unavailable）。
        let content_frame = match content {
            PollContent::None => None,
            PollContent::Append { revision, tail, total, truncated } => Some(TerminalAgentFrame::append(
                terminal_id,
                *revision,
                tail.clone(),
                *total,
                *truncated,
            )),
            PollContent::Page { kind, core } => {
                Some(TerminalAgentFrame::content(kind, terminal_id, session.clone(), core))
            }
            PollContent::Unavailable { reason } => {
                // 帧的 reason 与 session.mirror.reason 同源；显式采用 poll 结果。
                let mut frame = TerminalAgentFrame::unavailable(terminal_id, session.clone());
                frame.reason = Some(reason.clone());
                Some(frame)
            }
        };
        let has_content_session = content_frame.as_ref().is_some_and(|frame| frame.session.is_some());
        let mut frames = Vec::new();
        if let Some(frame) = content_frame {
            frames.push(frame);
        }
        // status 帧：内容帧未携带元数据且元数据有变化时发送。
        let meta_changed = {
            let current = lock_state();
            current
                .watchers
                .get(terminal_id)
                .is_some_and(|handle| handle.last_meta.get(&actor) != Some(&session))
        };
        if meta_changed && !has_content_session {
            frames.push(TerminalAgentFrame::status(terminal_id, session.clone()));
        }
        {
            let mut current = lock_state();
            if let Some(handle) = current.watchers.get_mut(terminal_id) {
                handle.last_meta.insert(actor, session);
            }
        }
        for mut frame in frames {
            for (lease_id, sender) in &actor_leases {
                let Some(sender) = sender else { continue };
                if sender.try_send(frame.clone()).is_err() {
                    // 队列满或接收端已关闭：断开慢消费者，客户端以首帧重建。
                    slow_consumers.push(lease_id.clone());
                }
            }
            // 仅当存在事件租约时广播给桌面/浏览器通道；纯 Android socket 租约无需序列化进 EventBus。
            if !event_subscription_ids.is_empty() {
                frame.subscription_ids = event_subscription_ids.clone();
                let _ = app.emit(AGENT_UPDATE_EVENT, frame);
            }
        }
    }
    if !slow_consumers.is_empty() {
        let mut current = lock_state();
        if let Some(handle) = current.watchers.get_mut(terminal_id) {
            for lease_id in &slow_consumers {
                handle.leases.remove(lease_id);
            }
        }
    }
    // 顺手做轻量回收（map 均很小）。
    housekeeping();
}

/// 镜像缓存 30 分钟无人访问清理；阶段表/幂等表按各自 TTL 与上限淘汰。
fn housekeeping() {
    let mut current = lock_state();
    let now = Instant::now();
    current.mirrors.retain(|_, entry| now - entry.last_access < MIRROR_IDLE_EVICT);
    current.phases.prune_expired();
    current.ledger.prune();
}

// ───────────────────────── 纯函数：回复闸门链（第 2–7 条，可单测） ─────────────────────────

pub(crate) struct ReplyGateContext<'a> {
    /// 当前绑定 (provider, sessionId)；None 即第 2 条失败。
    pub binding: Option<&'a (String, String)>,
    /// relay 镜像缓存身份；与当前绑定不一致表示换绑后未刷新。
    pub mirror_identity: Option<&'a (String, String)>,
    /// 该终端待决策 id（按 occurredAt 升序）。
    pub pending: &'a [String],
    pub phase: &'a str,
    pub phase_at: Option<i64>,
    pub text: &'a str,
    pub request_id: &'a str,
    pub terminal_id: &'a str,
    pub actor_web: bool,
}

pub(crate) enum GateOutcome {
    /// 全部闸门通过，执行 PTY 写入。
    Write,
    /// 幂等命中（已成功写入的同键同文本）。
    Duplicated,
    Rejected(RelayError),
}

/// 第 2–7 条闸门（第 1 条授权与 PTY 写入由调用方处理）。
/// 返回 Rejected 时 writer 一次都不能被调用。
pub(crate) fn evaluate_reply_gates(
    context: ReplyGateContext<'_>,
    ledger: &ReplyLedger,
    last_success: Option<Instant>,
) -> GateOutcome {
    let reject_conflict = |message: String| GateOutcome::Rejected(RelayError::Conflict {
        message,
        decision_id: None,
        reply_blocked_reason: None,
    });
    // 第 2 条：存在当前 agent 绑定，且 relay 快照身份一致。
    let Some(binding) = context.binding else {
        return reject_conflict("该终端没有正在运行的 Agent".to_string());
    };
    if let Some(identity) = context.mirror_identity {
        if identity != binding {
            return reject_conflict("会话已切换，请刷新后再试".to_string());
        }
    }
    // 第 3 条：无待决策且 phase != attention。
    if let Some(decision_id) = context.pending.first() {
        return GateOutcome::Rejected(RelayError::Conflict {
            message: "有待确认的决策，请先处理后再回复".to_string(),
            decision_id: Some(decision_id.clone()),
            reply_blocked_reason: None,
        });
    }
    if context.phase == "attention" {
        return reject_conflict("Agent 正在等待终端内确认，请打开终端处理当前确认".to_string());
    }
    // 第 4 条：requestId 幂等。
    let key = RequestKey {
        actor_web: context.actor_web,
        terminal_id: context.terminal_id.to_string(),
        request_id: context.request_id.to_string(),
    };
    let normalized = context.text.trim().to_string();
    match (ledger.check(&key, &normalized), ledger.status_of(&key)) {
        (LedgerCheck::Duplicated, Some(LedgerStatus::Completed)) => return GateOutcome::Duplicated,
        (LedgerCheck::Duplicated, _) => {
            return reject_conflict(
                "终端写入结果未知，请打开终端确认；如未生效请用新的 requestId 重新发送".to_string(),
            )
        }
        (LedgerCheck::Mismatch, _) => {
            return reject_conflict("同一 requestId 已用于其他回复内容".to_string());
        }
        (LedgerCheck::Fresh, _) => {}
    }
    // 第 5 条：文本规则。
    if let Err(reason) = validate_reply_text(context.text) {
        return GateOutcome::Rejected(RelayError::BadRequest(reason));
    }
    // 第 6 条：同终端 3 秒内最多 1 条（monotonic；Retry-After 向上取整）。
    if let Some(last) = last_success {
        if let Some(deadline) = last.checked_add(REPLY_COOLDOWN) {
            let now = Instant::now();
            if deadline > now {
                let seconds = ((deadline - now).as_millis() as u64 + 999) / 1000;
                let seconds = seconds.max(1);
                return GateOutcome::Rejected(RelayError::TooManyRequests {
                    message: format!("回复过于频繁，请 {seconds} 秒后再试"),
                    retry_after_secs: seconds,
                });
            }
        }
    }
    // 第 7 条：阶段存活。
    if let Err(reason) = phase_allows_reply(context.phase, context.phase_at, now_ms()) {
        return GateOutcome::Rejected(RelayError::Conflict {
            message: reason.clone(),
            decision_id: None,
            reply_blocked_reason: Some(reason),
        });
    }
    GateOutcome::Write
}

