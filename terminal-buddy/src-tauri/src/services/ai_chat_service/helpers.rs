/// ACP（Agent Client Protocol）v1 常驻会话循环：
/// 完成 initialize → session/load（或 session/new）→ session/prompt，
/// 回合结束后保持子进程存活，继续接收后续排队消息与 `session/set_config_option` 热切请求。
fn run_acp(
    cell: &Cell,
    session: &AiSession,
    prompt: Option<&PendingInput>,
    permissions: &super::ai_permission_service::NativePermissions,
    stdin: &mut impl Write,
    controls: mpsc::Receiver<Control>,
    output: mpsc::Receiver<Result<Value>>,
    errors: Arc<Mutex<String>>,
    worker_id: u64,
    signal: &WorkerSignal,
) -> Result<WorkerExit> {
    let mut next_id: u64 = 2;
    let mut load_request: Option<u64> = None;
    let mut new_request: Option<u64> = None;
    let mut prompt_request: Option<u64> = None;
    let mut session_id: Option<String> = None;
    let mut queued_prompts: std::collections::VecDeque<PendingInput> = match prompt {
        Some(pending) => std::collections::VecDeque::from([pending.clone()]),
        None => std::collections::VecDeque::new(),
    };
    let mut turn = Uuid::new_v4().to_string();
    let mut pending_approvals: HashMap<String, AcpPermissionRequest> = HashMap::new();
    let mut checkpoint = Instant::now();
    let mut last_persisted = session.revision;
    let mut replaying_load = false;
    let mut load_fallback_new = false;
    let mut desired_model = session.model.clone();
    let mut deferred_config_options: Vec<(String, String)> = Vec::new();
    let mut idle_since: Option<Instant> = None;
    let mut turn_progress = Instant::now();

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
                Control::Retire => return Ok(WorkerExit::Retired),
                Control::SetConfigOption { config_id, value } => {
                    if let Some(sid) = session_id.as_deref() {
                        if prompt_request.is_none() {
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
                    if session_id.is_some() && prompt_request.is_none() && queued_prompts.is_empty() {
                        turn = Uuid::new_v4().to_string();
                        if let Ok(mut data) = cell.data.lock() {
                            usage::begin_turn(&mut data);
                        }
                        let sid = session_id.as_deref().unwrap_or_default();
                        let req_id = alloc_id();
                        write_json(stdin, acp::session_prompt_request(req_id, sid, &text, &images)?)?;
                        prompt_request = Some(req_id);
                        idle_since = None;
                        turn_progress = Instant::now();
                    } else {
                        queued_prompts.push_back(PendingInput { text, request_id, images });
                    }
                }
                Control::Approval(answer) => {
                    if let Some(req) = pending_approvals.remove(&answer.approval_id) {
                        write_json(stdin, req.response(&answer))?;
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

        if session_id.is_some() && load_request.is_none() && new_request.is_none() && prompt_request.is_none() {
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
            let next_prompt = match queued_prompts.pop_front() {
                Some(pending) => {
                    update(cell, |data| {
                        data.status = "running".into();
                        usage::begin_turn(data);
                    });
                    Some(pending)
                }
                None => take_pending_if_idle(cell)?,
            };
            if let Some(next) = next_prompt {
                turn = Uuid::new_v4().to_string();
                let sid = session_id.as_deref().unwrap_or_default();
                let req_id = alloc_id();
                write_json(stdin, acp::session_prompt_request(req_id, sid, &next.text, &next.images)?)?;
                prompt_request = Some(req_id);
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
            let idle_ready = session_id.is_some()
                && load_request.is_none()
                && new_request.is_none()
                && prompt_request.is_none()
                && queued_prompts.is_empty();
            if !idle_ready
                && pending_approvals.is_empty()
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
                    if acp::supports_load_session(result) {
                        let req_id = alloc_id();
                        replaying_load = true;
                        load_request = Some(req_id);
                        write_json(stdin, acp::session_load_request(req_id, existing_tid, &session.project_path))?;
                        continue;
                    }
                    load_fallback_new = true;
                }
                let req_id = alloc_id();
                new_request = Some(req_id);
                write_json(stdin, acp::session_new_request(req_id, &session.project_path))?;
                continue;
            }

            if Some(id) == load_request {
                load_request = None;
                replaying_load = false;
                if value.get("error").is_some() {
                    load_fallback_new = true;
                    let req_id = alloc_id();
                    new_request = Some(req_id);
                    write_json(stdin, acp::session_new_request(req_id, &session.project_path))?;
                    continue;
                }
                let sid = session.thread_id.clone().unwrap_or_default();
                let options = acp::parse_config_options(&value["result"]);
                apply_acp_session_ready(cell, &sid, &options);
                session_id = Some(sid.clone());
                if let Some(ref model) = desired_model.take() {
                    if acp::current_model_from_options(&options).as_deref() != Some(model.as_str()) {
                        let cfg_req = alloc_id();
                        let _ = write_json(stdin, acp::session_set_config_option_request(cfg_req, &sid, "model", model));
                    }
                }
                if let Some(pending) = queued_prompts.pop_front() {
                    let req_id = alloc_id();
                    write_json(stdin, acp::session_prompt_request(req_id, &sid, &pending.text, &pending.images)?)?;
                    prompt_request = Some(req_id);
                    idle_since = None;
                    turn_progress = Instant::now();
                }
                continue;
            }

            if Some(id) == new_request {
                new_request = None;
                if let Some(err) = value.get("error") {
                    return Err(err["message"].as_str().unwrap_or("ACP session/new 失败").into());
                }
                let sid = value["result"]["sessionId"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or("ACP Agent 未返回 sessionId")?
                    .to_string();
                let options = acp::parse_config_options(&value["result"]);
                apply_acp_session_ready(cell, &sid, &options);
                persist(cell)?;
                session_id = Some(sid.clone());
                if let Some(ref model) = desired_model.take() {
                    if acp::current_model_from_options(&options).as_deref() != Some(model.as_str()) {
                        let cfg_req = alloc_id();
                        let _ = write_json(stdin, acp::session_set_config_option_request(cfg_req, &sid, "model", model));
                    }
                }
                if let Some(pending) = queued_prompts.pop_front() {
                    let prompt_text = if load_fallback_new {
                        load_fallback_new = false;
                        build_acp_handoff_prompt(cell, &pending)
                    } else {
                        pending.text.clone()
                    };
                    let req_id = alloc_id();
                    write_json(stdin, acp::session_prompt_request(req_id, &sid, &prompt_text, &pending.images)?)?;
                    prompt_request = Some(req_id);
                    idle_since = None;
                    turn_progress = Instant::now();
                } else {
                    load_fallback_new = false;
                }
                continue;
            }

            if Some(id) == prompt_request {
                prompt_request = None;
                if let Some(err) = value.get("error") {
                    let detail = err["message"].as_str().unwrap_or("ACP 执行失败");
                    if is_interrupt_notice(detail) {
                        if let Ok(mut data) = cell.data.lock() {
                            thinking_clear(&mut data);
                            usage::finish_turn(&mut data);
                            data.status = "interrupted".into();
                            if !data.pending_inputs.is_empty() { data.queue_paused = true; }
                            touch(&mut data);
                            data.result_revision = data.revision;
                        }
                        emit_update_immediate(cell);
                    } else {
                        return Err(detail.into());
                    }
                } else {
                    let stop_reason = value["result"]["stopReason"].as_str().unwrap_or("end_turn");
                    let next_status = if stop_reason == "cancelled" { "interrupted" } else { "idle" };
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
                        data.status = next_status.into();
                        if next_status == "interrupted" && !data.pending_inputs.is_empty() {
                            data.queue_paused = true;
                        }
                        touch(&mut data);
                        data.result_revision = data.revision;
                    }
                    emit_update_immediate(cell);
                }
                pending_approvals.clear();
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
                    let text = acp::format_tool_call_text(update_obj);
                    if !text.is_empty() {
                        let tool_status = update_obj["status"].as_str().unwrap_or("");
                        let running = tool_status == "in_progress";
                        message_tool_running(cell, &format!("{turn}:tool:{tool_id}"), &text, running);
                    }
                }
                "available_commands_update" => {
                    if let Some(mut catalog) = acp::parse_available_commands(&update_obj["availableCommands"]) {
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
                        });
                    }
                }
                "usage_update" => {
                    let (used, size) = acp::parse_usage_update(update_obj);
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
                        changed
                    });
                }
                _ => {}
            }
        }
    }
}

fn parse_acp_turn_tokens(usage_val: &Value) -> Option<AiTokenUsage> {
    let obj = usage_val.as_object()?;
    let pick = |keys: &[&str]| -> Option<u64> {
        keys.iter().find_map(|k| obj.get(*k).and_then(|v| v.as_u64()))
    };
    let input_tokens = pick(&["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
    let output_tokens = pick(&["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]);
    let cache_read_input_tokens = pick(&["cachedReadTokens", "cacheReadInputTokens", "cached_read_tokens", "cache_read_input_tokens"]);
    let cache_creation_input_tokens = pick(&["cachedWriteTokens", "cacheCreationInputTokens", "cached_write_tokens", "cache_creation_input_tokens"]);
    let reasoning_output_tokens = pick(&["thoughtTokens", "reasoningOutputTokens", "thought_tokens", "reasoning_output_tokens"]);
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
const ACP_CONFIG_CACHE_DISK_DEBOUNCE_MS: i64 = 60 * 1000;
const ACP_PROBE_COALESCE_WINDOW_MS: i64 = 5 * 1000;

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcpConfigCacheEntry {
    options: Vec<AiConfigOption>,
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
        })
    })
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
        let changed = guard
            .entries
            .get(&key)
            .map(|existing| existing.options != options)
            .unwrap_or(true);
        guard.entries.insert(
            key,
            AcpConfigCacheEntry {
                options: options.to_vec(),
                updated_at_ms: now_ms,
            },
        );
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

/// 返回 `(缓存的配置项, 是否需要后台刷新)`：
/// - 命中当前账号且在 TTL 内 -> `(options, false)`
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
            let stale = now_ms.saturating_sub(entry.updated_at_ms) >= ACP_CONFIG_CACHE_TTL_MS;
            return (entry.options.clone(), stale);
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
) -> Result<Vec<AiConfigOption>> {
    let key = normalize_acp_cache_key(provider_id);
    let flight_lock = acp_probe_flight_lock(&key);
    let _flight_guard = flight_lock.lock().map_err(|_| "模型探测锁不可用")?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    if let Ok(guard) = acp_config_cache_state().lock() {
        if let Some(entry) = guard.entries.get(&key) {
            if !entry.options.is_empty() {
                let age_ms = now_ms.saturating_sub(entry.updated_at_ms);
                if (!force && age_ms < ACP_CONFIG_CACHE_TTL_MS)
                    || (force && age_ms < ACP_PROBE_COALESCE_WINDOW_MS)
                {
                    return Ok(entry.options.clone());
                }
            }
        }
    }
    probe_acp_config_options(project_path, provider_id)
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
        let probed = probe_acp_config_options_singleflight(&project_path, provider_id.as_deref(), true);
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
                    let mut next_opts = options;
                    align_model_config_options(&mut next_opts, data.model.as_deref());
                    if data.config_options != next_opts {
                        data.config_options = next_opts;
                        if data.model.as_deref().unwrap_or_default().is_empty() {
                            if let Some(model) = acp::current_model_from_options(&data.config_options) {
                                data.model = Some(model);
                            }
                        }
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
fn probe_acp_config_options(project_path: &str, provider_id: Option<&str>) -> Result<Vec<AiConfigOption>> {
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
    while Instant::now() < deadline {
        let remain = deadline.saturating_duration_since(Instant::now());
        let Ok(value) = rx.recv_timeout(remain.min(Duration::from_millis(250))) else {
            continue;
        };
        let resp_id = value["id"].as_u64();
        if resp_id == Some(1) && !sent_new {
            if let Some(err) = value.get("error") {
                return Err(err["message"].as_str().unwrap_or("ACP initialize 失败").into());
            }
            sent_new = true;
            write_json(&mut stdin, acp::session_new_request(2, project_path))?;
            continue;
        }
        if resp_id == Some(2) {
            if let Some(err) = value.get("error") {
                return Err(err["message"].as_str().unwrap_or("ACP session/new 失败").into());
            }
            let options = acp::parse_config_options(&value["result"]);
            cache_acp_config_options(provider_id, &options);
            return Ok(options);
        }
    }
    Err("探测 Antigravity 模型列表超时".into())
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

fn env_dir(key: &str) -> Option<PathBuf> {
    let val = std::env::var_os(key)?;
    let path = PathBuf::from(val);
    if path.as_os_str().is_empty() { None } else { Some(path) }
}

fn user_skill_dirs(provider: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let home = dirs::home_dir();
    let push_unique = |list: &mut Vec<PathBuf>, candidate: PathBuf| {
        if !list.contains(&candidate) {
            list.push(candidate);
        }
    };
    match provider {
        "claude" => {
            if let Some(cfg) = env_dir("CLAUDE_CONFIG_DIR") {
                push_unique(&mut dirs, cfg.join("skills"));
            }
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".claude/skills"));
                push_unique(&mut dirs, h.join(".agents/skills"));
            }
        }
        "codex" => {
            if let Some(cfg) = env_dir("CODEX_HOME") {
                push_unique(&mut dirs, cfg.join("skills"));
            }
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".codex/skills"));
                push_unique(&mut dirs, h.join(".agents/skills"));
                push_unique(&mut dirs, h.join(".claude/skills"));
            }
        }
        "antigravity" => {
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".agents/skills"));
                push_unique(&mut dirs, h.join(".agent/skills"));
                push_unique(&mut dirs, h.join(".gemini/skills"));
                push_unique(&mut dirs, h.join(".claude/skills"));
            }
        }
        _ => {
            if let Some(ref h) = home {
                push_unique(&mut dirs, h.join(".agents/skills"));
                push_unique(&mut dirs, h.join(".claude/skills"));
            }
        }
    }
    dirs
}

fn scan_skills_in_dir(dir: &Path, found: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().trim().to_string();
        if name.is_empty() || name.starts_with('.') { continue; }
        let path = entry.path();
        if !path.is_dir() { continue; }
        if path.join("SKILL.md").is_file() || path.join("skill.md").is_file() {
            found.push(name);
        }
    }
}

fn scan_commands_in_dir(dir: &Path, found: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() { continue; }
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if !ext.eq_ignore_ascii_case("md") { continue; }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::trim) else { continue; };
        if stem.is_empty() || stem.starts_with('.') { continue; }
        found.push(stem.to_string());
    }
}

/// 扫描项目级与用户级 skill 目录（`<dir>/<name>/SKILL.md`）以及 Claude 的 `commands/*.md`，
/// 并合并进 `SlashCatalog`（不覆盖 CLI 返回的已有条目），解决原生会话在未启动 CLI 或 CLI 未上报
/// 项目级 / 用户级 skill 时无法通过 `/` 找到的问题。
pub(super) fn merge_project_skills(catalog: &mut SlashCatalog, project_path: &str, provider: &str) {
    let mut scan_dirs = Vec::new();
    let push_unique = |list: &mut Vec<PathBuf>, candidate: PathBuf| {
        if !list.contains(&candidate) {
            list.push(candidate);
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
            push_unique(&mut scan_dirs, root.join(rel));
        }
    }
    for dir in user_skill_dirs(provider) {
        push_unique(&mut scan_dirs, dir);
    }

    let mut found_skills: Vec<String> = Vec::new();
    for dir in &scan_dirs {
        scan_skills_in_dir(dir, &mut found_skills);
    }
    found_skills.sort();
    found_skills.dedup();
    for name in found_skills {
        if !catalog.skills.contains(&name) {
            catalog.skills.push(name.clone());
        }
        if !catalog.slash_commands.contains(&name) {
            catalog.slash_commands.push(name);
        }
    }

    if provider == "claude" {
        let mut cmd_dirs = Vec::new();
        if let Some(root) = project_root {
            push_unique(&mut cmd_dirs, root.join(".claude/commands"));
        }
        if let Some(cfg) = env_dir("CLAUDE_CONFIG_DIR") {
            push_unique(&mut cmd_dirs, cfg.join("commands"));
        }
        if let Some(home) = dirs::home_dir() {
            push_unique(&mut cmd_dirs, home.join(".claude/commands"));
        }
        let mut found_cmds: Vec<String> = Vec::new();
        for dir in &cmd_dirs {
            scan_commands_in_dir(dir, &mut found_cmds);
        }
        found_cmds.sort();
        found_cmds.dedup();
        for cmd in found_cmds {
            if !catalog.slash_commands.contains(&cmd) {
                catalog.slash_commands.push(cmd);
            }
        }
    }
}

fn initial_project_slash_catalog(project_path: &str, provider: &str) -> Option<SlashCatalog> {
    let mut catalog = SlashCatalog {
        skills: Vec::new(),
        slash_commands: Vec::new(),
        terminal_slash_commands: Vec::new(),
    };
    merge_project_skills(&mut catalog, project_path, provider);
    if catalog.skills.is_empty() && catalog.slash_commands.is_empty() {
        None
    } else {
        Some(catalog)
    }
}
