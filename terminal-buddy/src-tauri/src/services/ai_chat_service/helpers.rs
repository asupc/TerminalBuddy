fn acp_effort_option(opt: &AiConfigOption) -> bool {
    let id = opt.id.to_ascii_lowercase();
    opt.category.as_deref() == Some("thought_level") || id == "thought_level" || id.contains("effort") || id.contains("reason")
}

// 模型切换可能改变可选档位，必须使用切换后的响应，不能用缓存里的 configId 或硬编码强度。
fn acp_startup_config(options: &[AiConfigOption], model: Option<&str>, effort: Option<&str>) -> Result<Option<(String, String)>> {
    if let Some(model) = model.filter(|m| !m.is_empty()) {
        if acp::current_model_from_options(options).as_deref() != Some(model) {
            let id = options.iter().find(|o| o.category.as_deref() == Some("model") || o.id == "model")
                .map(|o| o.id.as_str()).unwrap_or("model");
            return Ok(Some((id.into(), model.into())));
        }
    }
    if let Some(effort) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        let opt = options.iter().find(|o| acp_effort_option(o)).ok_or("所选 Antigravity 模型未提供思考强度选项")?;
        if opt.current_value != effort {
            if !opt.options.iter().any(|choice| choice.value == effort) {
                return Err(format!("所选 Antigravity 模型不支持思考强度 {effort}，请重新选择"));
            }
            return Ok(Some((opt.id.clone(), effort.into())));
        }
    }
    Ok(None)
}

fn confirmed_acp_options(value: &Value, config_id: &str, expected: &str) -> Result<Vec<AiConfigOption>> {
    if let Some(err) = value.get("error") {
        return Err(format!("Antigravity 设置 {config_id} 失败：{}", err["message"].as_str().unwrap_or("ACP 拒绝了配置")));
    }
    let options = acp::parse_config_options(&value["result"]);
    if !options.iter().any(|o| o.id == config_id && o.current_value == expected) {
        return Err(format!("Antigravity 未确认配置 {config_id}={expected}，请重新选择"));
    }
    Ok(options)
}

/// ACP（Agent Client Protocol）v1 常驻会话循环：
/// 完成 initialize → session/load（或 session/new）→ session/prompt，
/// 回合结束后保持子进程存活，继续接收后续排队消息与 `session/set_config_option` 热切请求。
fn run_acp(
    cell: &Cell,
    session: &AiSession,
    prompt: Option<&PendingInput>,
    permissions: &super::ai_permission_service::NativePermissions,
    acp_mcp_servers: &[Value],
    orchestrate_envelope: bool,
    stdin: &mut impl Write,
    controls: mpsc::Receiver<Control>,
    output: mpsc::Receiver<Result<Value>>,
    errors: Arc<Mutex<String>>,
    worker_id: u64,
    signal: &WorkerSignal,
) -> Result<WorkerExit> {
    let mut next_id: u64 = 2;
    let mut load_request: Option<u64> = None;
    let mut resume_request: Option<u64> = None;
    let mut new_request: Option<u64> = None;
    let mut prompt_request: Option<u64> = None;
    let mut prompt_input_id = prompt.map(|p| p.request_id.clone());
    let mut session_id: Option<String> = None;
    struct AcpPromptQueueGuard<'a> {
        cell: &'a Cell,
        queue: std::collections::VecDeque<PendingInput>,
    }
    impl std::ops::Deref for AcpPromptQueueGuard<'_> {
        type Target = std::collections::VecDeque<PendingInput>;
        fn deref(&self) -> &Self::Target { &self.queue }
    }
    impl std::ops::DerefMut for AcpPromptQueueGuard<'_> {
        fn deref_mut(&mut self) -> &mut Self::Target { &mut self.queue }
    }
    impl Drop for AcpPromptQueueGuard<'_> {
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
    let mut queued_prompts = AcpPromptQueueGuard {
        cell,
        queue: match prompt {
            Some(pending) => std::collections::VecDeque::from([pending.clone()]),
            None => std::collections::VecDeque::new(),
        },
    };
    let mut turn = Uuid::new_v4().to_string();
    let mut pending_approvals: HashMap<String, AcpPermissionRequest> = HashMap::new();
    let mut pending_elicitations: HashMap<String, acp::AcpElicitationRequest> = HashMap::new();
    let mut tool_snapshots: HashMap<String, Value> = HashMap::new();
    let mut checkpoint = Instant::now();
    let mut last_persisted = session.revision;
    let mut replaying_load = false;
    let mut load_fallback_new = false;
    let mut desired_model = session.model.clone();
    // 请求 ID、动态配置 ID、期望值。握手完成前禁止发送派发文本。
    let mut startup_config: Option<(u64, String, String)> = None;
    let mut startup_steps = 0;
    let mut deferred_config_options: Vec<(String, String)> = Vec::new();
    let mut idle_since: Option<Instant> = None;
    let mut turn_progress = Instant::now();
    let acp_mcp_servers = acp_mcp_servers.to_vec();
    let mut envelope_pending = orchestrate_envelope;
    let wrap_first_prompt = |text: &str, pending_flag: &mut bool| -> String {
        if *pending_flag {
            *pending_flag = false;
            crate::services::ai_orchestrator_mcp::wrap_acp_prompt_envelope(text, session.delegated_from.is_some())
        } else {
            text.to_string()
        }
    };

    let mut alloc_id = || {
        let id = next_id;
        next_id += 1;
        id
    };

    if prompt.is_some() {
        if let Ok(mut data) = cell.data.lock() {
            usage::begin_turn(&mut data);
        }
    }

    loop {
        signal.check()?;
        while let Ok(control) = controls.try_recv() {
            match control {
                Control::Stop => {
                    if let Some(sid) = session_id.as_deref() {
                        let _ = write_json(stdin, acp::session_cancel_notification(sid));
                    }
                    return Err("已中断".into());
                }
                Control::ForceStop => return Ok(WorkerExit::Forced),
                Control::Retire => {
                    if let Some(sid) = session_id.as_deref() {
                        let close_id = alloc_id();
                        let _ = write_json(stdin, acp::session_close_request(close_id, sid));
                    }
                    return Ok(WorkerExit::Retired);
                }
                Control::Compact => {}
                Control::SetConfigOption { config_id, value } => {
                    if let Some(sid) = session_id.as_deref() {
                        if prompt_request.is_none() && startup_config.is_none() {
                            let req_id = alloc_id();
                            write_json(stdin, acp::session_set_config_option_request(req_id, sid, &config_id, &value))?;
                        } else {
                            // 运行中修改配置：暂存到当前回合结束后、下一次用户消息发送前再下发，不打断当前回合。
                            if let Some(existing) = deferred_config_options.iter_mut().find(|(k, _)| k == &config_id) {
                                existing.1 = value;
                            } else {
                                deferred_config_options.push((config_id, value));
                            }
                        }
                    } else if config_id == "model" {
                        desired_model = Some(value);
                    } else if let Some(existing) = deferred_config_options.iter_mut().find(|(k, _)| k == &config_id) {
                        existing.1 = value;
                    } else {
                        deferred_config_options.push((config_id, value));
                    }
                }
                Control::Message { text, request_id, images } => {
                    queued_prompts.push_back(PendingInput { text, request_id, images });
                }
                Control::Approval(answer) => {
                    let mut handled = false;
                    if let Some(req) = pending_approvals.remove(&answer.approval_id) {
                        write_json(stdin, req.response(&answer))?;
                        handled = true;
                    } else if let Some(req) = pending_elicitations.remove(&answer.approval_id) {
                        let payload = req.response(&answer).unwrap_or_else(|_| req.decline_response());
                        write_json(stdin, payload)?;
                        handled = true;
                    }
                    if handled {
                        update(cell, |data| {
                            data.approvals.retain(|item| item.id != answer.approval_id);
                            if data.status == "approval" && data.approvals.is_empty() {
                                data.status = "running".into();
                            }
                        });
                        turn_progress = Instant::now();
                    }
                }
            }
        }

        if session_id.is_some() && startup_config.is_none() && load_request.is_none() && resume_request.is_none() && new_request.is_none() && prompt_request.is_none() {
            if retire_for_config_change(cell, worker_id)? {
                return Ok(WorkerExit::Retired);
            }
            if !deferred_config_options.is_empty() {
                if let Some(sid) = session_id.as_deref() {
                    for (cfg_id, cfg_val) in deferred_config_options.drain(..) {
                        let req_id = alloc_id();
                        let _ = write_json(stdin, acp::session_set_config_option_request(req_id, sid, &cfg_id, &cfg_val));
                    }
                }
            }
            let queue_paused = cell.data.lock().map(|d| d.queue_paused).unwrap_or(false);
            let next_prompt = if !queue_paused {
                match queued_prompts.pop_front() {
                    Some(pending) => {
                        update(cell, |data| {
                            data.status = "running".into();
                            usage::begin_turn(data);
                        });
                        Some(pending)
                    }
                    None => take_pending_for_acp(cell)?,
                }
            } else {
                None
            };
            if let Some(next) = next_prompt {
                turn = Uuid::new_v4().to_string();
                tool_snapshots.clear();
                let sid = session_id.as_deref().unwrap_or_default();
                let prompt_text = if load_fallback_new {
                    load_fallback_new = false;
                    build_acp_handoff_prompt(cell, &next)
                } else {
                    next.text.clone()
                };
                let prompt_text = wrap_first_prompt(&prompt_text, &mut envelope_pending);
                let req_id = alloc_id();
                let payload = match acp::session_prompt_request(req_id, sid, &prompt_text, &next.images) {
                    Ok(p) => p,
                    Err(err) => {
                        queued_prompts.push_front(next);
                        return Err(err);
                    }
                };
                if let Err(err) = write_json(stdin, payload) {
                    queued_prompts.push_front(next);
                    return Err(err);
                }
                prompt_request = Some(req_id);
                prompt_input_id = Some(next.request_id.clone());
                idle_since = None;
                turn_progress = Instant::now();
            } else if idle_since.is_none() {
                idle_since = Some(Instant::now());
            }
        }

        if checkpoint.elapsed() >= Duration::from_secs(2) {
            let current_rev = cell.data.lock().map(|d| d.revision).unwrap_or(last_persisted);
            if current_rev > last_persisted {
                persist(cell)?;
                last_persisted = current_rev;
            }
            checkpoint = Instant::now();
        }

        let Some(value) = next_output(&output, &errors)? else {
            let idle_ready = session_id.is_some() && startup_config.is_none()
                && load_request.is_none()
                && resume_request.is_none()
                && new_request.is_none()
                && prompt_request.is_none()
                && queued_prompts.is_empty();
            if !idle_ready
                && pending_approvals.is_empty()
                && pending_elicitations.is_empty()
                && turn_progress.elapsed() > AGENT_STALL_TIMEOUT
            {
                return Err(format!(
                    "Antigravity 已超过 {} 分钟没有任何主回合进展，任务可能已停止；聊天记录已保留，可重新发送消息继续",
                    AGENT_STALL_TIMEOUT.as_secs() / 60
                ));
            }
            if retire_idle_process(cell, worker_id, &mut idle_since, idle_ready)? {
                return Ok(WorkerExit::Retired);
            }
            continue;
        };
        turn_progress = Instant::now();

        let resp_id = value["id"].as_u64();
        let method = value["method"].as_str().unwrap_or("");

        if method.is_empty() && resp_id.is_some() {
            let id = resp_id.unwrap();
            if id == 1 {
                if let Some(err) = value.get("error") {
                    return Err(err["message"].as_str().unwrap_or("ACP initialize 失败").into());
                }
                let result = &value["result"];
                if let Some(existing_tid) = session.thread_id.as_deref().filter(|s| !s.trim().is_empty()) {
                    // 优先 session/resume：直接续接上下文且不回放历史，避免重放过滤与冗余流量；
                    // 不支持时回退 session/load，二者失败再回退 session/new + 上下文交接。
                    if acp::supports_resume_session(result) {
                        let req_id = alloc_id();
                        resume_request = Some(req_id);
                        write_json(stdin, acp::session_resume_request_with_mcp(req_id, existing_tid, &session.project_path, &acp_mcp_servers))?;
                        continue;
                    }
                    if acp::supports_load_session(result) {
                        let req_id = alloc_id();
                        replaying_load = true;
                        load_request = Some(req_id);
                        write_json(stdin, acp::session_load_request_with_mcp(req_id, existing_tid, &session.project_path, &acp_mcp_servers))?;
                        continue;
                    }
                    load_fallback_new = true;
                }
                let req_id = alloc_id();
                new_request = Some(req_id);
                write_json(stdin, acp::session_new_request_with_mcp(req_id, &session.project_path, &acp_mcp_servers))?;
                continue;
            }

            let starting = Some(id) == load_request || Some(id) == resume_request || Some(id) == new_request;

            let startup_options = if starting {
                let is_new = Some(id) == new_request;
                new_request = None;
                let was_resume = resume_request.is_some();
                load_request = None;
                resume_request = None;
                replaying_load = false;
                if let Some(err) = value.get("error") {
                    if is_new { return Err(err["message"].as_str().unwrap_or("ACP session/new 失败").into()); }
                    if was_resume {
                        if let Some(existing_tid) = session.thread_id.as_deref().filter(|s| !s.trim().is_empty()) {
                            let req_id = alloc_id();
                            replaying_load = true;
                            load_request = Some(req_id);
                            write_json(stdin, acp::session_load_request_with_mcp(req_id, existing_tid, &session.project_path, &acp_mcp_servers))?;
                            continue;
                        }
                    }
                    load_fallback_new = true;
                    let req_id = alloc_id();
                    new_request = Some(req_id);
                    write_json(stdin, acp::session_new_request_with_mcp(req_id, &session.project_path, &acp_mcp_servers))?;
                    continue;
                }
                let sid = value["result"]["sessionId"].as_str().map(str::trim).filter(|s| !s.is_empty())
                    .or_else(|| (!is_new).then_some(session.thread_id.as_deref()).flatten())
                    .ok_or("ACP Agent 未返回 sessionId")?.to_string();
                let options = acp::parse_config_options(&value["result"]);
                apply_acp_session_ready(cell, &sid, &options);
                if is_new { persist(cell)?; }
                session_id = Some(sid);
                Some(options)
            } else if let Some((_, config_id, expected)) = startup_config.take_if(|(request, _, _)| *request == id) {
                let options = confirmed_acp_options(&value, &config_id, &expected)?;
                update(cell, |data| {
                    if let Some(model) = acp::current_model_from_options(&options) { data.model = Some(model); }
                    data.config_options = options.clone();
                });
                Some(options)
            } else { None };
            if let Some(options) = startup_options {
                // new/load/resume 共用启动顺序。收到设置成功响应前，不允许队列发送首条任务。
                let sid = session_id.as_deref().ok_or("ACP 会话尚未就绪")?;
                let target = acp_startup_config(&options, desired_model.as_deref(), session.reasoning_effort.as_deref())?;
                if let Some((key, val)) = target {
                    // 强度变更若又重置模型，组合不可用，不重试循环也不回落到默认值。
                    if startup_steps >= 2 { return Err("Antigravity 无法同时应用指定模型和思考强度".into()); }
                    startup_steps += 1;
                    let req = alloc_id();
                    write_json(stdin, acp::session_set_config_option_request(req, sid, &key, &val))?;
                    startup_config = Some((req, key, val));
                } else if session.plan_mode {
                    update(cell, |d| { if !d.plan_mode { d.plan_mode = true; touch(d); } });
                    if let Some((cfg_id, plan_value)) = desired_plan_config(&options) {
                        let cfg_req = alloc_id();
                        write_json(stdin, acp::session_set_config_option_request(cfg_req, sid, &cfg_id, &plan_value))?;
                    }
                }
                continue;
            }

            if Some(id) == prompt_request {
                prompt_request = None;
                tool_snapshots.clear();
                if let Some(err) = value.get("error") {
                    let detail = err["message"].as_str().unwrap_or("ACP 执行失败");
                    if is_interrupt_notice(detail) {
                        pending_approvals.clear();
                        pending_elicitations.clear();
                        return Err("已中断".into());
                    } else {
                        return Err(detail.into());
                    }
                } else {
                    let stop_reason = value["result"]["stopReason"].as_str().unwrap_or("end_turn");
                    if stop_reason == "cancelled" {
                        pending_approvals.clear();
                        pending_elicitations.clear();
                        return Err("已中断".into());
                    }
                    let prompt_usage = parse_acp_turn_tokens(&value["result"]["usage"]);
                    if let Ok(mut data) = cell.data.lock() {
                        if let Some(tokens) = prompt_usage {
                            let u = data.usage.get_or_insert_with(usage::initial);
                            u.session_total.tokens = u.session_total.tokens.plus(&tokens);
                            let started_at = u.last_turn.as_ref().and_then(|t| t.started_at);
                            u.last_turn = Some(AiTurnUsage {
                                tokens,
                                state: "final".into(),
                                started_at,
                                ended_at: Some(chrono::Utc::now().timestamp_millis()),
                            });
                        }
                        thinking_clear(&mut data);
                        usage::finish_turn(&mut data);
                        data.approvals.clear();
                        for item in data.messages.iter_mut() { item.tool_running = false; }
                        let more = !queued_prompts.is_empty()
                            || active_request_id(&data).is_some_and(|id| Some(id) != prompt_input_id.as_deref())
                            || (!data.queue_paused && !data.pending_inputs.is_empty());
                        data.status = if more { "running" } else { "idle" }.into();
                        touch(&mut data);
                        data.result_revision = data.revision;
                    }
                    emit_update_immediate(cell);
                }
                pending_approvals.clear();
                pending_elicitations.clear();
                persist(cell)?;
                last_persisted = cell.data.lock().map(|d| d.revision).unwrap_or(last_persisted);
                idle_since = Some(Instant::now());
                continue;
            }

            if let Some(result) = value.get("result") {
                let options = acp::parse_config_options(result);
                if !options.is_empty() {
                    let provider_id = cell.data.lock().ok().and_then(|d| d.provider_id.clone());
                    cache_acp_config_options(provider_id.as_deref(), &options);
                    update(cell, |data| {
                        data.config_options = options.clone();
                        if let Some(model) = acp::current_model_from_options(&options) {
                            data.model = Some(model);
                        }
                        sync_plan_mode_from_options(data, &options);
                    });
                }
            }
            continue;
        }

        let params = &value["params"];
        if value.get("id").is_some() && !method.is_empty() {
            if method == "session/request_permission" {
                if let Some(req) = AcpPermissionRequest::from_request(value["id"].clone(), params) {
                    if permissions.antigravity_bypass {
                        write_json(stdin, req.auto_allow_response())?;
                    } else {
                        let approval = req.approval.clone();
                        pending_approvals.insert(approval.id.clone(), req);
                        update(cell, |data| {
                            data.status = "approval".into();
                            data.approvals.push(approval);
                        });
                    }
                } else {
                    write_json(stdin, acp::method_not_found_response(value["id"].clone(), method))?;
                }
            } else if method == "elicitation/create" {
                if let Some(req) = acp::AcpElicitationRequest::from_request(value["id"].clone(), params) {
                    let approval = req.approval.clone();
                    pending_elicitations.insert(approval.id.clone(), req);
                    update(cell, |data| {
                        data.status = "approval".into();
                        data.approvals.push(approval);
                    });
                } else {
                    write_json(stdin, acp::method_not_found_response(value["id"].clone(), method))?;
                }
            } else {
                write_json(stdin, acp::method_not_found_response(value["id"].clone(), method))?;
            }
            continue;
        }

        if method == "session/update" {
            let update_obj = &params["update"];
            let kind = update_obj["sessionUpdate"].as_str().unwrap_or("");
            match kind {
                "agent_message_chunk" => {
                    if replaying_load { continue; }
                    thinking_finish(cell);
                    let text = acp::extract_content_text(&update_obj["content"]);
                    if !text.is_empty() {
                        message(cell, &format!("{turn}:assistant"), "assistant", &text, true);
                    }
                }
                "agent_thought_chunk" => {
                    if replaying_load || prompt_request.is_none() { continue; }
                    let text = acp::extract_content_text(&update_obj["content"]);
                    if !text.is_empty() {
                        thinking_append_quiet(cell, &text);
                        emit_update(cell);
                    }
                }
                "plan" => {
                    let todos = acp::parse_plan_entries(&update_obj["entries"]);
                    update(cell, |data| data.todos = todos);
                }
                "tool_call" | "tool_call_update" => {
                    if replaying_load { continue; }
                    thinking_finish(cell);
                    let tool_id = update_obj["toolCallId"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("tool");
                    let merged = tool_snapshots.entry(tool_id.to_string()).or_insert_with(|| json!({}));
                    if let (Some(dst), Some(src)) = (merged.as_object_mut(), update_obj.as_object()) {
                        for (k, v) in src {
                            if v.is_null() { continue; }
                            if let Some(s) = v.as_str() {
                                if s.trim().is_empty() && dst.contains_key(k) { continue; }
                            }
                            if let Some(arr) = v.as_array() {
                                if arr.is_empty() && dst.contains_key(k) { continue; }
                            }
                            dst.insert(k.clone(), v.clone());
                        }
                    }
                    let text = acp::format_tool_call_text(merged);
                    if !text.is_empty() {
                        let tool_status = merged["status"].as_str().unwrap_or("");
                        let running = tool_status == "in_progress";
                        message_tool_running(cell, &format!("{turn}:tool:{tool_id}"), &text, running);
                    }
                }
                "available_commands_update" => {
                    if let Some(mut catalog) = acp::parse_available_commands(&update_obj["availableCommands"]) {
                        let provider_id = cell.data.lock().ok().and_then(|d| d.provider_id.clone());
                        cache_acp_slash_catalog(provider_id.as_deref(), &catalog);
                        update(cell, |data| {
                            merge_project_skills(&mut catalog, &data.project_path, &data.provider);
                            data.slash_catalog = Some(catalog);
                        });
                    }
                }
                "config_option_update" => {
                    let options = acp::parse_config_options(update_obj);
                    if !options.is_empty() {
                        let provider_id = cell.data.lock().ok().and_then(|d| d.provider_id.clone());
                        cache_acp_config_options(provider_id.as_deref(), &options);
                        update(cell, |data| {
                            data.config_options = options.clone();
                            if let Some(model) = acp::current_model_from_options(&options) {
                                data.model = Some(model);
                            }
                            sync_plan_mode_from_options(data, &options);
                        });
                    }
                }
                "current_mode_update" => {
                    if let Some(mode_id) = update_obj["currentModeId"].as_str() {
                        update(cell, |data| {
                            if let Some(opt) = data.config_options.iter_mut()
                                .find(|o| o.category.as_deref() == Some("mode") || o.id == "mode")
                            {
                                opt.current_value = mode_id.to_string();
                            }
                            data.plan_mode = mode_id.trim().to_ascii_lowercase().contains("plan");
                        });
                    }
                }
                "session_info_update" => {
                    if !replaying_load {
                        if let Some(title) = update_obj["title"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
                            update(cell, |data| {
                                if data.title != title { data.title = title.to_string(); touch(data); }
                            });
                        }
                    }
                }
                "usage_update" => {
                    let (used, size) = acp::parse_usage_update(update_obj);
                    let turn_tokens = parse_acp_turn_tokens(&update_obj["_meta"]["antigravity"]["turnUsage"]);
                    update_usage(cell, |data| {
                        let usage_state = data.usage.get_or_insert_with(usage::initial);
                        let mut changed = false;
                        if let Some(u) = used {
                            if usage_state.context.used_tokens != Some(u) {
                                usage_state.context.used_tokens = Some(u);
                                usage_state.context.used_source = Some("cliUsage".into());
                                usage_state.context.updating = false;
                                changed = true;
                            }
                        }
                        if let Some(w) = size {
                            if usage_state.context.window_tokens != Some(w) {
                                usage_state.context.window_tokens = Some(w);
                                usage_state.context.window_source = Some("cli".into());
                                changed = true;
                            }
                        }
                        if let Some(tokens) = &turn_tokens {
                            let last = usage_state.last_turn.get_or_insert_with(|| AiTurnUsage {
                                tokens: AiTokenUsage::default(), state: "provisional".into(),
                                started_at: None, ended_at: None,
                            });
                            if tokens.input_tokens.is_some() { last.tokens.input_tokens = tokens.input_tokens; }
                            if tokens.output_tokens.is_some() { last.tokens.output_tokens = tokens.output_tokens; }
                            if tokens.cache_read_input_tokens.is_some() { last.tokens.cache_read_input_tokens = tokens.cache_read_input_tokens; }
                            if tokens.cache_creation_input_tokens.is_some() { last.tokens.cache_creation_input_tokens = tokens.cache_creation_input_tokens; }
                            if tokens.reasoning_output_tokens.is_some() { last.tokens.reasoning_output_tokens = tokens.reasoning_output_tokens; }
                            last.state = "provisional".into();
                            changed = true;
                        }
                        changed
                    });
                }
                _ => {}
            }
        }
    }
}

fn parse_acp_turn_tokens(usage_val: &Value) -> Option<AiTokenUsage> {
    // agy messages.Usage 固定 camelCase JSON tag：inputTokens / outputTokens / cachedReadTokens / cachedWriteTokens / thoughtTokens。
    let obj = usage_val.as_object()?;
    let input_tokens = obj.get("inputTokens").and_then(Value::as_u64);
    let output_tokens = obj.get("outputTokens").and_then(Value::as_u64);
    let cache_read_input_tokens = obj.get("cachedReadTokens").and_then(Value::as_u64);
    let cache_creation_input_tokens = obj.get("cachedWriteTokens").and_then(Value::as_u64);
    let reasoning_output_tokens = obj.get("thoughtTokens").and_then(Value::as_u64);
    if input_tokens.is_none() && output_tokens.is_none() && cache_read_input_tokens.is_none() && cache_creation_input_tokens.is_none() {
        return None;
    }
    Some(AiTokenUsage {
        input_tokens,
        output_tokens,
        cache_read_input_tokens,
        cache_creation_input_tokens,
        reasoning_output_tokens,
    })
}

const ACP_CONFIG_CACHE_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const ACP_SLASH_RETRY_BACKOFF_MS: i64 = 30 * 60 * 1000;
const ACP_PROBE_FAILURE_BACKOFF_MS: i64 = 30 * 1000;
const ACP_CONFIG_CACHE_DISK_DEBOUNCE_MS: i64 = 60 * 1000;
const ACP_PROBE_COALESCE_WINDOW_MS: i64 = 5 * 1000;
const ACP_SLASH_TAIL_WAIT_MS: u64 = 600;

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcpModelOptionsCacheEntry {
    options: Vec<AiConfigOption>,
    updated_at_ms: i64,
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcpConfigCacheEntry {
    options: Vec<AiConfigOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    slash_catalog: Option<SlashCatalog>,
    /// 最近一次尝试探测斜杠命令目录的时间（即使 agy 未推送 available_commands_update 也记录，避免无限重探测）。
    #[serde(default)]
    slash_probed_at_ms: i64,
    /// 按模型 ID 缓存的专属 configOptions（如不同模型的 thought_level 档位），供派发编辑器秒开。
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    model_options: HashMap<String, AcpModelOptionsCacheEntry>,
    updated_at_ms: i64,
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcpConfigCacheFile {
    #[serde(default)]
    entries: HashMap<String, AcpConfigCacheEntry>,
}

struct AcpConfigCacheState {
    entries: HashMap<String, AcpConfigCacheEntry>,
    last_disk_write_ms: i64,
    last_probe_failure_ms: HashMap<String, i64>,
}

fn normalize_acp_cache_key(provider_id: Option<&str>) -> String {
    let trimmed = provider_id.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        "default:antigravity".to_string()
    } else {
        trimmed.to_string()
    }
}

fn acp_config_cache_path() -> Option<PathBuf> {
    PathService::require_data_dir()
        .ok()
        .map(|dir| dir.join("acp_config_options_cache.json"))
}

fn load_acp_config_cache_from_disk() -> HashMap<String, AcpConfigCacheEntry> {
    let Some(path) = acp_config_cache_path() else {
        return HashMap::new();
    };
    let Ok(bytes) = fs::read(&path) else {
        return HashMap::new();
    };
    serde_json::from_slice::<AcpConfigCacheFile>(&bytes)
        .map(|mut file| {
            file.entries.retain(|_, entry| !entry.options.is_empty());
            file.entries
        })
        .unwrap_or_default()
}

fn save_acp_config_cache_to_disk(entries: &HashMap<String, AcpConfigCacheEntry>) {
    let Some(path) = acp_config_cache_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = AcpConfigCacheFile {
        entries: entries.clone(),
    };
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = atomic_write_private(&path, &bytes);
    }
}

fn acp_config_cache_state() -> &'static Mutex<AcpConfigCacheState> {
    static CACHE: OnceLock<Mutex<AcpConfigCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(AcpConfigCacheState {
            entries: load_acp_config_cache_from_disk(),
            last_disk_write_ms: 0,
            last_probe_failure_ms: HashMap::new(),
        })
    })
}

fn acp_entry_needs_refresh(entry: &AcpConfigCacheEntry, now_ms: i64) -> bool {
    if now_ms.saturating_sub(entry.updated_at_ms) >= ACP_CONFIG_CACHE_TTL_MS {
        return true;
    }
    if entry.slash_catalog.is_none()
        && now_ms.saturating_sub(entry.slash_probed_at_ms) >= ACP_SLASH_RETRY_BACKOFF_MS
    {
        return true;
    }
    false
}

fn acp_failure_key(cache_key: &str, dispatch_model: Option<&str>) -> String {
    match dispatch_model.map(str::trim).filter(|m| !m.is_empty()) {
        Some(model) => format!("{cache_key}#{model}"),
        None => cache_key.to_string(),
    }
}

fn acp_probe_in_failure_backoff(failure_key: &str, now_ms: i64) -> bool {
    acp_config_cache_state()
        .lock()
        .ok()
        .and_then(|guard| guard.last_probe_failure_ms.get(failure_key).copied())
        .is_some_and(|ts| now_ms.saturating_sub(ts) < ACP_PROBE_FAILURE_BACKOFF_MS)
}

fn record_acp_probe_failure(failure_key: &str, failed: bool) {
    let Ok(mut guard) = acp_config_cache_state().lock() else {
        return;
    };
    if failed {
        guard
            .last_probe_failure_ms
            .insert(failure_key.to_string(), chrono::Utc::now().timestamp_millis());
    } else {
        guard.last_probe_failure_ms.remove(failure_key);
    }
}

fn acp_probe_flight_lock(key: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        return Arc::clone(
            guard
                .entry(key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        );
    }
    Arc::new(Mutex::new(()))
}

fn acp_bg_refresh_set() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

fn apply_config_options_to_entry(entry: &mut AcpConfigCacheEntry, options: &[AiConfigOption], now_ms: i64) -> bool {
    let changed = entry.options != options;
    entry.options = options.to_vec();
    entry.updated_at_ms = now_ms;
    if let Some(model) = acp::current_model_from_options(options).filter(|m| !m.trim().is_empty()) {
        entry.model_options.insert(
            model,
            AcpModelOptionsCacheEntry {
                options: options.to_vec(),
                updated_at_ms: now_ms,
            },
        );
    }
    changed
}

fn cache_acp_config_options(provider_id: Option<&str>, options: &[AiConfigOption]) {
    if options.is_empty() {
        return;
    }
    let key = normalize_acp_cache_key(provider_id);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let snapshot_to_save = {
        let Ok(mut guard) = acp_config_cache_state().lock() else {
            return;
        };
        let mut entry = guard.entries.get(&key).cloned().unwrap_or_default();
        let changed = apply_config_options_to_entry(&mut entry, options, now_ms);
        guard.last_probe_failure_ms.remove(&key);
        guard.entries.insert(key, entry);
        if changed || now_ms.saturating_sub(guard.last_disk_write_ms) >= ACP_CONFIG_CACHE_DISK_DEBOUNCE_MS {
            guard.last_disk_write_ms = now_ms;
            Some(guard.entries.clone())
        } else {
            None
        }
    };
    if let Some(entries) = snapshot_to_save {
        save_acp_config_cache_to_disk(&entries);
    }
}

fn cache_acp_config_options_if_empty(provider_id: Option<&str>, options: &[AiConfigOption]) {
    if options.is_empty() {
        return;
    }
    let key = normalize_acp_cache_key(provider_id);
    let should_seed = acp_config_cache_state()
        .lock()
        .ok()
        .is_some_and(|guard| guard.entries.get(&key).is_none_or(|e| e.options.is_empty()));
    if should_seed {
        cache_acp_config_options(provider_id, options);
    }
}

fn cache_acp_model_options(provider_id: Option<&str>, model: &str, options: &[AiConfigOption]) {
    let trimmed = model.trim();
    if trimmed.is_empty() || options.is_empty() {
        return;
    }
    let key = normalize_acp_cache_key(provider_id);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let failure_key = acp_failure_key(&key, Some(trimmed));
    let snapshot_to_save = {
        let Ok(mut guard) = acp_config_cache_state().lock() else {
            return;
        };
        let mut entry = guard.entries.get(&key).cloned().unwrap_or_default();
        let changed = entry
            .model_options
            .get(trimmed)
            .is_none_or(|prev| prev.options != options);
        entry.model_options.insert(
            trimmed.to_string(),
            AcpModelOptionsCacheEntry {
                options: options.to_vec(),
                updated_at_ms: now_ms,
            },
        );
        guard.last_probe_failure_ms.remove(&failure_key);
        guard.entries.insert(key, entry);
        if changed || now_ms.saturating_sub(guard.last_disk_write_ms) >= ACP_CONFIG_CACHE_DISK_DEBOUNCE_MS {
            guard.last_disk_write_ms = now_ms;
            Some(guard.entries.clone())
        } else {
            None
        }
    };
    if let Some(entries) = snapshot_to_save {
        save_acp_config_cache_to_disk(&entries);
    }
}

fn mark_acp_slash_probed(provider_id: Option<&str>) {
    let key = normalize_acp_cache_key(provider_id);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let snapshot_to_save = {
        let Ok(mut guard) = acp_config_cache_state().lock() else {
            return;
        };
        let Some(entry) = guard.entries.get_mut(&key) else {
            return;
        };
        if entry.slash_probed_at_ms > 0
            && now_ms.saturating_sub(entry.slash_probed_at_ms) < ACP_SLASH_RETRY_BACKOFF_MS
        {
            return;
        }
        entry.slash_probed_at_ms = now_ms;
        guard.last_disk_write_ms = now_ms;
        Some(guard.entries.clone())
    };
    if let Some(entries) = snapshot_to_save {
        save_acp_config_cache_to_disk(&entries);
    }
}

fn cache_acp_slash_catalog(provider_id: Option<&str>, catalog: &SlashCatalog) {
    if catalog.slash_commands.is_empty() && catalog.skills.is_empty() {
        return;
    }
    let key = normalize_acp_cache_key(provider_id);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let snapshot_to_save = {
        let Ok(mut guard) = acp_config_cache_state().lock() else {
            return;
        };
        let mut entry = guard.entries.get(&key).cloned().unwrap_or_default();
        let changed = entry.slash_catalog.as_ref() != Some(catalog);
        entry.slash_catalog = Some(catalog.clone());
        entry.slash_probed_at_ms = now_ms;
        if entry.updated_at_ms == 0 {
            entry.updated_at_ms = now_ms;
        }
        guard.entries.insert(key, entry);
        if changed && !guard.entries.values().all(|e| e.options.is_empty()) {
            guard.last_disk_write_ms = now_ms;
            Some(guard.entries.clone())
        } else {
            None
        }
    };
    if let Some(entries) = snapshot_to_save {
        save_acp_config_cache_to_disk(&entries);
    }
}

fn cached_acp_slash_catalog(provider_id: Option<&str>) -> Option<SlashCatalog> {
    let key = normalize_acp_cache_key(provider_id);
    let Ok(guard) = acp_config_cache_state().lock() else {
        return None;
    };
    if let Some(cat) = guard.entries.get(&key).and_then(|e| e.slash_catalog.clone()) {
        return Some(cat);
    }
    guard
        .entries
        .values()
        .filter(|entry| entry.slash_catalog.is_some())
        .max_by_key(|entry| entry.updated_at_ms)
        .and_then(|entry| entry.slash_catalog.clone())
}

fn extract_antigravity_models_from_entry(entry: &AcpConfigCacheEntry) -> Vec<AiModelOption> {
    let Some(opt) = entry
        .options
        .iter()
        .find(|o| o.category.as_deref() == Some("model") || o.id == "model")
    else {
        return Vec::new();
    };
    opt.options
        .iter()
        .filter(|choice| !choice.value.trim().is_empty())
        .map(|choice| {
            let label = if choice.name.trim().is_empty() {
                choice.value.clone()
            } else {
                choice.name.clone()
            };
            AiModelOption {
                id: choice.value.clone(),
                label,
                effort: String::new(),
            }
        })
        .collect()
}

/// 返回指定 Antigravity 账号精确缓存的模型列表（不做跨账号回退，避免不同会员档位模型混串）。
pub(crate) fn cached_antigravity_models(provider_id: Option<&str>) -> Vec<AiModelOption> {
    let key = normalize_acp_cache_key(provider_id);
    let Ok(guard) = acp_config_cache_state().lock() else {
        return Vec::new();
    };
    guard
        .entries
        .get(&key)
        .map(extract_antigravity_models_from_entry)
        .unwrap_or_default()
}

/// 返回 `(缓存的配置项, 是否需要后台刷新)`：
/// - 命中当前账号且在 TTL 内（斜杠目录已获取，或刚尝试探测过未到退避期） -> `(options, false)`
/// - 命中当前账号但已过期，或回退到最近其他账号缓存 -> `(options, true)`（先秒开再静默刷新）
/// - 完全无缓存 -> `(vec![], true)`
fn cached_acp_config_options_with_status(provider_id: Option<&str>) -> (Vec<AiConfigOption>, bool) {
    let key = normalize_acp_cache_key(provider_id);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let Ok(guard) = acp_config_cache_state().lock() else {
        return (Vec::new(), true);
    };
    if let Some(entry) = guard.entries.get(&key) {
        if !entry.options.is_empty() {
            return (entry.options.clone(), acp_entry_needs_refresh(entry, now_ms));
        }
    }
    if let Some(fallback) = guard
        .entries
        .values()
        .filter(|entry| !entry.options.is_empty())
        .max_by_key(|entry| entry.updated_at_ms)
    {
        return (fallback.options.clone(), true);
    }
    (Vec::new(), true)
}

fn cached_acp_config_options(provider_id: Option<&str>) -> Vec<AiConfigOption> {
    cached_acp_config_options_with_status(provider_id).0
}

fn align_model_config_options(options: &mut [AiConfigOption], model: Option<&str>) {
    let Some(m) = model.map(str::trim).filter(|m| !m.is_empty()) else {
        return;
    };
    if let Some(opt) = options
        .iter_mut()
        .find(|o| o.category.as_deref() == Some("model") || o.id == "model")
    {
        if opt.options.is_empty() || opt.options.iter().any(|choice| choice.value == m) {
            opt.current_value = m.to_string();
        }
    }
}

/// 单飞（Single-flight）探测：同一账号并发触发时只拉起一个 `agy acp` 子进程，
/// 其余调用复用刚刷新好的缓存，避免多标签同时打开导致进程风暴。
fn probe_acp_config_options_singleflight(
    project_path: &str,
    provider_id: Option<&str>,
    force: bool,
    dispatch_model: Option<&str>,
) -> Result<Vec<AiConfigOption>> {
    let key = normalize_acp_cache_key(provider_id);
    let normalized_model = dispatch_model.map(str::trim).filter(|m| !m.is_empty());
    let failure_key = acp_failure_key(&key, normalized_model);
    let flight_lock = acp_probe_flight_lock(&key);
    let _flight_guard = flight_lock.lock().map_err(|_| "模型探测锁不可用")?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    if let Ok(guard) = acp_config_cache_state().lock() {
        if let Some(entry) = guard.entries.get(&key) {
            if let Some(model) = normalized_model {
                // 优先命中按模型缓存的专属 configOptions，避免派发编辑器切换模型反复拉起 agy acp。
                if let Some(cached_model) = entry.model_options.get(model) {
                    let age_ms = now_ms.saturating_sub(cached_model.updated_at_ms);
                    if !cached_model.options.is_empty()
                        && ((!force && age_ms < ACP_CONFIG_CACHE_TTL_MS)
                            || (force && age_ms < ACP_PROBE_COALESCE_WINDOW_MS))
                    {
                        return Ok(cached_model.options.clone());
                    }
                }
                if !entry.options.is_empty()
                    && acp::current_model_from_options(&entry.options).as_deref() == Some(model)
                {
                    let age_ms = now_ms.saturating_sub(entry.updated_at_ms);
                    if (!force && age_ms < ACP_CONFIG_CACHE_TTL_MS)
                        || (force && age_ms < ACP_PROBE_COALESCE_WINDOW_MS)
                    {
                        return Ok(entry.options.clone());
                    }
                }
            } else if !entry.options.is_empty() {
                let age_ms = now_ms.saturating_sub(entry.updated_at_ms);
                let fresh = if dispatch_model == Some("") {
                    age_ms < ACP_CONFIG_CACHE_TTL_MS
                } else {
                    !acp_entry_needs_refresh(entry, now_ms)
                };
                if (!force && fresh) || (force && age_ms < ACP_PROBE_COALESCE_WINDOW_MS) {
                    return Ok(entry.options.clone());
                }
            }
        }
    }
    if !force && acp_probe_in_failure_backoff(&failure_key, now_ms) {
        return Err("Antigravity 模型探测刚失败，稍后将自动重试（也可点击刷新立即重试）".into());
    }
    let result = probe_acp_config_options(project_path, provider_id, normalized_model);
    record_acp_probe_failure(&failure_key, result.is_err());
    result
}

/// 后台静默刷新过期的 Antigravity 模型缓存（Stale-While-Revalidate），不阻塞当前界面。
fn spawn_acp_config_background_refresh(
    cell: Option<Arc<Cell>>,
    project_path: String,
    provider_id: Option<String>,
) {
    let key = normalize_acp_cache_key(provider_id.as_deref());
    {
        let Ok(mut set) = acp_bg_refresh_set().lock() else {
            return;
        };
        if !set.insert(key.clone()) {
            return;
        }
    }
    thread::spawn(move || {
        // 后台刷新遵守 TTL、斜杠探测退避和失败退避，避免多个会话反复拉起 agy acp。
        let probed = probe_acp_config_options_singleflight(&project_path, provider_id.as_deref(), false, None);
        if let Ok(mut set) = acp_bg_refresh_set().lock() {
            set.remove(&key);
        }
        let Ok(options) = probed else {
            return;
        };
        if options.is_empty() {
            return;
        }
        if let Some(cell) = cell {
            let updated = {
                let Ok(mut data) = cell.data.lock() else {
                    return;
                };
                if data.provider != "antigravity"
                    || normalize_acp_cache_key(data.provider_id.as_deref()) != key
                {
                    false
                } else {
                    let mut changed = false;
                    let mut next_opts = options;
                    align_model_config_options(&mut next_opts, data.model.as_deref());
                    if data.config_options != next_opts {
                        data.config_options = next_opts;
                        if data.model.as_deref().unwrap_or_default().is_empty() {
                            if let Some(model) = acp::current_model_from_options(&data.config_options) {
                                data.model = Some(model);
                            }
                        }
                        changed = true;
                    }
                    if let Some(mut probed_cat) = cached_acp_slash_catalog(data.provider_id.as_deref()) {
                        merge_project_skills(&mut probed_cat, &data.project_path, &data.provider);
                        if data.slash_catalog.as_ref() != Some(&probed_cat) {
                            data.slash_catalog = Some(probed_cat);
                            changed = true;
                        }
                    }
                    if changed {
                        touch(&mut data);
                        let _ = persist_data(&cell, &data);
                        true
                    } else {
                        false
                    }
                }
            };
            if updated {
                emit_update(&cell);
            }
        }
    });
}

/// 轻量探测 Antigravity ACP 动态配置项（模型、模式、思考强度）：
/// 拉起临时 `agy acp` 完成 initialize → session/new 读取 `configOptions` 后立即回收，
/// 供新建尚未发送首条消息的 AGY 会话提前展示模型下拉（借鉴 Orca ACP 探测机制）。
fn probe_acp_config_options(project_path: &str, provider_id: Option<&str>, model: Option<&str>) -> Result<Vec<AiConfigOption>> {
    let launch = super::ai_catalog_service::prepare("antigravity", provider_id, None, None)?;
    let mut command = cli_command("antigravity");
    for (key, value) in &launch.env {
        command.env(key, value);
    }
    command.current_dir(PathService::normalize_child_process_path_str(project_path));
    command.arg("acp").args(&launch.args);
    let mut process = Process::spawn(&mut command, "antigravity")?;
    let child = process.0.as_mut().ok_or("Antigravity 进程不可用")?;
    let mut stdin = child.stdin.take().ok_or("Antigravity 输入通道不可用")?;
    let stdout = child.stdout.take().ok_or("Antigravity 输出通道不可用")?;
    let (tx, rx) = mpsc::channel::<Value>();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut bytes = Vec::new();
            match reader.read_until(b'\n', &mut bytes) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                        if tx.send(v).is_err() { break; }
                    }
                }
            }
        }
    });
    write_json(&mut stdin, acp::initialize_request(1))?;
    let deadline = Instant::now() + Duration::from_secs(12);
    let mut sent_new = false;
    let mut model_request: Option<(String, String)> = None;
    let mut probed_catalog: Option<SlashCatalog> = None;
    let extract_cmd_catalog = |val: &Value| -> Option<SlashCatalog> {
        if val["method"].as_str() == Some("session/update")
            && val["params"]["update"]["sessionUpdate"].as_str() == Some("available_commands_update")
        {
            acp::parse_available_commands(&val["params"]["update"]["availableCommands"])
        } else {
            None
        }
    };
    while Instant::now() < deadline {
        let remain = deadline.saturating_duration_since(Instant::now());
        let value = match rx.recv_timeout(remain.min(Duration::from_millis(250))) {
            Ok(value) => value,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("Antigravity 进程已退出，无法获取模型列表".into());
            }
        };
        if let Some(cat) = extract_cmd_catalog(&value) {
            probed_catalog = Some(cat);
        }
        let resp_id = value["id"].as_u64();
        if resp_id == Some(1) && !sent_new {
            if let Some(err) = value.get("error") {
                return Err(err["message"].as_str().unwrap_or("ACP initialize 失败").into());
            }
            sent_new = true;
            write_json(&mut stdin, acp::session_new_request(2, project_path))?;
            continue;
        }
        if resp_id == Some(3) {
            if let Some((key, val)) = model_request.take() {
                // 临时会话的模型专属强度不能覆盖账号默认配置，仅写入按模型索引的缓存。
                let confirmed = confirmed_acp_options(&value, &key, &val)?;
                if let Some(target_model) = model {
                    cache_acp_model_options(provider_id, target_model, &confirmed);
                }
                return Ok(confirmed);
            }
        }
        if resp_id == Some(2) {
            if let Some(err) = value.get("error") {
                return Err(err["message"].as_str().unwrap_or("ACP session/new 失败").into());
            }
            let options = acp::parse_config_options(&value["result"]);
            if let Some((key, val)) = acp_startup_config(&options, model, None)? {
                // 若账号尚无默认缓存，顺便落一份种子缓存，不覆盖已有默认配置。
                cache_acp_config_options_if_empty(provider_id, &options);
                let sid = value["result"]["sessionId"].as_str().filter(|s| !s.is_empty()).ok_or("ACP 未返回探测会话 ID")?;
                write_json(&mut stdin, acp::session_set_config_option_request(3, sid, &key, &val))?;
                model_request = Some((key, val));
                continue;
            }
            if let Some(target_model) = model {
                cache_acp_config_options_if_empty(provider_id, &options);
                cache_acp_model_options(provider_id, target_model, &options);
                return Ok(options);
            }
            // `agy acp` 在返回 session/new 响应后紧接着推送 available_commands_update（含 /goal 等全部内置命令与描述），
            // 短窗口顺带读取即可让新会话未发首条消息前也拥有完整斜杠命令清单。
            if probed_catalog.is_none() {
                let tail_deadline = Instant::now() + Duration::from_millis(ACP_SLASH_TAIL_WAIT_MS);
                while Instant::now() < tail_deadline {
                    let wait = tail_deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(90));
                    match rx.recv_timeout(wait) {
                        Ok(extra) => {
                            if let Some(cat) = extract_cmd_catalog(&extra) {
                                probed_catalog = Some(cat);
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            cache_acp_config_options(provider_id, &options);
            if let Some(ref cat) = probed_catalog {
                cache_acp_slash_catalog(provider_id, cat);
            } else {
                mark_acp_slash_probed(provider_id);
            }
            return Ok(options);
        }
    }
    Err("探测 Antigravity 模型列表超时".into())
}

fn sync_plan_mode_from_options(data: &mut AiSession, options: &[AiConfigOption]) {
    if let Some(opt) = options.iter().find(|o| o.category.as_deref() == Some("mode") || o.id == "mode") {
        if !opt.current_value.is_empty() { data.plan_mode = opt.current_value.trim().to_ascii_lowercase().contains("plan"); }
    }
}

fn desired_plan_config(options: &[AiConfigOption]) -> Option<(String, String)> {
    let opt = options.iter().find(|o| o.category.as_deref() == Some("mode") || o.id == "mode")?;
    if opt.current_value.trim().to_ascii_lowercase().contains("plan") { return None; }
    let target = opt.options.iter().find(|c| c.value == "plan")
        .or_else(|| opt.options.iter().find(|c| c.value.to_ascii_lowercase().contains("plan")))?;
    Some((opt.id.clone(), target.value.clone()))
}

fn apply_acp_session_ready(cell: &Cell, session_id: &str, options: &[AiConfigOption]) {
    if !options.is_empty() {
        let provider_id = cell.data.lock().ok().and_then(|d| d.provider_id.clone());
        cache_acp_config_options(provider_id.as_deref(), options);
    }
    update(cell, |data| {
        if !session_id.is_empty() {
            data.thread_id = Some(session_id.to_string());
        }
        if !options.is_empty() {
            data.config_options = options.to_vec();
            if data.model.as_deref().unwrap_or_default().is_empty() {
                if let Some(model) = acp::current_model_from_options(options) {
                    data.model = Some(model);
                }
            }
            // 新建会话若勾选 Plan 会随后下发 plan 配置；未勾选时以 CLI 当前 mode 校准本地状态。
            sync_plan_mode_from_options(data, options);
        }
    });
}

/// 当 ACP 跨账号/跨模型切换导致 `session/load` 失败并回退到 `session/new` 时，
/// 从本地持久化的会话历史中提取最近对话上下文拼入首条 wire prompt（不改写 UI 展示的用户消息），
/// 避免新会话丢失上下文直接回复「当前开启的是新会话」。
fn build_acp_handoff_prompt(cell: &Cell, pending: &PendingInput) -> String {
    const MAX_TURNS: usize = 24;
    const MAX_MSG_CHARS: usize = 1600;
    const MAX_TOTAL_CHARS: usize = 16_000;

    let Ok(data) = cell.data.lock() else {
        return pending.text.clone();
    };
    let mut prior: Vec<(&str, String)> = Vec::new();
    for msg in &data.messages {
        if msg.id == pending.request_id {
            break;
        }
        if msg.todo || msg.model_switch.is_some() || msg.system_notice.is_some() || msg.subagent.is_some() {
            continue;
        }
        let label = match msg.role.as_str() {
            "user" => "用户",
            "assistant" => "助手",
            _ => continue,
        };
        let trimmed = msg.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clipped = if trimmed.chars().count() > MAX_MSG_CHARS {
            let head: String = trimmed.chars().take(MAX_MSG_CHARS).collect();
            format!("{head}
…(已截断)")
        } else {
            trimmed.to_string()
        };
        prior.push((label, clipped));
    }
    if prior.is_empty() {
        return pending.text.clone();
    }
    let start = prior.len().saturating_sub(MAX_TURNS);
    let mut selected: Vec<String> = Vec::new();
    let mut total_chars = 0usize;
    for (label, content) in prior[start..].iter().rev() {
        let entry = format!("[{label}]
{content}");
        let entry_chars = entry.chars().count();
        if !selected.is_empty() && total_chars + entry_chars > MAX_TOTAL_CHARS {
            break;
        }
        total_chars += entry_chars;
        selected.push(entry);
    }
    selected.reverse();
    if selected.is_empty() {
        return pending.text.clone();
    }
    format!(
        "以下是本次会话切换账号/模型前的历史对话记录，请直接承接上下文继续执行用户最新指令，不要当作全新会话重新询问：

<conversation_history>
{}
</conversation_history>

[用户最新指令]
{}",
        selected.join("

"),
        pending.text
    )
}

fn project_skill_dirs(provider: &str) -> &'static [&'static str] {
    match provider {
        "claude" => &[".claude/skills", ".agents/skills"],
        "codex" => &[".codex/skills", ".agents/skills", ".claude/skills"],
        "antigravity" => &[".agents/skills", ".agent/skills", ".gemini/skills", ".claude/skills"],
        _ => &[".agents/skills", ".claude/skills"],
    }
}

fn builtin_slash_commands(provider: &str) -> &'static [(&'static str, &'static str)] {
    match provider {
        "antigravity" => &[
            ("goal", "长程目标模式：持续深入执行并严格验证，直到指定目标完全达成"),
            ("plan", "规划模式：在动手执行前先制定分步实施方案"),
            ("boost", "深度增强编排：调用多视角策略规划与严格验证处理复杂任务"),
            ("teamwork", "多代理协作：组建自主协作的 Agent 团队处理大型工程任务"),
            ("swarm", "并行代理集群：启动多工作代理在共享看板上并行推进任务"),
            ("grill-me", "方案访谈对齐：通过交互式追问厘清设计决策与边界条件"),
            ("learn", "经验沉淀：总结近期纠偏或排障经验并固化为可复用规则或技能"),
            ("schedule", "定时与周期任务：按计划周期或倒计时自动触发指令"),
            ("browser", "浏览器代理：调用浏览器能力完成网页检索与交互任务"),
            ("compact", "压缩上下文：总结历史对话以释放上下文窗口空间"),
            ("usage", "用量与配额：查看当前会话 Token 消耗与账号额度状态"),
            ("clear", "清空当前会话上下文并重新开始"),
            ("model", "查看或切换当前会话使用的模型"),
            ("help", "查看可用斜杠命令与使用帮助"),
        ],
        "claude" => &[
            ("compact", "压缩上下文：总结历史对话以释放上下文窗口空间"),
            ("clear", "清空当前会话上下文并重新开始"),
            ("plan", "规划模式：先分析代码并制定可执行方案，确认后再修改"),
            ("review", "代码审查：检查当前变更或拉取请求中的缺陷与风险"),
            ("security-review", "安全审查：分析当前分支改动中的潜在安全漏洞"),
            ("pr-comments", "读取并处理当前 GitHub PR 的评审意见"),
            ("simplify", "精简优化：复查近期修改的代码质量、复用性与简洁度"),
            ("init", "扫描当前仓库结构并生成或更新 CLAUDE.md 项目指引"),
            ("memory", "查看或管理项目与用户级持久记忆及指令文件"),
            ("context", "分析当前上下文窗口各项内容的 Token 占用分布"),
            ("cost", "查看当前会话累计 Token 用量与费用统计"),
            ("status", "查看当前会话状态、模型、账号与连接信息"),
            ("model", "查看或切换当前会话的模型与推理强度"),
            ("effort", "调整模型思考与推理投入等级"),
            ("fast", "切换快速响应模式"),
            ("mcp", "查看和管理已连接的 MCP 服务与工具状态"),
            ("agents", "查看可用的自定义子代理配置"),
            ("permissions", "查看或调整工具执行权限规则"),
            ("diff", "查看当前工作区未提交的 Git 变更差异"),
            ("btw", "旁路提问：不打断当前主任务流进行简短问答"),
            ("export", "将当前对话导出为文本或 Markdown 文件"),
            ("help", "查看可用斜杠命令与帮助说明"),
        ],
        "codex" => &[
            ("review", "代码审查：分析当前工作区或分支提交中的问题与改进点"),
            ("plan", "规划模式：先输出结构化执行计划再开始编码"),
            ("compact", "压缩上下文：总结历史对话以释放上下文窗口"),
            ("clear", "清空当前会话上下文并重新开始"),
            ("diff", "查看当前 Git 工作区与暂存区的改动差异"),
            ("status", "查看当前会话配置、模型、工作目录与 Token 状态"),
            ("init", "分析代码库并生成 AGENTS.md 项目协作规范"),
            ("model", "切换当前会话使用的模型与推理等级"),
            ("mcp", "查看当前已配置的 MCP 工具服务"),
            ("fork", "从当前对话节点分叉出独立的新会话"),
            ("fast", "切换快速输出模式"),
            ("help", "查看可用斜杠命令与帮助信息"),
        ],
        _ => &[],
    }
}

pub(super) fn merge_builtin_slash_commands(catalog: &mut SlashCatalog, provider: &str) {
    for &(cmd, desc) in builtin_slash_commands(provider) {
        if catalog.terminal_slash_commands.iter().any(|t| t == cmd) {
            continue;
        }
        if !catalog.slash_commands.iter().any(|c| c == cmd) {
            catalog.slash_commands.push(cmd.to_string());
        }
        catalog
            .descriptions
            .entry(cmd.to_string())
            .or_insert_with(|| desc.to_string());
    }
}

fn env_dir(key: &str) -> Option<PathBuf> {
    let val = std::env::var_os(key)?;
    let path = PathBuf::from(val);
    if path.as_os_str().is_empty() { None } else { Some(path) }
}

fn normalize_path_cmp(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 读取 Claude 已安装插件清单（`installed_plugins.json`），返回对当前项目生效的插件根目录。
fn claude_installed_plugin_roots(project_path: &str) -> Vec<PathBuf> {
    let mut manifest_files = Vec::new();
    if let Some(cfg) = env_dir("CLAUDE_CONFIG_DIR") {
        manifest_files.push(cfg.join("plugins/installed_plugins.json"));
    }
    if let Some(home) = dirs::home_dir() {
        let p = home.join(".claude/plugins/installed_plugins.json");
        if !manifest_files.contains(&p) {
            manifest_files.push(p);
        }
    }
    let norm_proj = normalize_path_cmp(project_path);
    let mut roots = Vec::new();
    for file in manifest_files {
        let Ok(bytes) = fs::read(&file) else { continue; };
        let Ok(val) = serde_json::from_slice::<Value>(&bytes) else { continue; };
        let Some(plugins_obj) = val["plugins"].as_object() else { continue; };
        for entries in plugins_obj.values() {
            let Some(arr) = entries.as_array() else { continue; };
            for entry in arr {
                let scope = entry["scope"].as_str().unwrap_or("user");
                if scope == "project" {
                    let entry_proj = entry["projectPath"].as_str().unwrap_or("");
                    if norm_proj.is_empty() || normalize_path_cmp(entry_proj) != norm_proj {
                        continue;
                    }
                }
                if let Some(install_path) = entry["installPath"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    let p = PathBuf::from(install_path);
                    if p.is_dir() && !roots.contains(&p) {
                        roots.push(p);
                    }
                }
            }
        }
    }
    roots
}

/// 返回 `(skill 目录路径, 是否过滤内部系统专用 skill)`。
fn user_skill_dirs(provider: &str, project_path: &str) -> Vec<(PathBuf, bool)> {
    let mut dirs: Vec<(PathBuf, bool)> = Vec::new();
    let home = dirs::home_dir();
    let push_unique = |list: &mut Vec<(PathBuf, bool)>, candidate: PathBuf, skip_internal: bool| {
        if !list.iter().any(|(p, _)| p == &candidate) {
            list.push((candidate, skip_internal));
        }
    };
    match provider {
        "claude" => {
            if let Some(cfg) = env_dir("CLAUDE_CONFIG_DIR") {
                push_unique(&mut dirs, cfg.join("skills"), false);
            }
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".claude/skills"), false);
                push_unique(&mut dirs, h.join(".agents/skills"), false);
            }
            for root in claude_installed_plugin_roots(project_path) {
                push_unique(&mut dirs, root.join("skills"), false);
            }
        }
        "codex" => {
            if let Some(cfg) = env_dir("CODEX_HOME") {
                push_unique(&mut dirs, cfg.join("skills"), false);
            }
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".codex/skills"), false);
                push_unique(&mut dirs, h.join(".agents/skills"), false);
                push_unique(&mut dirs, h.join(".claude/skills"), false);
            }
        }
        "antigravity" => {
            if let Some(agy_home) = env_dir("ANTIGRAVITY_CLI_HOME") {
                push_unique(&mut dirs, agy_home.join("builtin/skills"), true);
            }
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".agents/skills"), false);
                push_unique(&mut dirs, h.join(".agent/skills"), false);
                push_unique(&mut dirs, h.join(".gemini/skills"), false);
                push_unique(&mut dirs, h.join(".gemini/antigravity/skills"), false);
                if let Ok(plugins) = fs::read_dir(h.join(".gemini/config/plugins")) {
                    for entry in plugins.flatten() {
                        let skills_dir = entry.path().join("skills");
                        if skills_dir.is_dir() {
                            push_unique(&mut dirs, skills_dir, false);
                        }
                    }
                }
                push_unique(&mut dirs, h.join(".gemini/antigravity-cli/builtin/skills"), true);
                push_unique(&mut dirs, h.join(".claude/skills"), false);
            }
        }
        _ => {
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".agents/skills"), false);
                push_unique(&mut dirs, h.join(".claude/skills"), false);
            }
        }
    }
    dirs
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn truncate_desc(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        let mut out: String = collapsed.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

/// 从 `SKILL.md` 或命令 `.md` 提取 `(frontmatter name, description, is_internal_only)`。
/// 支持单行及 YAML 多行折叠块（`description: >` / `description: |`），无 frontmatter 时取首行正文。
fn extract_markdown_metadata(path: &Path) -> (Option<String>, Option<String>, bool) {
    let Ok(mut file) = fs::File::open(path) else {
        return (None, None, false);
    };
    use std::io::Read;
    let mut buf = vec![0u8; 16 * 1024];
    let Ok(n) = file.read(&mut buf) else {
        return (None, None, false);
    };
    buf.truncate(n);
    let content = String::from_utf8_lossy(&buf);
    let mut lines = content.lines().peekable();

    let mut fm_name: Option<String> = None;
    let mut fm_desc: Option<String> = None;

    if lines.peek().map(|l| l.trim()) == Some("---") {
        lines.next();
        let mut fm_lines = Vec::new();
        for line in lines.by_ref() {
            let trimmed = line.trim();
            if trimmed == "---" || trimmed == "..." {
                break;
            }
            fm_lines.push(line);
        }
        let mut idx = 0;
        while idx < fm_lines.len() {
            let line = fm_lines[idx];
            let trimmed = line.trim();
            if fm_name.is_none() {
                if let Some(rest) = trimmed.strip_prefix("name").and_then(|r| r.trim_start().strip_prefix(':')) {
                    let candidate = unquote_yaml_scalar(rest);
                    if !candidate.is_empty()
                        && candidate.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
                    {
                        fm_name = Some(candidate);
                    }
                }
            }
            if fm_desc.is_none() {
                if let Some(rest) = trimmed.strip_prefix("description").and_then(|r| r.trim_start().strip_prefix(':')) {
                    let inline = rest.trim();
                    if matches!(inline, "" | ">" | ">-" | ">+" | "|" | "|-" | "|+") {
                        let mut block_parts = Vec::new();
                        let mut next_idx = idx + 1;
                        while next_idx < fm_lines.len() {
                            let cont = fm_lines[next_idx];
                            if cont.starts_with(' ') || cont.starts_with('\t') {
                                let part = cont.trim();
                                if !part.is_empty() {
                                    block_parts.push(part);
                                }
                                next_idx += 1;
                            } else if cont.trim().is_empty() {
                                next_idx += 1;
                            } else {
                                break;
                            }
                        }
                        if !block_parts.is_empty() {
                            fm_desc = Some(block_parts.join(" "));
                        }
                        idx = next_idx;
                        continue;
                    } else {
                        let mut parts = vec![unquote_yaml_scalar(inline)];
                        let mut next_idx = idx + 1;
                        while next_idx < fm_lines.len() {
                            let cont = fm_lines[next_idx];
                            if (cont.starts_with("  ") || cont.starts_with('\t')) && !cont.trim().contains(':') {
                                let part = cont.trim();
                                if !part.is_empty() {
                                    parts.push(part.to_string());
                                }
                                next_idx += 1;
                            } else {
                                break;
                            }
                        }
                        let joined = parts.join(" ");
                        if !joined.trim().is_empty() {
                            fm_desc = Some(joined);
                        }
                    }
                }
            }
            idx += 1;
        }
    }

    let raw_desc = fm_desc.or_else(|| {
        for line in lines {
            let trimmed = line.trim().trim_start_matches('#').trim_start_matches('>').trim();
            if !trimmed.is_empty() && !trimmed.starts_with("```") && !trimmed.starts_with("<!--") {
                return Some(trimmed.to_string());
            }
        }
        None
    });

    let internal_only = raw_desc
        .as_deref()
        .map(|d| d.trim_start().starts_with("ONLY for "))
        .unwrap_or(false);
    let clean_desc = raw_desc
        .map(|d| truncate_desc(&d, 260))
        .filter(|d| !d.is_empty());

    (fm_name, clean_desc, internal_only)
}

fn scan_skills_in_dir(dir: &Path, skip_internal: bool, found: &mut Vec<(String, Option<String>)>) {
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        let raw_name = entry.file_name().to_string_lossy().trim().to_string();
        if raw_name.is_empty() {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        // Codex 官方内置技能存放在 `.codex/skills/.system/<skill>/SKILL.md`
        if raw_name == ".system" {
            scan_skills_in_dir(&path, skip_internal, found);
            continue;
        }
        if raw_name.starts_with('.') {
            continue;
        }
        let skill_md = if path.join("SKILL.md").is_file() {
            Some(path.join("SKILL.md"))
        } else if path.join("skill.md").is_file() {
            Some(path.join("skill.md"))
        } else {
            None
        };
        let Some(md_path) = skill_md else { continue; };
        let (fm_name, desc, internal_only) = extract_markdown_metadata(&md_path);
        if skip_internal && internal_only {
            continue;
        }
        let effective_name = fm_name.unwrap_or(raw_name);
        found.push((effective_name, desc));
    }
}

fn scan_commands_in_dir(
    dir: &Path,
    prefix: Option<&str>,
    depth: usize,
    found: &mut Vec<(String, Option<String>)>,
) {
    if depth > 2 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let sub = entry.file_name().to_string_lossy().trim().to_string();
            if sub.is_empty() || sub.starts_with('.') {
                continue;
            }
            let next_prefix = match prefix {
                Some(p) => format!("{p}:{sub}"),
                None => sub,
            };
            scan_commands_in_dir(&path, Some(&next_prefix), depth + 1, found);
            continue;
        }
        if !path.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if !ext.eq_ignore_ascii_case("md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::trim) else {
            continue;
        };
        if stem.is_empty() || stem.starts_with('.') || stem.eq_ignore_ascii_case("README") {
            continue;
        }
        let (_, desc, _) = extract_markdown_metadata(&path);
        let cmd_name = match prefix {
            Some(p) => format!("{p}:{stem}"),
            None => stem.to_string(),
        };
        found.push((cmd_name, desc));
    }
}

/// 扫描项目级、用户级与插件级 skill/command 目录以及内置斜杠命令，
/// 并合并进 `SlashCatalog`（不覆盖 CLI 返回的已有顺序与描述），同时补齐 `descriptions` 映射，
/// 解决原生会话在未启动 CLI 或 CLI 未上报完整命令时无法唤起列表或缺少悬停描述的问题。
pub(super) fn merge_project_skills(catalog: &mut SlashCatalog, project_path: &str, provider: &str) {
    let mut scan_dirs: Vec<(PathBuf, bool)> = Vec::new();
    let push_unique = |list: &mut Vec<(PathBuf, bool)>, candidate: PathBuf, skip_internal: bool| {
        if !list.iter().any(|(p, _)| p == &candidate) {
            list.push((candidate, skip_internal));
        }
    };

    let trimmed = project_path.trim();
    let project_root = if !trimmed.is_empty() {
        let root = Path::new(trimmed);
        if root.is_dir() { Some(root) } else { None }
    } else {
        None
    };

    if let Some(root) = project_root {
        for rel in project_skill_dirs(provider) {
            push_unique(&mut scan_dirs, root.join(rel), false);
        }
    }
    for (dir, skip_internal) in user_skill_dirs(provider, trimmed) {
        push_unique(&mut scan_dirs, dir, skip_internal);
    }

    let mut found_skills: Vec<(String, Option<String>)> = Vec::new();
    for (dir, skip_internal) in &scan_dirs {
        scan_skills_in_dir(dir, *skip_internal, &mut found_skills);
    }
    // 保持优先级靠前的目录描述优先（项目级 > 用户级 > 内置级），按名称去重后排序追加。
    let mut skill_desc_map: HashMap<String, Option<String>> = HashMap::new();
    for (name, desc) in found_skills {
        let entry = skill_desc_map.entry(name).or_insert(None);
        if entry.is_none() && desc.is_some() {
            *entry = desc;
        }
    }
    let mut skill_names: Vec<String> = skill_desc_map.keys().cloned().collect();
    skill_names.sort();
    for name in skill_names {
        if !catalog.skills.contains(&name) {
            catalog.skills.push(name.clone());
        }
        if !catalog.slash_commands.contains(&name) {
            catalog.slash_commands.push(name.clone());
        }
        if let Some(Some(desc)) = skill_desc_map.remove(&name) {
            catalog.descriptions.entry(name).or_insert(desc);
        }
    }

    let mut cmd_dirs: Vec<PathBuf> = Vec::new();
    let push_cmd_dir = |list: &mut Vec<PathBuf>, candidate: PathBuf| {
        if !list.contains(&candidate) {
            list.push(candidate);
        }
    };
    match provider {
        "claude" => {
            if let Some(root) = project_root {
                push_cmd_dir(&mut cmd_dirs, root.join(".claude/commands"));
            }
            if let Some(cfg) = env_dir("CLAUDE_CONFIG_DIR") {
                push_cmd_dir(&mut cmd_dirs, cfg.join("commands"));
            }
            if let Some(home) = dirs::home_dir() {
                push_cmd_dir(&mut cmd_dirs, home.join(".claude/commands"));
            }
            for plugin_root in claude_installed_plugin_roots(trimmed) {
                push_cmd_dir(&mut cmd_dirs, plugin_root.join("commands"));
            }
        }
        "codex" => {
            if let Some(cfg) = env_dir("CODEX_HOME") {
                push_cmd_dir(&mut cmd_dirs, cfg.join("prompts"));
            }
            if let Some(home) = dirs::home_dir() {
                push_cmd_dir(&mut cmd_dirs, home.join(".codex/prompts"));
            }
        }
        "antigravity" => {
            if let Some(root) = project_root {
                push_cmd_dir(&mut cmd_dirs, root.join(".agent/workflows"));
                push_cmd_dir(&mut cmd_dirs, root.join(".agents/workflows"));
            }
            if let Some(home) = dirs::home_dir() {
                push_cmd_dir(&mut cmd_dirs, home.join(".gemini/antigravity/global_workflows"));
            }
        }
        _ => {}
    }

    if !cmd_dirs.is_empty() {
        let mut found_cmds: Vec<(String, Option<String>)> = Vec::new();
        for dir in &cmd_dirs {
            scan_commands_in_dir(dir, None, 0, &mut found_cmds);
        }
        let mut cmd_desc_map: HashMap<String, Option<String>> = HashMap::new();
        for (name, desc) in found_cmds {
            let entry = cmd_desc_map.entry(name).or_insert(None);
            if entry.is_none() && desc.is_some() {
                *entry = desc;
            }
        }
        let mut cmd_names: Vec<String> = cmd_desc_map.keys().cloned().collect();
        cmd_names.sort();
        for cmd in cmd_names {
            if !catalog.slash_commands.contains(&cmd) {
                catalog.slash_commands.push(cmd.clone());
            }
            if let Some(Some(desc)) = cmd_desc_map.remove(&cmd) {
                catalog.descriptions.entry(cmd).or_insert(desc);
            }
        }
    }

    merge_builtin_slash_commands(catalog, provider);
}

fn initial_project_slash_catalog(
    project_path: &str,
    provider: &str,
    provider_id: Option<&str>,
) -> Option<SlashCatalog> {
    let mut catalog = if provider == "antigravity" {
        cached_acp_slash_catalog(provider_id).unwrap_or_default()
    } else {
        SlashCatalog::default()
    };
    if provider == "claude" && catalog.terminal_slash_commands.is_empty() {
        catalog.terminal_slash_commands = ["doctor", "color", "focus", "reload-plugins"]
            .into_iter()
            .map(str::to_string)
            .collect();
    }
    merge_project_skills(&mut catalog, project_path, provider);
    if catalog.skills.is_empty() && catalog.slash_commands.is_empty() {
        None
    } else {
        Some(catalog)
    }
}
