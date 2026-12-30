fn run_claude(cell: &Cell, process: &Mutex<Process>, stdin: impl Write, controls: mpsc::Receiver<Control>,
    output: mpsc::Receiver<Result<Value>>, errors: Arc<Mutex<String>>, hooks: &NativeClaudeHooks, worker_id: u64, signal: &WorkerSignal, initial_pending_results: u64) -> Result<WorkerExit> {
    let mut checkpoint = Instant::now();
    let mut persisted_revision = 0;
    let mut turn = Uuid::new_v4().to_string();
    let mut state = ClaudeOutputState::default();
    let mut tasks = ClaudeBackgroundTasks::default();
    let mut agents = ClaudeAgents::default();
    let mut input = Some(stdin);
    let mut pending: HashMap<String, ClaudeApproval> = HashMap::new();
    let mut next_host_control: u64 = 1;
    let mut host_controls: HashMap<String, (&'static str, Instant)> = HashMap::new();
    struct DeferredMessageGuard<'a> {
        cell: &'a Cell,
        queue: std::collections::VecDeque<PendingInput>,
    }
    impl Drop for DeferredMessageGuard<'_> {
        fn drop(&mut self) {
            if self.queue.is_empty() { return; }
            let mut restored = false;
            if let Ok(mut data) = self.cell.data.lock() {
                while let Some(item) = self.queue.pop_back() {
                    if !data.pending_inputs.iter().any(|p| p.request_id == item.request_id) {
                        data.messages.retain(|m| m.id != item.request_id);
                        data.pending_inputs.insert(0, item);
                        restored = true;
                    }
                }
                if restored {
                    touch(&mut data);
                }
            }
            if restored {
                let _ = persist(self.cell);
                emit_update(self.cell);
            }
        }
    }
    let mut deferred_messages = DeferredMessageGuard {
        cell,
        queue: std::collections::VecDeque::new(),
    };
    // 每条写入 stdin 的用户消息都会产生一个 result；归零才表示当前回合任务全部结束。
    let mut pending_results = initial_pending_results;
    let mut output_closed = false;
    let mut idle_since = None;
    // 最近一次活动（CLI 输出或用户操作）时间，用于识别模型接口挂起导致的回合停滞。
    let mut last_event = Instant::now();
    // 主回合（不含子代理 / 后台 Bash 输出）最近一次真实进展的时间，判停只认它。
    let mut turn_progress = Instant::now();
    loop {
        signal.check()?;
        while let Ok(event) = hooks.receiver.try_recv() {
            let settled = matches!(event, NativeHookEvent::Settled(_));
            update(cell, |data| match event {
                NativeHookEvent::Decision(event) => {
                    if data.status != "stopping" && !data.approvals.iter().any(|item| item.id == event.decision_id) {
                        data.approvals.push(approval::claude_hook_approval(&event));
                        data.status = "approval".into();
                    }
                }
                NativeHookEvent::Settled(id) => {
                    data.approvals.retain(|item| item.id != id);
                    if data.status == "approval" && data.approvals.is_empty() { data.status = "running".into(); }
                }
            });
            if settled {
                let now = Instant::now();
                last_event = now;
                turn_progress = now;
            }
        }
        while let Ok(control) = controls.try_recv() {
            match control {
                Control::Stop => return Err("已中断".into()),
                Control::ForceStop => { drop(input.take()); return Ok(WorkerExit::Forced); },
                Control::Retire => { drop(input.take()); return Ok(WorkerExit::Retired); }
                Control::Message { text, request_id, images } => {
                    if pending_results == 0 && !host_controls.is_empty() {
                        deferred_messages.queue.push_back(PendingInput { text, request_id, images });
                        continue;
                    }
                    let stdin = input.as_mut().ok_or("Claude 输入通道已关闭，请重新发送消息")?;
                    // 空闲后收到的新消息开始新回合；运行中收到的直接交给 CLI 自行插话。
                    let new_turn = pending_results == 0;
                    if new_turn { turn = Uuid::new_v4().to_string(); }
                    update(cell, |data| {
                        data.prompt_suggestion = None;
                        if new_turn { usage::begin_turn(data); }
                        if data.approvals.is_empty() { data.status = "running".into(); }
                    });
                    let session_id = cell.data.lock().map_err(|_| "AI 会话状态不可用")?.thread_id.clone().unwrap_or_default();
                    write_claude_user(stdin, &session_id, &text, &images)?;
                    // 仅在空闲开启新回合且无待审批决策时置为 1；运行中插话或等待 Hook 审批时
                    // Claude CLI 会将消息并入当前回合且只返回一个 result，不能累加到 2 导致永远卡在 running。
                    let waiting_hook = cell.data.lock().ok().is_some_and(|data| {
                        data.approvals.iter().any(|item| item.method == approval::CLAUDE_HOOK_METHOD)
                    });
                    if new_turn && pending.is_empty() && !waiting_hook {
                        pending_results = 1;
                    }
                    let now = Instant::now();
                    last_event = now;
                    turn_progress = now;
                }
                Control::Compact => {}
                Control::SetConfigOption { config_id, value } => {
                    // Claude stream-json 支持 host 主动下发 set_model / apply_flag_settings / set_permission_mode
                    // 控制请求，免退休常驻进程完成热切；CLI 拒绝时再通过 control_response 回退退休。
                    if let Some(stdin) = input.as_mut() {
                        let req_id = format!("tb-cfg-{worker_id}-{next_host_control}");
                        next_host_control += 1;
                        if let Some((id, frame, kind)) = claude_host_control_request(&config_id, &value, &req_id) {
                            if write_json(stdin, frame).is_ok() { host_controls.insert(id, (kind, Instant::now())); }
                        }
                    }
                }
                Control::Approval(answer) => {
                    if let Some(request) = pending.remove(&answer.approval_id) {
                        let stdin = input.as_mut().ok_or("Claude 输入通道已关闭，请重新发送消息")?;
                        write_json(stdin, request.response(&answer)?)?;
                        update(cell, |data| {
                            data.approvals.retain(|a| a.id != answer.approval_id);
                            if data.status == "approval" && data.approvals.is_empty() { data.status = "running".into(); }
                        });
                        let now = Instant::now();
                        last_event = now;
                        turn_progress = now;
                    }
                }
            }
        }
        // 清理超时的热切控制请求并标记回合后退休，防止 CLI 无响应时长期以旧配置运行。
        let mut timed_out_ctrl = false;
        host_controls.retain(|_, (_, sent_at)| {
            if sent_at.elapsed() >= Duration::from_secs(10) {
                timed_out_ctrl = true;
                false
            } else {
                true
            }
        });
        if timed_out_ctrl {
            cell.retire_after_turn.store(true, Ordering::Release);
        }
        if host_controls.is_empty() && !deferred_messages.queue.is_empty() {
            if let Some(item) = deferred_messages.queue.pop_front() {
                let Some(stdin) = input.as_mut() else {
                    deferred_messages.queue.push_front(item);
                    return Err("Claude 输入通道已关闭，请重新发送消息".into());
                };
                let session_id = match cell.data.lock() {
                    Ok(data) => data.thread_id.clone().unwrap_or_default(),
                    Err(_) => {
                        deferred_messages.queue.push_front(item);
                        return Err("AI 会话状态不可用".into());
                    }
                };
                if let Err(err) = write_claude_user(stdin, &session_id, &item.text, &item.images) {
                    deferred_messages.queue.push_front(item);
                    return Err(err);
                }
                let new_turn = pending_results == 0;
                if new_turn { turn = Uuid::new_v4().to_string(); }
                update(cell, |data| {
                    data.prompt_suggestion = None;
                    if new_turn { usage::begin_turn(data); }
                    if data.approvals.is_empty() { data.status = "running".into(); }
                });
                let waiting_hook = cell.data.lock().ok().is_some_and(|data| {
                    data.approvals.iter().any(|item| item.method == approval::CLAUDE_HOOK_METHOD)
                });
                if new_turn && pending.is_empty() && !waiting_hook {
                    pending_results = 1;
                }
                let now = Instant::now();
                last_event = now;
                turn_progress = now;
            }
        }
        // 正文持续入内存，每 5 秒合并一次原子落盘；空闲且没有变化时不重复写历史，回合结束/审批/退出会立即落盘。
        if checkpoint.elapsed() >= Duration::from_secs(5) {
            persist_if_changed(cell, &mut persisted_revision)?;
            checkpoint = Instant::now();
        }
        // 主进程已退出就立刻收尾，不等 output_closed。
        // stdout 是否 EOF 依赖管道写端全部关闭，但 CLI 派生的子进程（bash、子代理）
        // 会继承写端并可能在主进程死后继续存活——此时读取线程永远等不到 EOF，
        // 旧实现只能靠 600 秒停滞超时兜底，用户看到的是「10 分钟没有任何输出」，
        // 实际任务早就结束了（服务重启、进程被杀等场景尤其常见）。
        let process_status = process.lock().map_err(|_| "AI 进程状态不可用")?.0.as_mut()
            .ok_or("AI 进程不可用")?.try_wait().map_err(|e| format!("读取 Claude 进程状态失败：{e}"))?;
        if let Some(status) = process_status {
            // 进程已回收：短暂等待 stdout 读线程排空已写出的尾帧（防止 try_wait 早于反序列化导致误报丢尾帧）。
            let mut drained = Vec::new();
            let drain_deadline = Instant::now() + Duration::from_millis(250);
            loop {
                match output.try_recv() {
                    Ok(ready) => drained.push(ready),
                    Err(mpsc::TryRecvError::Disconnected) => break,
                    Err(mpsc::TryRecvError::Empty) => {
                        let remain = drain_deadline.saturating_duration_since(Instant::now());
                        if remain.is_zero() { break; }
                        match output.recv_timeout(remain.min(Duration::from_millis(50))) {
                            Ok(ready) => drained.push(ready),
                            Err(_) => break,
                        }
                    }
                }
            }
            for ready in drained {
                let value = ready?;
                if value["type"] == "control_request" { continue; }
                tasks.observe(cell, &turn, &value);
                agents.observe(cell, &value);
                if apply_claude_event(cell, &turn, &mut state, &value)? {
                    pending_results = pending_results.saturating_sub(1);
                    update(cell, |data| usage::finish_turn(data));
                }
            }
            let details = errors.lock().map(|e| e.clone()).unwrap_or_default();
            if !status.success() {
                let hint = if details.trim().is_empty() { format!("Claude 进程异常结束（{status}），可以继续发送消息") }
                    else { format!("Claude 进程已退出：{}", details.trim()) };
                // 进程被外部杀掉时给出更贴近事实的提示：任务没有输出不是模型卡住。
                return Err(if pending_results > 0 && last_event.elapsed() > Duration::from_secs(30) {
                    format!("{hint}；上次输出已过去 {} 秒，任务可能被执行环境中断（如服务重启）",
                        last_event.elapsed().as_secs())
                } else { hint });
            }
            if pending_results > 0 { return Err("Claude 进程已退出，未收到完成事件，可以继续发送消息".into()); }
            if !tasks.tasks.is_empty() { return Err("Claude 进程已退出，但仍有后台任务未完成，可以继续发送消息".into()); }
            return Ok(WorkerExit::Completed);
        }
        if output_closed {
            // 进程仍在但输出通道已关闭：稍等它退出，不要空转占满 CPU。
            thread::sleep(Duration::from_millis(100));
            continue;
        }
        // 回合任务全部结束后保持进程与 stdin 存活，把队列直接写入同一个 CLI 进程，不再 --resume。
        let waiting_for_hook = cell.data.lock().map_err(|_| "AI 会话状态不可用")?.approvals.iter()
            .any(|item| item.method == approval::CLAUDE_HOOK_METHOD);
        // 回合未结算且长时间无任何输出（模型接口挂起、CLI 静默重试）时主动判停，
        // 否则 status 永远停在 running，App 端会一直显示「思考中」。等待用户决策不算停滞。
        //
        // 计时必须只认主线程的正文与工具事件：子代理、后台 Bash 的输出同样会刷新
        // 活动时间，主回合卡死时它们只要还在写日志，判停就永远不会触发。
        let has_running_agent = cell.data.lock().ok()
            .is_some_and(|data| data.agents.iter().any(|agent| agent.status == "running" || agent.status == "pending"));
        if !output_closed && pending_results > 0 && pending.is_empty() && !waiting_for_hook
            && tasks.tasks.is_empty() && !has_running_agent
            && turn_progress.elapsed() > AGENT_STALL_TIMEOUT {
            return Err(format!("Claude 已超过 {} 分钟没有任何主回合进展，任务可能已停止；聊天记录已保留，可重新发送消息继续",
                AGENT_STALL_TIMEOUT.as_secs() / 60));
        }
        if pending_results == 0 && tasks.tasks.is_empty() && pending.is_empty() && !waiting_for_hook {
            let idle_snapshot = {
                let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
                if data.status == "idle" { None } else {
                    thinking_clear(&mut data);
                    for item in data.messages.iter_mut() { item.tool_running = false; }
                    data.status = "idle".into(); touch(&mut data); data.result_revision = data.revision;
                    Some((data.revision, serialize_persisted_session(&data)?))
                }
            };
            let became_idle = if let Some((rev, bytes)) = idle_snapshot {
                // 在释放内存锁后落盘，避免磁盘 I/O 阻塞 SSE 推送与并发快照读取。
                persist_bytes(cell, rev, &bytes)?;
                persisted_revision = rev;
                true
            } else {
                false
            };
            if became_idle {
                // 先立即推送 idle 终态再扫描标题，避免磁盘 I/O 或节流窗口拖住前端退出「思考中」。
                emit_update_immediate(cell);
                refresh_title(cell, true);
            }
            if retire_for_config_change(cell, worker_id)? {
                return Ok(WorkerExit::Retired);
            }
            if let Some(stdin) = input.as_mut() {
                if take_pending_for_claude(cell, stdin)?.is_some() {
                    turn = Uuid::new_v4().to_string();
                    pending_results = 1;
                    // 排队消息开启了新回合，计时必须从这一刻重新开始。
                    turn_progress = Instant::now();
                }
            }
        } else if pending_results == 0 && pending.is_empty() && !waiting_for_hook {
            // 回合已结算但后台任务仍在执行：转入 background 而不是停在 running，
            // App 端按「后台任务执行中」展示，任务清空后由上方分支转 idle。
            update(cell, |data| { if data.status == "running" { data.status = "background".into(); } });
            // 不再阻塞用户的排队消息：即使后台任务尚未结束也允许立刻开启新回合。
            if let Some(stdin) = input.as_mut() {
                if take_pending_for_claude(cell, stdin)?.is_some() {
                    turn = Uuid::new_v4().to_string();
                    pending_results = 1;
                    turn_progress = Instant::now();
                }
            }
        }
        let idle_ready = pending_results == 0 && tasks.tasks.is_empty() && pending.is_empty() && !waiting_for_hook;
        if !idle_ready { idle_since = None; }
        let value = match output.recv_timeout(Duration::from_millis(100)) {
            Ok(value) => { idle_since = None; last_event = Instant::now(); value? }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if retire_idle_process(cell, worker_id, &mut idle_since, idle_ready)? { return Ok(WorkerExit::Retired); }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => { output_closed = true; drop(input.take()); continue; }
        };
        // 批量排空已就绪的输出再统一处理：partial 流的 token 级增量一秒可达几十条，
        // 逐条 emit 会让 IPC 与前端重渲染跟不上，也是内存与 CPU 占用的主要来源之一。
        let mut batch = Vec::with_capacity(8);
        batch.push(value);
        while batch.len() < 64 {
            match output.try_recv() {
                Ok(Ok(more)) => batch.push(more),
                Ok(Err(error)) => return Err(error),
                Err(_) => break,
            }
        }
        for value in batch {
            if value["type"] == "control_response" {
                let response = &value["response"];
                if let Some((kind, _)) = response["request_id"].as_str().and_then(|id| host_controls.remove(id)) {
                    let failed = response["subtype"] != "success" || response["is_error"] == true;
                    if failed {
                        // 热切换被拒（例如会话未允许 bypassPermissions）：标记回合结束退休，
                        // 下轮按 session_ops 已写入的新配置通过 CLI 参数重新启动。
                        cell.retire_after_turn.store(true, Ordering::Release);
                    } else if kind == "set_permission_mode" {
                        if let Some(mode) = response["response"]["mode"].as_str()
                            .filter(|m| approval::is_valid_permission_mode_value(m))
                        {
                            update(cell, |data| {
                                if mode == "plan" { data.plan_mode = true; }
                                else {
                                    data.plan_mode = false;
                                    // 仅当会话原本有显式会话级权限覆盖时同步回写，保留 None（沿用全局默认）语义。
                                    if data.permission_mode.is_some() {
                                        data.permission_mode = Some(mode.to_string());
                                    }
                                }
                                touch(data);
                            });
                        }
                    }
                }
                continue;
            }
            if value["type"] == "control_request" {
                if let Some(stdin) = input.as_mut() {
                    if let Some(request) = ClaudeApproval::from_request(&value) {
                        if !pending.values().any(|item| item.request_id == request.request_id) {
                            let approval = request.approval.clone();
                            pending.insert(approval.id.clone(), request);
                            update(cell, |data| { data.status = "approval".into(); data.approvals.push(approval); });
                        }
                    } else if value["request"]["subtype"] == "can_use_tool" && value["request"]["tool_name"] == "AskUserQuestion" {
                        write_json(stdin, json!({"type":"control_response","response":{
                            "subtype":"success","request_id":value["request_id"],"response":{
                                "behavior":"deny","message":"决策未通过 TerminalBuddy PreToolUse Hook 完成，请检查会话 Hook 配置后重新提问。"
                            }
                        }}))?;
                    } else {
                        write_json(stdin, json!({"type":"control_response","response":{
                            "subtype":"error","request_id":value["request_id"],"error":"原生 AI 会话暂不支持此 Claude 交互请求",
                        }}))?;
                    }
                }
                continue;
            }
            if value["type"] == "control_cancel_request" {
                let cancelled: HashSet<_> = pending.iter().filter(|(_, item)| item.request_id == value["request_id"])
                    .map(|(id, _)| id.clone()).collect();
                pending.retain(|id, _| !cancelled.contains(id));
                if !cancelled.is_empty() {
                    update(cell, |data| {
                        data.approvals.retain(|a| !cancelled.contains(&a.id));
                        if data.status == "approval" && data.approvals.is_empty() { data.status = "running".into(); }
                    });
                }
                continue;
            }
            tasks.observe(cell, &turn, &value);
            agents.observe(cell, &value);
            // 判停只看主线程回合事件；子代理与后台 Bash 的输出不重置计时，
            // 否则主回合卡死时它们仍会持续刷新，手机端就一直显示「思考中」。
            if value["parent_tool_use_id"].is_null() {
                match value["type"].as_str().unwrap_or("") {
                    "assistant" | "stream_event" => {
                        turn_progress = Instant::now();
                        // 仅在真正开始新消息（assistant 或 stream_event/message_start）时重新挂起计数，
                        // 避免迟到的 message_stop/content_block_stop 尾帧把已结束的回合重新拉回 running。
                        let starts_output = value["type"] == "assistant"
                            || value["event"]["type"] == "message_start";
                        if pending_results == 0 && starts_output {
                            pending_results = 1;
                            update(cell, |data| {
                                if data.status == "idle" && data.approvals.is_empty() {
                                    data.status = "running".into();
                                }
                            });
                        }
                    }
                    "user" | "result" => turn_progress = Instant::now(),
                    "system" if value["subtype"] == "api_retry" => turn_progress = Instant::now(),
                    _ => {}
                }
            }
            if apply_claude_event(cell, &turn, &mut state, &value)? {
                pending_results = pending_results.saturating_sub(1);
                // result 表示这一段回复及用量已结算；后台唤醒产生的新 result 也会走到这里。
                update(cell, |data| usage::finish_turn(data));
                persist(cell)?;
            }
        }
        // 批末统一推送：流式期间的静默增量（message_append_quiet）在这里一次性到达前端。
        emit_update(cell);
    }
}
/// 构造 Claude 热切换控制帧；`permission_mode` 值校验后返回给 set_permission_mode。
fn claude_host_control_request(config_id: &str, value: &str, request_id: &str) -> Option<(String, Value, &'static str)> {
    let (kind, request) = match config_id {
        "model" => {
            let model = if value.trim().is_empty() || value == "default" { Value::Null } else { json!(value) };
            ("set_model", json!({"subtype":"set_model","model":model}))
        }
        "reasoning_effort" => {
            let level = if value.trim().is_empty() || value == "default" { Value::Null } else { json!(value) };
            ("apply_flag_settings", json!({"subtype":"apply_flag_settings","settings":{"effortLevel":level}}))
        }
        "permission_mode" if approval::is_valid_permission_mode_value(value) => {
            ("set_permission_mode", json!({"subtype":"set_permission_mode","mode":value}))
        }
        _ => return None,
    };
    let id = request_id.to_string();
    Some((id.clone(), json!({"type":"control_request","request_id":id,"request":request}), kind))
}

const MAX_CODEX_COMMAND_OUTPUT_BYTES: usize = 512 * 1024;

#[derive(Default)]
struct CodexCommandOutput {
    message_key: String,
    command: String,
    output: String,
    running: bool,
}

fn cap_command_output(output: &mut String) -> bool {
    if output.len() <= MAX_CODEX_COMMAND_OUTPUT_BYTES {
        return false;
    }
    let excess = output.len() - MAX_CODEX_COMMAND_OUTPUT_BYTES;
    let mut cut = excess;
    while cut < output.len() && !output.is_char_boundary(cut) {
        cut += 1;
    }
    output.drain(..cut);
    true
}
#[derive(Default)]
struct CodexOutputState {
    thread_id: Option<String>,
    turn_id: Option<String>,
    completed_items: HashSet<String>,
    commands: HashMap<String, CodexCommandOutput>,
    mcp_tools: HashMap<String, String>,
    mcp_progress: HashMap<String, String>,
    finished: bool,
    usage: usage::CodexUsageTracker,
}
impl CodexOutputState {
    fn accepts(&self, params: &Value) -> bool {
        if let (Some(expected), Some(actual)) = (self.thread_id.as_deref(), params["threadId"].as_str()) {
            if expected != actual { return false; }
        }
        let actual_turn = params["turnId"].as_str().or_else(|| params["turn"]["id"].as_str());
        if let (Some(expected), Some(actual)) = (self.turn_id.as_deref(), actual_turn) {
            if expected != actual { return false; }
        }
        true
    }
    fn item(&mut self, cell: &Cell, turn: &str, item: &Value, completed: bool) {
        let Some(id) = item["id"].as_str().filter(|id| !id.is_empty()) else { return; };
        // unified exec 的工具调用可以先返回，但 PTY 仍在后台执行；此时条目还不是最终快照。
        let final_item = completed && !(item["type"] == "commandExecution" && item["status"] == "inProgress");
        if !final_item && self.completed_items.contains(id) { return; }
        if final_item { self.completed_items.insert(id.into()); }
        let key = format!("{turn}-item-{id}");
        match item["type"].as_str().unwrap_or("") {
            "agentMessage" if completed => message(cell, &key, "assistant", item["text"].as_str().unwrap_or(""), false),
            "commandExecution" => {
                let command = self.commands.entry(id.into()).or_default();
                if command.message_key.is_empty() {
                    command.message_key = key.clone();
                }
                let card_key = command.message_key.clone();
                command.running = !final_item;
                if let Some(text) = item["command"].as_str() { command.command = text.into(); }
                if let Some(output) = item["aggregatedOutput"].as_str() {
                    if completed || command.output.is_empty() { command.output = output.into(); }
                }
                let name = if command.command.is_empty() { "执行命令" } else { &command.command };
                cap_command_output(&mut command.output);
                message_tool_running(cell, &card_key, &format!("{name}\n{}", command.output), command.running);
            }
            "mcpToolCall" => {
                let server = item["server"].as_str().unwrap_or("MCP");
                let tool = item["tool"].as_str().unwrap_or("tool");
                let title = format!("MCP · {server}.{tool}");
                let mut body = String::new();
                if !item["arguments"].is_null() { body.push_str(&format!("\n参数：{}", item["arguments"])); }
                let mut result_text = String::new();
                if let Some(content) = item["result"]["content"].as_array() {
                    let texts: Vec<&str> = content.iter().filter_map(|entry| entry["text"].as_str()).collect();
                    if !texts.is_empty() { result_text = texts.join("\n"); }
                }
                if result_text.is_empty() {
                    if let Some(structured) = item["result"].get("structuredContent").filter(|v| !v.is_null()) {
                        result_text = structured.to_string();
                    }
                }
                if result_text.is_empty() {
                    if let Some(err) = item["error"].get("message").and_then(Value::as_str) { result_text = format!("错误：{err}"); }
                    else if item["error"].is_object() { result_text = format!("错误：{}", item["error"]); }
                }
                if !result_text.is_empty() {
                    body.push('\n');
                    body.push_str(&truncate_chars(&result_text, 12000));
                }
                self.mcp_tools.insert(id.into(), format!("{title}{body}"));
                if final_item { self.mcp_progress.remove(id); }
                let text = self.mcp_card_text(id);
                message_tool_running(cell, &key, &text, !final_item);
            }
            "dynamicToolCall" => {
                let tool = item["tool"].as_str().unwrap_or("动态工具");
                let running = !final_item || item["status"].as_str() == Some("inProgress");
                let mut lines = vec![format!("动态工具 · {tool}")];
                if !item["arguments"].is_null() { lines.push(format!("参数：{}", item["arguments"])); }
                if let Some(contents) = item["contentItems"].as_array() {
                    for entry in contents {
                        if let Some(text) = entry["text"].as_str() { lines.push(truncate_chars(text, 4000)); }
                    }
                }
                message_tool_running(cell, &key, &lines.join("\n"), running);
            }
            "fileChange" => {
                let summary = format_file_change_text(&item["changes"]);
                message(cell, &key, "tool", &summary, false);
            }
            "collabAgentToolCall" => {
                message(cell, &key, "tool", &format!("协作任务：{}\n{}", item["tool"].as_str().unwrap_or("子任务"),
                    item.get("agentsStates").unwrap_or(&Value::Null)), false);
            }
            _ => {}
        }
    }
    fn mcp_card_text(&self, id: &str) -> String {
        let base = self.mcp_tools.get(id).cloned().unwrap_or_else(|| "MCP 工具调用".into());
        match self.mcp_progress.get(id).filter(|p| !p.is_empty()) {
            Some(progress) => format!("{base}\n进度：{progress}"),
            None => base,
        }
    }
}
fn format_file_change_text(changes: &Value) -> String {
    let mut lines = vec!["文件变更".to_string()];
    if let Some(arr) = changes.as_array() {
        for change in arr {
            if let Some(path) = change["path"].as_str() {
                let diff = change["diff"].as_str().unwrap_or("");
                let adds = diff.lines().filter(|l| l.starts_with('+') && !l.starts_with("+++")).count();
                let dels = diff.lines().filter(|l| l.starts_with('-') && !l.starts_with("---")).count();
                if adds > 0 || dels > 0 { lines.push(format!("{path}（+{adds} -{dels}）")); }
                else { lines.push(path.to_string()); }
            }
        }
    }
    if lines.len() == 1 { lines.push(changes.to_string()); }
    lines.join("\n")
}
fn apply_codex_event(cell: &Cell, turn: &str, state: &mut CodexOutputState, value: &Value) -> Result<bool> {
    let method = value["method"].as_str().unwrap_or(""); let params = &value["params"];
    if !state.accepts(params) {
        // 上一回合启动的后台命令可以在新回合期间继续输出，只接收已知命令的事件。
        if state.thread_id.as_deref() != params["threadId"].as_str() { return Ok(false); }
        let id = params["itemId"].as_str().or_else(|| params["item"]["id"].as_str());
        if !id.is_some_and(|id| state.commands.contains_key(id))
            || !(method == "item/commandExecution/outputDelta" || matches!(method, "item/started" | "item/completed") && params["item"]["type"] == "commandExecution") {
            return Ok(false);
        }
    }
    update_usage(cell, |data| state.usage.observe(data, value));
    match method {
        "turn/started" => {
            state.finished = false;
            if state.turn_id.is_none() { state.turn_id = params["turn"]["id"].as_str().map(str::to_string); }
        }
        "item/agentMessage/delta" | "item/commandExecution/outputDelta" => {
            let Some(id) = params["itemId"].as_str().filter(|id| !id.is_empty()) else { return Ok(false); };
            // 完成快照是最终内容，迟到或重放的增量不能再追加到已完成的条目。
            if state.completed_items.contains(id) { return Ok(false); }
            let text = params["delta"].as_str().unwrap_or("");
            let key = format!("{turn}-item-{id}");
            if method == "item/agentMessage/delta" {
                thinking_finish(cell);
                message(cell, &key, "assistant", text, true);
            } else {
                let command = state.commands.entry(id.into()).or_default();
                if command.message_key.is_empty() {
                    command.message_key = key.clone();
                }
                let card_key = command.message_key.clone();
                command.running = true;
                command.output.push_str(text);
                cap_command_output(&mut command.output);
                let name = if command.command.is_empty() { "执行命令" } else { &command.command };
                // 统一按累计快照写入并维护 tool_running：避免截断或乱序增量导致前端输出错位。
                message_tool_running(cell, &card_key, &format!("{name}\n{}", command.output), command.running);
            }
        }
        "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
            let delta = params["delta"].as_str().unwrap_or("");
            if !delta.is_empty() {
                thinking_append_quiet(cell, delta);
                emit_update(cell);
            }
        }
        "item/mcpToolCall/progress" => {
            if let Some(id) = params["itemId"].as_str().filter(|id| !id.is_empty()) {
                if state.completed_items.contains(id) { return Ok(false); }
                let progress = params["message"].as_str().unwrap_or("").trim().to_string();
                let short: String = progress.chars().take(500).collect();
                state.mcp_progress.insert(id.into(), short);
                if state.mcp_tools.contains_key(id) {
                    let text = state.mcp_card_text(id);
                    message_tool_running(cell, &format!("{turn}-item-{id}"), &text, true);
                }
            }
        }
        "item/started" | "item/completed" => state.item(cell, turn, &params["item"], method == "item/completed"),
        "turn/plan/updated" => {
            if let Some(items) = params["plan"].as_array() {
                let todos: Vec<AiTodo> = items.iter().filter_map(|item| {
                    let content = item["step"].as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?
                        .to_string();
                    let status = normalize_todo_status(item["status"].as_str())
                        .unwrap_or_else(|| "pending".into());
                    Some(AiTodo { id: None, content, status, active_form: None, owner_agent: None, })
                }).collect();
                update(cell, |data| data.todos = todos);
            }
        }
        "turn/completed" => {
            state.finished = true;
            // Codex 0.178+ 的 turn.items 是 Summary 投影（只含末条 agentMessage 或空列表），
            // 不含仍在后台执行的 commandExecution；后台命令只能由各自的 item/completed 收尾，
            // 不能在这里一刀切标记完成，否则会把仍在运行的后台命令误判为已完成。
            if let Some(items) = params["turn"]["items"].as_array() {
                for item in items { state.item(cell, turn, item, true); }
            }
            return match params["turn"]["status"].as_str().unwrap_or("") {
                "completed" => Ok(true), "interrupted" => Err("已中断".into()),
                _ => Err(params["turn"]["error"]["message"].as_str().unwrap_or("Codex 执行失败").into()),
            };
        }
        "error" if params["willRetry"] != true => return Err(params["error"]["message"].as_str().unwrap_or("Codex 执行失败").into()),
        _ => {}
    }
    Ok(false)
}
#[derive(Default)]
struct CodexBackgroundState {
    known_agents: HashSet<String>,
    running_agents: HashSet<String>,
    completed_items: HashSet<String>,
}
impl CodexBackgroundState {
    fn agent_status(&mut self, cell: &Cell, turn: &str, id: &str, status: &str, detail: &str) {
        self.known_agents.insert(id.into());
        if matches!(status, "running" | "pendingInit" | "active") { self.running_agents.insert(id.into()); }
        else if matches!(status, "idle" | "completed" | "interrupted" | "errored" | "shutdown" | "notFound" | "notLoaded" | "systemError") {
            let was_running = self.running_agents.remove(id);
            if was_running || !detail.is_empty() {
                let label = if matches!(status, "idle" | "completed") { "子任务已完成" } else { "子任务已结束" };
                message(cell, &format!("{turn}-agent-{id}"), "tool", &format!("{label}\n{detail}"), false);
            }
        }
    }
    fn observe(&mut self, cell: &Cell, turn: &str, main: &str, value: &Value) {
        let params = &value["params"];
        let method = value["method"].as_str().unwrap_or("");
        let source = params["thread"]["source"]["subAgent"]["thread_spawn"]["parent_thread_id"].as_str();
        if method == "thread/started" && source.is_some_and(|id| id == main || self.known_agents.contains(id)) {
            if let Some(id) = params["thread"]["id"].as_str() { self.known_agents.insert(id.into()); }
        }
        let Some(thread_id) = params["threadId"].as_str() else { return; };
        if self.known_agents.contains(thread_id) {
            if method == "thread/status/changed" {
                self.agent_status(cell, turn, thread_id, params["status"]["type"].as_str().unwrap_or(""), "");
            }
            if method == "turn/completed" {
                let detail = params["turn"]["items"].as_array().map(|items| items.iter().filter(|item| item["type"] == "agentMessage")
                    .filter_map(|item| item["text"].as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default();
                self.agent_status(cell, turn, thread_id, params["turn"]["status"].as_str().unwrap_or(""), &detail);
            }
        }
        if thread_id != main { return; }
        if matches!(method, "item/started" | "item/completed") {
            self.item(cell, turn, &params["item"], method == "item/completed");
        }
        if method == "turn/completed" {
            if let Some(items) = params["turn"]["items"].as_array() { for item in items { self.item(cell, turn, item, true); } }
        }
    }
    fn item(&mut self, cell: &Cell, turn: &str, item: &Value, completed: bool) {
        if let Some(id) = item["id"].as_str() {
            if self.completed_items.contains(id) { return; }
            if completed { self.completed_items.insert(id.into()); }
        }
        match item["type"].as_str().unwrap_or("") {
            "collabAgentToolCall" => {
                if matches!(item["tool"].as_str(), Some("spawnAgent" | "resumeAgent" | "sendInput" | "followupTask"))
                    && item["status"] != "failed" && item["status"] != "interrupted" {
                    if let Some(ids) = item["receiverThreadIds"].as_array() {
                        for id in ids.iter().filter_map(Value::as_str) { self.agent_status(cell, turn, id, "running", ""); }
                    }
                }
                if let Some(states) = item["agentsStates"].as_object() {
                    for (id, state) in states { self.agent_status(cell, turn, id, state["status"].as_str().unwrap_or(""), state["message"].as_str().unwrap_or("")); }
                }
            }
            "subAgentActivity" => {
                if let Some(id) = item["agentThreadId"].as_str() {
                    let status = match item["kind"].as_str().unwrap_or("") { "started" | "interacted" => "running", "completed" => "completed", "interrupted" => "interrupted", _ => "" };
                    self.agent_status(cell, turn, id, status, "");
                }
            }
            _ => {},
        }
    }
    fn running(&self, state: &CodexOutputState) -> bool {
        !self.running_agents.is_empty() || state.commands.values().any(|command| command.running)
    }
}
/// 判断 turn/steer 的错误是否属于「回合已结束或 turn 不匹配」，可在不回退用户消息的前提下改走新回合。
fn finish_codex_compact_status(cell: &Cell, state: &CodexOutputState, background: &CodexBackgroundState) {
    if let Ok(mut data) = cell.data.lock() {
        thinking_clear(&mut data);
        data.status = if background.running(state) { "background".into() } else { "idle".into() };
        touch(&mut data);
        data.result_revision = data.revision;
    }
    emit_update_immediate(cell);
}

/// 按会话级 `plan_mode` / `permission_mode` 覆写 Codex RPC 权限；仅在未设置会话级覆写时回落全局权限。
fn apply_codex_session_permissions(
    params: &mut Value,
    session: &AiSession,
    permissions: &super::ai_permission_service::NativePermissions,
    is_turn: bool,
) {
    if session.plan_mode {
        params["approvalPolicy"] = json!("on-request");
        if !is_turn {
            params["sandbox"] = json!("read-only");
        }
        return;
    }
    if let Some(perm_mode) = session.permission_mode.as_deref() {
        match perm_mode {
            "bypassPermissions" => {
                params["approvalPolicy"] = json!("never");
                if !is_turn {
                    params["sandbox"] = json!("danger-full-access");
                }
            }
            "acceptEdits" => {
                params["approvalPolicy"] = json!("on-failure");
                if !is_turn {
                    params["sandbox"] = json!("workspace-write");
                }
            }
            _ => {
                params["approvalPolicy"] = json!("on-request");
                if !is_turn {
                    params["sandbox"] = json!("workspace-write");
                }
            }
        }
        return;
    }
    if is_turn {
        permissions.apply_turn(params);
    } else {
        permissions.apply_thread(params);
    }
}

fn codex_steer_should_restart_turn(error: &Value) -> bool {
    let message = error["message"].as_str().unwrap_or("").to_ascii_lowercase();
    let compact: String = message.chars().filter(|c| !c.is_whitespace() && *c != '_').collect();
    compact.contains("noactiveturn") || compact.contains("expectedturn") || compact.contains("turnmismatch")
        || message.contains("no active turn") || message.contains("expected turn") || message.contains("not active")
}
fn codex_request(stdin: &mut impl Write, next_id: &mut u64, method: &str, params: Value) -> Result<u64> {
    let id = *next_id;
    *next_id += 1;
    write_json(stdin, json!({"id":id,"method":method,"params":params}))?;
    Ok(id)
}
fn codex_status(cell: &Cell, state: &CodexOutputState, background: &CodexBackgroundState, request_id: Option<&str>, submitting: bool) {
    let mut immediate = false;
    let mut changed = false;
    if let Ok(mut data) = cell.data.lock() {
        // 发送接口可能刚接纳了下一条消息，旧回合的迟到事件不能把它改回空闲。
        if active_request_id(&data) != request_id || data.status == "stopping" || data.status == "forceStopped" { return; }
        let status = if !data.approvals.is_empty() { "approval" } else if submitting || !state.finished { "running" }
            else if background.running(state) { "background" } else { "idle" };
        if data.status != status {
            if status == "idle" { thinking_clear(&mut data); }
            data.status = status.into(); touch(&mut data);
            if status == "idle" { data.result_revision = data.revision; }
            immediate = status != "running";
            changed = true;
        }
    }
    if changed {
        if immediate { emit_update_immediate(cell); } else { emit_update(cell); }
    }
}
fn codex_default_slash_catalog() -> SlashCatalog {
    let mut catalog = SlashCatalog {
        skills: Vec::new(),
        slash_commands: ["review", "compact", "clear", "plan", "diff", "status", "init", "model", "mcp", "fork", "fast", "help"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        terminal_slash_commands: Vec::new(),
        descriptions: Default::default(),
    };
    merge_builtin_slash_commands(&mut catalog, "codex");
    catalog
}

fn parse_codex_skills_catalog(result: &Value) -> SlashCatalog {
    let mut catalog = codex_default_slash_catalog();
    let mut push_skill = |entry: &Value| {
        if entry["enabled"] == false {
            return;
        }
        let Some(name) = entry["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        let normalized = name.trim_start_matches('/').trim_start_matches('$').to_string();
        if normalized.is_empty() {
            return;
        }
        if !catalog.skills.contains(&normalized) {
            catalog.skills.push(normalized.clone());
        }
        if !catalog.slash_commands.contains(&normalized) {
            catalog.slash_commands.push(normalized.clone());
        }
        let desc = entry["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                entry["interface"]["shortDescription"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        if let Some(d) = desc {
            catalog.descriptions.insert(normalized, d.to_string());
        }
    };

    if let Some(groups) = result["data"].as_array() {
        for group in groups {
            if let Some(skills) = group["skills"].as_array() {
                for entry in skills {
                    push_skill(entry);
                }
            }
        }
    }
    catalog
}

fn run_codex(cell: &Cell, session: &AiSession, prompt: Option<&PendingInput>, permissions: &super::ai_permission_service::NativePermissions, stdin: &mut impl Write,
    controls: mpsc::Receiver<Control>, output: mpsc::Receiver<Result<Value>>, errors: Arc<Mutex<String>>, worker_id: u64, signal: &WorkerSignal) -> Result<WorkerExit> {
    let mut checkpoint = Instant::now(); let mut turn = Uuid::new_v4().to_string();
    let mut last_persisted = session.revision;
    let mut pending: HashMap<String, (Value, String)> = HashMap::new();
    let mut state = CodexOutputState { thread_id: session.thread_id.clone(), finished: prompt.is_none(), ..Default::default() };
    let mut background = CodexBackgroundState::default();
    let mut next_id = 2;
    let mut config_request = None;
    let mut skills_request: Option<u64> = None;
    let mut decision_instructions = approval::codex_decision_instructions(None);
    let mut resume_request = None;
    let mut turn_request = None;
    let mut steer_requests: HashMap<u64, PendingInput> = HashMap::new();
    let mut compact_pending = false;
    let mut compact_request: Option<u64> = None;
    let mut compact_turn_active = false;
    // 预热线程在首轮 turn/start 前只有内存状态，没有可供 thread/resume 的 rollout。
    // 握手就绪与可从磁盘恢复是两个状态，不能仅凭 threadId 判断。
    let mut thread_ready = false;
    let mut thread_has_rollout = session.thread_id.is_some();
    let mut queued_prompts: std::collections::VecDeque<PendingInput> = match prompt {
        Some(p) => std::collections::VecDeque::from([p.clone()]),
        None => std::collections::VecDeque::new(),
    };
    let mut request_id = if prompt.is_some() { active_request_id(session).map(str::to_string) } else { None };
    let mut agent_queries: HashMap<u64, String> = HashMap::new();
    let mut agent_checkpoint = Instant::now();
    let mut settle_at: Option<Instant> = None;
    let mut idle_since = None;
    // 主回合（不含后台命令 / 子代理输出）最近一次真实进展的时间。
    // 判停只认它，避免后台刷日志把卡死的主回合一直拖着显示「思考中」。
    let mut turn_progress = Instant::now();
    if prompt.is_some() {
        if let Ok(mut data) = cell.data.lock() { usage::begin_turn(&mut data); state.usage.start(&mut data); }
    }
    loop {
        signal.check()?;
        while let Ok(control) = controls.try_recv() {
            match control {
                Control::Stop => return Err("已中断".into()),
                Control::ForceStop => return Ok(WorkerExit::Forced),
                Control::Retire => return Ok(WorkerExit::Retired),
                Control::Message { text, request_id: accepted_id, images } => {
                    request_id = Some(accepted_id.clone());
                    if !thread_ready || resume_request.is_some() || turn_request.is_some() {
                        // 握手 / resume / turn/start 仍在途：入队等待，不覆写已有队列也不清空正在启动的回合状态。
                        if !thread_ready {
                            state.finished = false;
                            if let Ok(mut data) = cell.data.lock() { usage::begin_turn(&mut data); state.usage.start(&mut data); }
                        }
                        queued_prompts.push_back(PendingInput { text, request_id: accepted_id, images });
                        turn_progress = Instant::now();
                        continue;
                    }
                    let id = state.thread_id.as_deref().ok_or("Codex 未返回会话标识")?;
                    if !state.finished && state.turn_id.is_some() {
                        // 原生插话走专用 turn/steer，并带 expectedTurnId 前置条件：若回合实际已结束，
                        // app-server 返回明确错误而非悄悄另起新回合，由响应分支回退新回合。
                        let expected = state.turn_id.clone().unwrap_or_default();
                        let params = json!({
                            "threadId": id, "expectedTurnId": expected,
                            "clientUserMessageId": accepted_id,
                            "input": codex_user_input(&text, &images),
                        });
                        let rpc_id = codex_request(stdin, &mut next_id, "turn/steer", params)?;
                        steer_requests.insert(rpc_id, PendingInput { text, request_id: accepted_id, images });
                    } else {
                        queued_prompts.push_back(PendingInput { text, request_id: accepted_id, images });
                    }
                    turn_progress = Instant::now();
                }
                Control::Compact => { compact_pending = true; }
                Control::SetConfigOption { .. } => {}
                Control::Approval(answer) => {
                    if let Some((id, method)) = pending.remove(&answer.approval_id) {
                        let result = approval::codex_response(&method, &answer);
                        write_json(stdin, json!({"id":id,"result":result}))?;
                        update(cell, |data| { data.approvals.retain(|a| a.id != answer.approval_id); });
                        turn_progress = Instant::now();
                    }
                }
            }
        }
        if settle_at.is_some_and(|deadline| Instant::now() >= deadline) {
            settle_at = None;
            update(cell, |data| { state.usage.completed(data); usage::finish_turn(data); });
            codex_status(cell, &state, &background, request_id.as_deref(), resume_request.is_some() || turn_request.is_some());
            persist(cell)?;
        }
        // 原生 /goal 会在最终答复后自行发起新回合。等待外部异步子任务时不能只靠提示词，
        // 必须在消费下一个自动 turn/started 前回收空闲主控；保留 goal 与 thread，结果回流后再恢复。
        if thread_ready && state.finished && !background.running(&state) && pending.is_empty()
            && queued_prompts.is_empty() && steer_requests.is_empty()
            && resume_request.is_none() && turn_request.is_none()
            && !compact_pending && compact_request.is_none() && !compact_turn_active
            && retire_codex_for_delegation_wait(cell, worker_id, request_id.as_deref(), signal)?
        {
            return Ok(WorkerExit::Retired);
        }
        // 原生上下文压缩（thread/compact/start）：不能作为普通文本 "/compact" 发给模型。
        if thread_ready && compact_pending && state.finished && queued_prompts.is_empty()
            && resume_request.is_none() && turn_request.is_none() && steer_requests.is_empty()
            && compact_request.is_none() && !compact_turn_active
        {
            let id = state.thread_id.as_deref().ok_or("Codex 未返回会话标识")?;
            compact_request = Some(codex_request(stdin, &mut next_id, "thread/compact/start", json!({"threadId":id}))?);
            compact_pending = false;
            compact_turn_active = true;
            // turn_id 清空以便捕获压缩内部自动开启的新 turn id。
            state.turn_id = None;
            state.finished = false;
            turn_progress = Instant::now();
            update(cell, |data| { if data.status == "idle" { data.status = "running".into(); touch(data); } });
            emit_update(cell);
        }
        // 主回合与后台任务全部结束后，先检查是否因配置变更需要退休，再按队首先后启动下一回合。
        if thread_ready && queued_prompts.is_empty() && resume_request.is_none() && turn_request.is_none() && settle_at.is_none()
            && !compact_pending && compact_request.is_none() && !compact_turn_active {
            if retire_for_config_change(cell, worker_id)? {
                return Ok(WorkerExit::Retired);
            }
            if let Some(next) = take_pending_if_idle(cell)? {
                request_id = Some(next.request_id.clone());
                queued_prompts.push_back(next);
                // 新回合刚启动：不重置就会沿用上一轮的计时，直接被判停。
                turn_progress = Instant::now();
            }
        }
        if thread_ready && state.finished && settle_at.is_none() && !compact_turn_active && compact_request.is_none()
            && resume_request.is_none() && turn_request.is_none() && !queued_prompts.is_empty()
        {
            let id = state.thread_id.as_deref().ok_or("Codex 未返回会话标识")?;
            let current_permissions = super::ai_permission_service::for_agent("codex")?;
            turn = Uuid::new_v4().to_string();
            state.completed_items.clear();
            state.commands.retain(|_, cmd| cmd.running);
            background.completed_items.clear();
            state.usage = usage::CodexUsageTracker::default();
            if let Ok(mut data) = cell.data.lock() { usage::begin_turn(&mut data); state.usage.start(&mut data); }
            state.turn_id = None;
            if thread_has_rollout {
                // 已落盘会话仍按原有逻辑刷新线程配置和权限，再提交下一轮。
                // excludeTurns: TB 不消费 resume 返回的全量历史 turns，避免每次恢复都水合整段对话。
                let mut params = json!({"threadId":id,"cwd":session.project_path,"developerInstructions":decision_instructions,"excludeTurns":true});
                apply_codex_session_permissions(&mut params, session, &current_permissions, false);
                if let Some(model) = &session.model { params["model"] = json!(model); }
                resume_request = Some(codex_request(stdin, &mut next_id, "thread/resume", params)?);
            } else if let Some(input) = queued_prompts.pop_front() {
                // 同一 app-server 中的空线程直接开始首轮；resume 会查磁盘并报 no rollout found。
                let mut params = json!({"threadId":id,"input":codex_user_input(&input.text, &input.images)});
                apply_codex_session_permissions(&mut params, session, &current_permissions, true);
                state.usage.submitted();
                state.finished = false;
                turn_request = Some(codex_request(stdin, &mut next_id, "turn/start", params)?);
            }
        }
        if checkpoint.elapsed() > Duration::from_secs(10) {
            persist_if_changed(cell, &mut last_persisted)?;
            checkpoint = Instant::now();
        }
        // 子线程不一定向此连接广播状态，用只读查询补齐完成状态，避免后台标记停留。
        if agent_checkpoint.elapsed() > Duration::from_secs(3) {
            for id in &background.running_agents {
                if !agent_queries.values().any(|pending| pending == id) {
                    let rpc_id = codex_request(stdin, &mut next_id, "thread/read", json!({"threadId":id,"includeTurns":false}))?;
                    agent_queries.insert(rpc_id, id.clone());
                }
            }
            agent_checkpoint = Instant::now();
        }
        if request_id.is_some() {
            codex_status(cell, &state, &background, request_id.as_deref(), resume_request.is_some() || turn_request.is_some() || settle_at.is_some());
        }
        // 回合未结算且长时间无任何输出（模型接口挂起、app-server 静默）时主动判停，
        // 否则 status 永远停在 running，App 端会一直显示「思考中」。等待用户决策不算停滞；
        // 回合已结算、仅后台命令在执行的场景显示为 background，也不在此列。
        //
        // 这里必须用 turn_progress 而不是 last_event：后台命令 / 子代理的输出也会刷新
        // last_event，主回合一旦卡死而它们仍在写日志，判停就永远等不到，手机端会无限「思考中」。
        if (resume_request.is_some() || turn_request.is_some() || settle_at.is_some() || !state.finished)
            && pending.is_empty() && !background.running(&state) && turn_progress.elapsed() > AGENT_STALL_TIMEOUT {
            return Err(format!("Codex 已超过 {} 分钟没有任何主回合进展，任务可能已停止；聊天记录已保留，可重新发送消息继续",
                AGENT_STALL_TIMEOUT.as_secs() / 60));
        }
        let idle_ready = state.finished && !background.running(&state) && pending.is_empty()
            && resume_request.is_none() && turn_request.is_none() && settle_at.is_none() && queued_prompts.is_empty();
        if !idle_ready { idle_since = None; }
        let Some(value) = next_output(&output, &errors)? else {
            if retire_idle_process(cell, worker_id, &mut idle_since, idle_ready)? { return Ok(WorkerExit::Retired); }
            continue;
        };
        idle_since = None;
        if let Some(id) = value["id"].as_u64().filter(|_| value.get("method").is_none()) {
            if let Some(fallback_input) = steer_requests.remove(&id) {
                if value.get("error").is_some() {
                    if codex_steer_should_restart_turn(&value["error"]) {
                        // 回合在我们收到完成通知前已结束：回退按新回合启动，不能丢掉插话内容。
                        state.turn_id = None;
                        state.finished = true;
                        queued_prompts.push_front(fallback_input);
                    } else {
                        return Err(format!("插话失败：{}", value["error"]["message"].as_str().unwrap_or("Codex 拒绝插话")));
                    }
                } else if let Some(tid) = value["result"]["turnId"].as_str().filter(|s| !s.is_empty()) {
                    state.turn_id = Some(tid.to_string());
                }
                continue;
            }
            if Some(id) == compact_request {
                compact_request = None;
                if value.get("error").is_some() {
                    compact_turn_active = false;
                    state.finished = true;
                    settle_at = None;
                    update(cell, |data| { if data.status == "running" { data.status = "idle".into(); touch(data); } });
                    let msg = value["error"]["message"].as_str().unwrap_or("未知错误");
                    message(cell, &format!("compact-error-{id}"), "system", &format!("上下文压缩未启动：{msg}"), false);
                    emit_update_immediate(cell);
                }
                continue;
            }
            if Some(id) == skills_request {
                skills_request = None;
                // skills/list 报错（如目录扫描异常）不中断会话：保留内置/本地合并的命令清单。
                if value.get("error").is_none() {
                    let mut catalog = parse_codex_skills_catalog(&value["result"]);
                    update(cell, |data| {
                        merge_project_skills(&mut catalog, &data.project_path, &data.provider);
                        data.slash_catalog = Some(catalog);
                    });
                }
                continue;
            }
            if let Some(agent_id) = agent_queries.remove(&id) {
                if value.get("error").is_none() {
                    background.agent_status(cell, &turn, &agent_id, value["result"]["thread"]["status"]["type"].as_str().unwrap_or(""), "");
                }
                continue;
            }
        }
        if value.get("error").is_some() {
            let resp_id = value["id"].as_u64();
            let is_lifecycle_rpc = resp_id.is_some_and(|id| {
                id == 1
                    || Some(id) == config_request
                    || Some(id) == resume_request
                    || Some(id) == turn_request
            });
            if is_lifecycle_rpc {
                return Err(value["error"]["message"].as_str().unwrap_or("Codex 请求失败").into());
            }
            eprintln!("[ai_chat_service] ignoring non-lifecycle Codex RPC error (id={resp_id:?}): {}", value["error"]["message"].as_str().unwrap_or("unknown"));
            continue;
        }
        if value["id"] == 1 && value.get("result").is_some() {
            write_json(stdin, json!({"method":"initialized","params":{}}))?;
            // 先写入内置斜杠命令清单，再异步查询 Codex 技能清单（兼容不支持 skills/list 的版本）。
            update(cell, |data| {
                if data.slash_catalog.is_none() {
                    let mut catalog = codex_default_slash_catalog();
                    merge_project_skills(&mut catalog, &data.project_path, &data.provider);
                    data.slash_catalog = Some(catalog);
                }
            });
            skills_request = codex_request(stdin, &mut next_id, "skills/list", json!({"cwds":[session.project_path],"forceReload":false})).ok();
            // 先读取按项目目录合并的配置，再追加客户端指引，避免覆盖用户原有指令。
            config_request = Some(codex_request(stdin, &mut next_id, "config/read", json!({"cwd":session.project_path,"includeLayers":false}))?);
        } else if value["id"].as_u64().is_some_and(|id| Some(id) == config_request) && value.get("result").is_some() {
            config_request = None;
            decision_instructions = approval::codex_decision_instructions(value["result"]["config"]["developer_instructions"].as_str());
            let mut params = json!({"cwd":session.project_path,"developerInstructions":decision_instructions});
            apply_codex_session_permissions(&mut params, session, permissions, false);
            if let Some(model) = &session.model { params["model"] = json!(model); }
            let method = if let Some(id) = &session.thread_id {
                params["threadId"] = json!(id); params["excludeTurns"] = json!(true); "thread/resume"
            } else { params["dynamicTools"] = approval::codex_tools(); "thread/start" };
            resume_request = Some(codex_request(stdin, &mut next_id, method, params)?);
        } else if value["id"].as_u64().is_some_and(|id| Some(id) == resume_request) && value.get("result").is_some() {
            resume_request = None;
            let id = value["result"]["thread"]["id"].as_str().ok_or("Codex 未返回会话标识")?;
            state.thread_id = Some(id.into());
            thread_ready = true;
            // 空线程不能持久化为可恢复 ID：预热后退休 / 重启时必须重新创建，不能 resume。
            if thread_has_rollout {
                update(cell, |data| data.thread_id = Some(id.into())); persist(cell)?;
            }
            if let Some(pending) = queued_prompts.pop_front() {
                let mut params = json!({"threadId":id,"input": codex_user_input(&pending.text, &pending.images)});
                let current_permissions = super::ai_permission_service::for_agent("codex")?;
                apply_codex_session_permissions(&mut params, session, &current_permissions, true);
                state.usage.submitted();
                state.finished = false;
                turn_request = Some(codex_request(stdin, &mut next_id, "turn/start", params)?);
            } else {
                state.finished = true;
            }
        }
        if value["id"].as_u64().is_some_and(|id| Some(id) == turn_request) && value.get("result").is_some() {
            turn_request = None;
            if let Some(id) = value["result"]["turn"]["id"].as_str() { state.turn_id = Some(id.into()); }
        }
        let method = value["method"].as_str().unwrap_or(""); let params = &value["params"];
        if value.get("id").is_some() && !method.is_empty() {
            let details = if method == "item/tool/call" && approval::is_codex_decision_tool(params) {
                match approval::codex_decision_details(params) {
                    Ok(details) => Some(details),
                    Err(error) => {
                        write_json(stdin, json!({"id":value["id"],"result":approval::codex_tool_result(json!({"error":error}), false)}))?;
                        continue;
                    }
                }
            } else if matches!(method, "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
                | "item/tool/requestUserInput") { Some(params.clone()) } else { None };
            if let Some(details) = details {
                if !pending.values().any(|(id, _)| id == &value["id"]) {
                    let id = Uuid::new_v4().to_string(); pending.insert(id.clone(), (value["id"].clone(), method.into()));
                    update(cell, |data| { data.status = "approval".into(); data.approvals.push(AiApproval { id, method: method.into(), details }); });
                }
            } else { write_json(stdin, json!({"id":value["id"],"error":{"code":-32601,"message":"客户端暂不支持此交互请求"}}))?; }
        }
        if method == "skills/changed" {
            // 本地技能文件变更：按当前 cwd 重新拉取技能清单（forceReload 让 app-server 绕过缓存重读磁盘）。
            if skills_request.is_none() {
                skills_request = codex_request(stdin, &mut next_id, "skills/list", json!({"cwds":[session.project_path],"forceReload":true})).ok();
            }
            continue;
        }
        if method == "serverRequest/resolved" {
            let resolved: HashSet<_> = pending.iter().filter(|(_, (id, _))| id == &params["requestId"])
                .map(|(id, _)| id.clone()).collect();
            pending.retain(|id, _| !resolved.contains(id));
            if !resolved.is_empty() { update(cell, |data| data.approvals.retain(|item| !resolved.contains(&item.id))); }
        }
        let Some(main) = state.thread_id.clone() else { continue; };
        background.observe(cell, &turn, &main, &value);
        // turn/start 的 RPC 响应可能早于 rollout 创建；等真正启动事件后再保存可恢复 ID。
        if method == "turn/started" && params["threadId"] == main && !thread_has_rollout {
            thread_has_rollout = true;
            update(cell, |data| data.thread_id = Some(main.clone())); persist(cell)?;
        }
        if method == "turn/started" && params["threadId"] == main && resume_request.is_none()
            && (state.finished || state.turn_id.is_none()) {
            if state.finished {
                settle_at = None;
                // 自动唤醒仍属于最近一次用户输入，沿用累计基线，避免漏算后台处理的消耗。
                update(cell, |data| {
                    if let Some(last) = data.usage.as_mut().and_then(|usage| usage.last_turn.as_mut()) { last.state = "provisional".into(); }
                });
            }
            state.turn_id = params["turn"]["id"].as_str().map(str::to_string);
            state.finished = false;
        }
        // 恢复请求尚未完成时，旧主回合的回复不能冒充新消息的执行结果。
        if resume_request.is_some() && params["threadId"] == main { continue; }
        // 判定主回合是否真的在推进：只认属于当前 turn 的主线程事件。
        // 后台命令与子代理线程的输出（threadId != main / turnId 不符）不算进展。
        if params["threadId"] == main && state.accepts(params) {
            if method == "turn/started" { turn_progress = Instant::now(); }
            else if matches!(method, "item/started" | "item/completed" | "item/agentMessage/delta"
                | "item/commandExecution/outputDelta" | "item/reasoning/summaryTextDelta"
                | "item/reasoning/textDelta" | "item/reasoning/summaryPartAdded" | "turn/plan/updated" | "turn/completed") {
                turn_progress = Instant::now();
            }
        }
        let compact_finished_now = compact_turn_active && method == "turn/completed" && params["threadId"] == main;
        let completed = apply_codex_event(cell, &turn, &mut state, &value)?;
        if compact_finished_now {
            compact_turn_active = false;
        }
        if state.finished && (completed || method == "thread/tokenUsage/updated" && state.accepts(params)) {
            update(cell, |data| state.usage.completed(data));
        }
        if completed {
            state.commands.retain(|_, cmd| cmd.running);
            settle_at = Some(Instant::now() + Duration::from_millis(300));
        }
        codex_status(cell, &state, &background, request_id.as_deref(), resume_request.is_some() || turn_request.is_some() || settle_at.is_some());
        if compact_finished_now {
            // 手动压缩可能没有对应的用户消息 request_id，通用 codex_status 会被防串回合检查跳过，
            // 因此显式落盘并推送 idle/background 终态。
            finish_codex_compact_status(cell, &state, &background);
        }
        if completed { refresh_title(cell, true); persist(cell)?; }
        // turn/completed 仅结束主回合；后台任务继续接收输出，完全空闲后按设置回收进程。
    }
}

/// 应用退出时同时收尾原生 AI 任务，防止留下无主 CLI 子进程。
pub fn shutdown_all() {
    let cells = registry().lock().map(|items| items.values().cloned().collect::<Vec<_>>()).unwrap_or_default();
    for cell in cells {
        if let Ok(control) = cell.control.lock() {
            if let Some(worker) = control.as_ref() {
                // 空闲与运行中的会话都同步 stop（立即对进程树发终止信号），不能只往
                // mpsc 塞 Retire 等 worker 轮询：worker 还没 Drop Process，app.exit(0)
                // 就会把整个进程结束，留下孤儿 CLI。
                worker.signal.stop();
                let idle = cell.data.lock().map(|data| data.status == "idle").unwrap_or(false);
                if idle {
                    let _ = worker.tx.send(Control::Retire);
                } else {
                    let _ = worker.tx.send(Control::Stop);
                }
            }
        }
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while RUNNING.load(Ordering::Relaxed) > 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
}


