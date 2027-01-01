/// 打开历史列表前的增量索引（与 PC 端历史面板同一入口，剩余由后台补齐）。
pub fn rescan_history(app: &crate::runtime::AppHandle, agent: &str) -> Result<crate::models::session_history::SessionHistoryScanResult> {
    match agent {
        "claude" => super::claude_history_service::scan_and_index(app),
        "codex" => super::codex_history_service::scan_and_index(app),
        "antigravity" => super::antigravity_history_service::scan_and_index(app),
        _ => Err("未知 Agent，请选择 Claude 或 Codex".into()),
    }
}

/// 读取历史会话回放页（分页），三种 Agent 返回同一协议结构。
pub fn replay_page(agent: &str, session_id: &str, offset: usize, limit: usize) -> Result<crate::models::session_history::SessionReplayPage> {
    match agent {
        "claude" => super::claude_history_service::get_replay(session_id, offset, limit),
        "codex" => super::codex_history_service::get_replay(session_id, offset, limit),
        "antigravity" => super::antigravity_history_service::get_replay(session_id, offset, limit),
        _ => Err("未知 Agent，请选择 Claude 或 Codex".into()),
    }
}

static RESUME_HISTORY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 从 CLI 历史会话恢复为原生 AI 会话：绑定历史线程并预填最近消息，之后的发送
/// 走各 Agent 已有的续接通道（Claude `--resume`、Codex `thread/resume`）。
fn resume_from_history(owner: &str, input: CreateAiSession, resume_id: &str) -> Result<AiSession> {
    // 恢复全程持锁：find_by_thread 与落盘注册之间存在窗口，重复点击/双端同时恢复会各自新建绑定同一线程的会话。
    let _guard = RESUME_HISTORY_LOCK.lock().map_err(|_| "历史会话恢复锁不可用")?;
    let provider = input.provider.as_str();
    let initial_permission = normalize_permission_mode(input.permission_mode.as_deref())?;
    // 第一页只取元数据：标题、项目目录与消息总数均来自历史索引。
    let first = replay_page(provider, resume_id, 0, 1)?;
    if first.project_dir.trim().is_empty() { return Err("历史会话缺少项目目录，无法恢复".into()); }
    let selection = super::ai_catalog_service::session_selection(&input)?;
    let provider_id = selection.as_ref().map(|(id, _)| id.clone());
    let model = input.model.filter(|model| !model.trim().is_empty());
    let input_effort = input.reasoning_effort.clone();
    // 复用同一历史线程，并纠正之前恢复时被快速开始覆盖的模型配置。
    if let Some(existing) = find_by_thread(owner, provider, resume_id) {
        let cell = load(&existing.id, owner)?;
        let control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
        let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if data.provider_id != provider_id || data.model != model || data.reasoning_effort != input_effort {
            if control.is_some() || matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping") {
                return Err("该历史会话仍在执行，模型配置不一致，请先停止会话后重试".into());
            }
            let before = data.clone();
            data.provider_id = provider_id.clone();
            data.provider_name = selection.clone().map(|(_, name)| name);
            data.model = model.clone();
            data.reasoning_effort = input_effort.clone();
            let default_effort = super::ai_catalog_service::configured_default_effort(
                provider, data.provider_id.as_deref(), data.model.as_deref());
            data.config_options = match provider {
                "codex" => vec![codex_reasoning_config_option(input_effort.as_deref(), default_effort.as_deref())],
                "claude" => vec![claude_reasoning_config_option(input_effort.as_deref(), default_effort.as_deref())],
                _ => data.config_options.clone(),
            };
            if let Some(usage) = data.usage.as_mut() { usage.context = AiContextUsage::default(); }
            seed_context_window(&mut data);
            touch(&mut data);
            if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
        }
        // 空闲会话重进时刷新预填：上次恢复后转录可能又有新输出（电脑端或 Web 端续写过），
        // 直接复用旧 messages 会让客户端看到落后于历史索引的旧数据。预填仍取自索引，
        // 客户端点按恢复前会先触发一次 rescan；刷新失败不阻断恢复，沿用旧消息。
        if reused_prefill_needs_refresh(data.status.as_str(), control.is_some()) {
            if let Ok(fresh) = prefill_history_messages(provider, resume_id, first.total.max(0) as usize) {
                if prefill_differs(&data.messages, &fresh) {
                    let before = data.clone();
                    data.messages = fresh;
                    // 消息被整段替换后按新历史回填清单，否则会留下上一版预填的幽灵条目。
                    data.todos = todos_from_messages(&data.messages);
                    // 保持 updated_at 不变以防最近列表重排，但递增 revision 使实时推送与条件读取能感知消息更新。
                    data.revision = data.revision.saturating_add(1);
                    if persist_data(&cell, &data).is_err() { *data = before; }
                }
            }
        }
        // 同一历史线程已经在服务端有会话时不再新建文件，但仍要通知电脑端：
        // 手机可能刚从历史列表打开它，电脑端需要补开对应标签。
        let snapshot = data.clone();
        emit_created(&snapshot);
        drop(data);
        drop(control);
        emit_update(&cell);
        return Ok(snapshot);
    }
    let id = Uuid::new_v4().to_string();
    let path = directory()?.join(format!("{id}.json"));
    let title = if first.title.trim().is_empty() { "恢复的对话".to_string() } else { first.title };
    let messages = prefill_history_messages(provider, resume_id, first.total.max(0) as usize)?;
    // 历史预填里可能带 TodoWrite 摘要：据此还原底部清单（agents 不回填，历史子代理已结束）。
    let todos = todos_from_messages(&messages);
    let mut initial_usage = usage::initial();
    if first.input_tokens > 0 || first.output_tokens > 0 {
        initial_usage.session_total.tokens.input_tokens = Some(first.input_tokens.max(0) as u64);
        initial_usage.session_total.tokens.output_tokens = Some(first.output_tokens.max(0) as u64);
    }
    let effective_model = model.or_else(|| first.model.clone().filter(|m| !m.trim().is_empty()));
    let default_effort = super::ai_catalog_service::configured_default_effort(
        provider, provider_id.as_deref(), effective_model.as_deref());
    let resume_config_options = match provider {
        "antigravity" => {
            let mut opts = cached_acp_config_options(provider_id.as_deref());
            align_model_config_options(&mut opts, effective_model.as_deref());
            opts
        }
        "codex" => vec![codex_reasoning_config_option(input_effort.as_deref(), default_effort.as_deref())],
        "claude" => vec![claude_reasoning_config_option(input_effort.as_deref(), default_effort.as_deref())],
        _ => Vec::new(),
    };
    let slash_catalog = initial_project_slash_catalog(&PathService::normalize_child_process_path_str(&first.project_dir), provider, provider_id.as_deref());
    let mut data = AiSession { id: id.clone(), title, provider: provider.to_string(),
        provider_id, provider_name: selection.map(|(_, name)| name),
        project_path: PathService::normalize_child_process_path_str(&first.project_dir), model: effective_model, reasoning_effort: input.reasoning_effort.clone(),
        status: "idle".into(), messages, approvals: Vec::new(), error: None,
        usage: Some(initial_usage), usage_checkpoint: None,
        created_at: chrono::Utc::now().timestamp_millis(), updated_at: chrono::Utc::now().timestamp_millis(), revision: 1, result_revision: 0,
        owner: owner.into(), thread_id: Some(resume_id.to_string()), request_ids: Vec::new(), agent_selection_requests: Default::default(), delegation_contexts: Default::default(), pending_inputs: Vec::new(),
        slash_catalog, todos, agents: Vec::new(), thinking: None, prompt_suggestion: None, compactions: 0, desktop_open: false, config_options: resume_config_options, queue_paused: false,
        plan_mode: input.plan_mode, permission_mode: initial_permission, pending_handoff_context: None, forked_from: None, worktree: None, fork_from_thread_id: None, turn_checkpoints: HashMap::new(), provider_threads: std::collections::HashMap::new(), delegated_from: None, hidden_in_list: false, orchestration: None, };
    seed_context_window(&mut data);
    let cell = Cell::new(data.clone(), path);
    persist(&cell)?;
    {
        let mut reg = registry().lock().map_err(|_| "AI 会话状态不可用")?;
        let cell_path = cell.path.clone();
        reg.insert(cell_path.clone(), cell);
        evict_idle_registry_entries(&mut reg, &cell_path);
    }
    emit_created(&data);
    Ok(data)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadMatchHeader {
    #[serde(default)]
    owner: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    thread_id: Option<String>,
}

/// 在已落盘的 AI 会话里找绑定同一历史线程的会话（磁盘 JSON 持久化过 owner 与 threadId）。
fn find_by_thread(owner: &str, provider: &str, thread_id: &str) -> Option<AiSession> {
    if let Ok(reg) = registry().lock() {
        for cell in reg.values() {
            if let Ok(data) = cell.data.lock() {
                if data.owner == owner && data.provider == provider && data.thread_id.as_deref() == Some(thread_id) {
                    return Some(data.clone());
                }
            }
        }
    }
    let dir = directory().ok()?;
    find_by_thread_in(&dir, owner, provider, thread_id)
}

fn find_by_thread_in(dir: &Path, owner: &str, provider: &str, thread_id: &str) -> Option<AiSession> {
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if !path.extension().is_some_and(|ext| ext == "json") { continue; }
        if let Ok(cache) = meta_cache().lock() {
            if let Some(cached) = cache.get(&path) {
                if cached.owner != owner || cached.meta.provider != provider { continue; }
            }
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(header) = serde_json::from_slice::<ThreadMatchHeader>(&bytes) else { continue };
        if header.owner != owner || header.provider != provider || header.thread_id.as_deref() != Some(thread_id) { continue; }
        if let Ok(data) = serde_json::from_slice::<AiSession>(&bytes) { return Some(data); }
    }
    None
}

/// 复用已恢复的历史会话时是否刷新预填：有进程在跑（control 存在）或状态属于执行中一律不动消息。
fn reused_prefill_needs_refresh(status: &str, has_control: bool) -> bool {
    !has_control && !matches!(status, "running" | "approval" | "background" | "stopping")
}

/// 预填差异判定：条数或任一条 id/role/text/created_at 变化即视为有新内容（AiMessage 未实现 PartialEq）。
fn prefill_differs(old: &[AiMessage], fresh: &[AiMessage]) -> bool {
    old.len() != fresh.len() || old.iter().zip(fresh).any(|(a, b)| {
        a.id != b.id || a.role != b.role || a.text != b.text || a.created_at != b.created_at
    })
}

/// 预填历史消息：按 seq 保留最近若干条，角色收敛到客户端支持的三种。
fn prefill_history_messages(provider: &str, session_id: &str, total: usize) -> Result<Vec<AiMessage>> {
    if total == 0 { return Ok(Vec::new()); }
    let mut messages = Vec::new();
    let mut offset = total.saturating_sub(RESUME_PREFILL_MESSAGES);
    while offset < total {
        let page = replay_page(provider, session_id, offset, 100)?;
        if page.messages.is_empty() { break; }
        let mut advanced = false;
        for item in page.messages {
            if offset >= total { break; }
            offset += 1; advanced = true;
            if !matches!(item.role.as_str(), "user" | "assistant" | "tool") { continue; }
            if !item.text.trim().is_empty() {
                // Skill 展开在历史里已被解析成 `skill_name`：沿用该标记，恢复后渲染成
                // 可折叠的 skill 卡片，而不是把整段技能原文当成用户发送的消息。
                messages.push(AiMessage { tool_running: false, id: format!("history-{}", item.seq), role: item.role.clone(), text: item.text.clone(), created_at: item.timestamp.unwrap_or(0), skill_name: item.skill_name.clone(), model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: false, system_notice: None, agent_provider: None, });
            }
            // 任务类工具的入参在历史里以工具摘要形式保留：单独成条并打标记供回填清单。
            for (index, tool) in item.tools.iter().enumerate() {
                if !is_task_tool(&tool.name) { continue; }
                let text = if tool.summary.is_empty() { tool.name.clone() } else { format!("{}\n{}", tool.name, tool.summary) };
                messages.push(AiMessage { tool_running: false, id: format!("history-{}-{index}", item.seq), role: "tool".into(), text, created_at: item.timestamp.unwrap_or(0), skill_name: None, model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: true, system_notice: None, agent_provider: None, });
            }
        }
        if !advanced { break; }
    }
    Ok(messages)
}
pub fn create(owner: &str, input: CreateAiSession) -> Result<AiSession> {
    if input.resume_session_id.as_deref().is_some_and(|id| !id.trim().is_empty()) { return new_session(owner, input); }
    save_new_session(new_session(owner, input)?)
}

fn history_messages(session_id: &str, history: &crate::models::session_history::SessionReplayPage) -> Vec<AiMessage> {
    let mut result = Vec::new();
    for message in &history.messages {
        if !message.text.trim().is_empty() {
            result.push(AiMessage { tool_running: false, id: format!("history-{session_id}-{}", message.seq), role: message.role.clone(),
                text: message.text.clone(), created_at: message.timestamp.unwrap_or(history.updated_at),
                skill_name: message.skill_name.clone(), model_switch: None, subagent_key: None, subagent: None, images: Vec::new(), todo: false, system_notice: None, agent_provider: None, });
        }
        // 每个工具单独成一条 `工具名\n入参摘要`：任务类工具据此打标记并回填清单，
        // 与实时链路的正文格式完全一致（此前 join 进同一条消息会让回填无从识别）。
        for (index, tool) in message.tools.iter().enumerate() {
            let text = if tool.summary.is_empty() { tool.name.clone() } else { format!("{}\n{}", tool.name, tool.summary) };
            result.push(AiMessage { tool_running: false, id: format!("history-{session_id}-{}-{}", message.seq, index), role: "tool".into(),
                text, created_at: message.timestamp.unwrap_or(history.updated_at),
                skill_name: None, model_switch: None, subagent_key: None, subagent: None, images: Vec::new(),
                todo: is_task_tool(&tool.name), system_notice: None, agent_provider: None, });
        }
    }
    result
}

/// 保留原生 threadId，首条新消息走现有 thread/resume，而非新建无上下文的线程。
pub fn resume_codex_history(owner: &str, session_id: &str, project_path: String, input: ResumeCodexHistory,
    history: crate::models::session_history::SessionReplayPage) -> Result<AiSession> {
    Uuid::parse_str(session_id).map_err(|_| "Codex 历史会话标识无效")?;
    let _guard = RESUME_HISTORY_LOCK.lock().map_err(|_| "历史会话恢复锁不可用")?;
    let mut data = new_session(owner, CreateAiSession { provider: "codex".into(), provider_id: input.provider_id,
        project_path, model: input.model, reasoning_effort: input.reasoning_effort, resume_session_id: None,
        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: None })?;
    // 网络重试或重复点击复用同账号、同线程和同启动配置的会话，不产生重复副本；
    // 先按列表元数据剪枝，避免把无关冷会话全部加载进 REGISTRY。
    for item in list(owner)? {
        if item.provider != "codex"
            || item.project_path != data.project_path
            || item.provider_id != data.provider_id
            || item.model != data.model
            || item.reasoning_effort != data.reasoning_effort
        {
            continue;
        }
        let Ok(existing) = get(&item.id, owner) else { continue; };
        if existing.provider == "codex" && existing.thread_id.as_deref() == Some(session_id)
            && existing.project_path == data.project_path && existing.provider_id == data.provider_id
            && existing.model == data.model && existing.reasoning_effort == data.reasoning_effort {
            // 复用同一条 Codex 线程时同样广播，保证手机从历史面板再次打开后，
            // 电脑端能补开标签并立即看到该会话。
            emit_created(&existing);
            if let Ok(cell) = load(&existing.id, owner) { emit_update(&cell); }
            return Ok(existing);
        }
    }
    data.title = history.title.clone();
    data.thread_id = Some(session_id.into());
    data.messages = history_messages(session_id, &history);
    data.todos = todos_from_messages(&data.messages);
    // 历史索引缺少完整缓存与推理分项，不把不完整的旧统计冒充完整累计。
    data.usage = None;
    save_new_session(data)
}
pub fn delete(id: &str, owner: &str) -> Result<()> {
    let cell = load(id, owner)?;
    {
        let _cold_guard = cold_io_lock().lock().map_err(|_| "AI 会话状态不可用")?;
        let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if control.is_some() && !matches!(data.status.as_str(), "idle" | "forceStopped") {
            return Err("会话正在执行，请先中断再删除".into());
        }
        if let Some(ref wt) = data.worktree {
            ensure_worktree_clean_and_remove(wt)?;
        }
        fs::remove_file(&cell.path).map_err(|e| format!("删除 AI 会话失败：{e}"))?;
        cell.deleted.store(true, Ordering::Release);
        // 空闲会话仍保留常驻 CLI 进程；删除时退出，但不能再执行普通收尾把文件写回来。
        if let Some(worker) = control.take() { let _ = worker.tx.send(Control::Retire); }
        drop(data);
        registry().lock().map_err(|_| "AI 会话状态不可用")?.remove(&cell.path);
        invalidate_meta_cache(&cell.path);
    }
    cascade_stop_children_of(id, owner, true);
    if let Ok(mut changes) = session_change_registry().lock() {
        changes.remove(id);
    }
    notify_list_changed_for(owner);
    // 跨端同步：其他客户端据此关闭已删除会话的标签。
    if let Some(app) = APP.get() { let _ = app.emit("ai-session-removed", id.to_string()); }
    Ok(())
}
pub fn stop(id: &str, owner: &str) -> Result<()> {
    let cell = load(id, owner)?;
    let control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut stopped = false;
    if let Some(worker) = control.as_ref() {
        {
            let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
            if !matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping") {
                return Ok(());
            }
            data.status = "stopping".into();
            settle_agents(&mut data, "stopped");
            usage::end_turn(&mut data);
            touch(&mut data);
            stopped = true;
        }
        // 先置状态再杀进程，worker 收尾可优先看到中断原因；不等待队列消费或 stdin 写入。
        worker.signal.stop();
        let _ = worker.tx.send(Control::Stop);
    }
    drop(control);
    if stopped {
        emit_update(&cell);
        cascade_stop_children_of(id, owner, false);
    }
    Ok(())
}

/// 强制结束：不再等待 CLI 响应，立即摘掉旧 worker 的控制通道并把会话落为
/// forceStopped。旧 worker 随后自然退出时只能回收进程树，不能再改写状态、
/// 清空错误或启动排队中的下一回合。
///
/// 审批与排队消息一并清空：两者都依赖已经不可信的旧进程，保留只会让用户误以为
/// 任务仍会继续。聊天记录、用量和 CLI 线程标识保留，下一条消息仍可用 --resume
/// / thread resume 续接上下文。
pub fn force_stop(id: &str, owner: &str) -> Result<AiSession> {
    force_stop_response(id, owner, false)
}
pub fn force_stop_response(id: &str, owner: &str, compact: bool) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
    let before = data.clone();
    // 先保存最终正文与用量。持久化失败时保留原状态，避免界面已显示结束但磁盘仍停在运行中。
    usage::finish_turn(&mut data);
    settle_agents(&mut data, "stopped");
    thinking_clear(&mut data);
    data.approvals.clear();
    data.pending_inputs.clear();
    data.queue_paused = false;
    for item in data.messages.iter_mut() { item.tool_running = false; }
    data.status = "forceStopped".into();
    // 强制结束是用户主动确认的终态，不借用 error 字段，避免手机页显示成执行故障。
    data.error = None;
    touch(&mut data);
    data.result_revision = data.revision;
    if let Err(error) = persist_data(&cell, &data) {
        *data = before;
        return Err(error);
    }
    // 原子交接：之后到达的发送会看到 forceStopped 和空控制通道，直接启动新 worker。
    // 旧 worker 仍可能在读管道，收到 ForceStop 后由 Drop 回收整棵进程树。
    if let Some(worker) = control.take() {
        worker.signal.stop();
        let _ = worker.tx.send(Control::ForceStop);
    }
    let snapshot = response_snapshot(&data, compact);
    drop(data);
    drop(control);
    cascade_stop_children_of(id, owner, true);
    emit_update(&cell);
    Ok(snapshot)
}


/// 回收空闲会话的常驻 CLI 进程，保留会话记录以便继续打开 / 恢复。
///
/// 定时任务每轮执行结束后调用：否则按小时任务会留下一个常驻 Claude 进程，
/// 很快就会堆积。语义与 `delete` 的进程回收部分一致，但不动会话文件。
pub fn release_process(id: &str, owner: &str) -> Result<()> {
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    // forceStopped 是用户强制终止后的终态：旧 worker 已经摘除，不能再发 Retire 造成状态交换。
    if data.status != "idle" || !data.approvals.is_empty() || !data.pending_inputs.is_empty() {
        return Ok(());
    }
    if let Some(worker) = control.take() {
        let _ = worker.tx.send(Control::Retire);
    }
    Ok(())
}

/// 清掉被误记成子代理的后台命令（历史数据迁移）。
///
/// 有 `task_type` 的记录直接按类型剔除；更早的会话没有该字段，则看它的
/// `tool_use_id` 在主线程消息里对应的工具名——后台 Bash 任务的 `tool_use_id`
/// 指向的是 `Bash` 调用，而子代理只由 `Task` / `Agent` 启动。找不到工具消息的
/// 条目（历史被截断）保持原样，宁多勿删。
fn prune_non_subagent_agents(data: &mut AiSession) {
    if data.agents.is_empty() { return; }
    let mut tool_names: HashMap<String, String> = HashMap::new();
    for message in &data.messages {
        if message.subagent.is_some() || message.role != "tool" { continue; }
        let Some((name, _)) = message.text.split_once('\n') else { continue; };
        // 工具消息 id 形如 `{turn}-tool-{tool_use_id}`（结果类是 `-result-`）。
        if let Some(tool_id) = message.id.rsplit_once("-tool-").map(|(_, id)| id) {
            tool_names.entry(tool_id.to_string()).or_insert_with(|| name.to_string());
        }
    }
    data.agents.retain(|agent| {
        if matches!(agent.task_type.as_deref(), Some("local_bash" | "background_shell")) { return false; }
        match agent.tool_use_id.as_deref().and_then(|id| tool_names.get(id)) {
            Some(name) => subagent_tool_name(name),
            None => true,
        }
    });
}

/// 子代理状态落终态：用于中断、进程退出、/clear 等「不会再收到 task_* 事件」的场合。
/// 只处理仍在运行中的条目，已结束的保留原状态与耗时。
fn settle_agents(data: &mut AiSession, status: &str) {
    let now = chrono::Utc::now().timestamp_millis();
    for agent in data.agents.iter_mut().filter(|agent| agent.status == "running" && agent.origin.as_deref() != Some("delegated")) {
        agent.status = status.into();
        agent.current_action = None;
        agent.ended_at.get_or_insert(now);
        if agent.duration_ms.is_none() {
            agent.duration_ms = Some(now.saturating_sub(agent.started_at).max(0));
        }
    }
}

fn push_model_switch_divider(data: &mut AiSession, before: &AiSession, to_provider_name: Option<String>, to_model: Option<String>) {
    let from_provider = before.provider_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let to_provider = to_provider_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let same_provider = from_provider.is_some() && from_provider == to_provider;
    let from_label = [before.model.as_deref(), (!same_provider).then_some(from_provider).flatten()].into_iter()
        .flatten().map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
    let to_label = [to_model.as_deref(), (!same_provider).then_some(to_provider).flatten()].into_iter()
        .flatten().map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
    let switch_text = format!(
        "模型切换：{} → {}",
        if from_label.is_empty() { "服务端默认" } else { &from_label },
        if to_label.is_empty() { "服务端默认" } else { &to_label }
    );
    let switch = crate::models::ai_chat::ModelSwitch {
        from_provider: before.provider_name.clone(),
        from_model: before.model.clone(),
        to_provider: to_provider_name,
        to_model,
    };
    data.messages.push(AiMessage { tool_running: false,
        id: format!("switch-{}", Uuid::new_v4()),
        role: "system".into(),
        text: switch_text,
        created_at: chrono::Utc::now().timestamp_millis(),
        skill_name: None,
        subagent: None,
        subagent_key: None,
        model_switch: Some(switch),
        images: Vec::new(),
        todo: false,
        system_notice: None, agent_provider: None,
    });
}

/// 会话中途切换供应商与模型（支持 Claude / Codex / Antigravity 原生会话）。
///
/// - Claude / Codex：空闲时退休常驻 CLI 进程，写入新配置与切换分段；下一条消息由
///   `run_turn` 按新配置 `prepare()` 并续接上下文（Claude `--resume` / Codex `thread/resume`）。
/// - Antigravity：同账号仅切模型时若 ACP 进程存活则直接热发 `session/set_config_option`；
///   切换账号或尚无常驻进程时写入新配置并在下次启动后自动应用目标模型。
pub fn switch_model(id: &str, owner: &str, provider_id: &str, model: &str) -> Result<AiSession> {
    let cell = load(id, owner)?;
    // 与发送、删除、回合交接共用 control 锁：不会与 start_turn 交错。
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !matches!(data.provider.as_str(), "claude" | "codex" | "antigravity") {
        return Err("当前会话类型不支持切换模型".into());
    }
    let normalized_model = model.trim().to_string();
    let model_opt = if normalized_model.is_empty() { None } else { Some(normalized_model.clone()) };
    let effective_provider_id = if provider_id.trim().is_empty() {
        data.provider_id.as_deref().unwrap_or(if data.provider == "antigravity" { "default:antigravity" } else { "" })
    } else {
        provider_id.trim()
    };
    let selection = super::ai_catalog_service::selection(&data.provider, Some(effective_provider_id), Some(&normalized_model))?;
    let (to_provider, to_name) = selection.ok_or("所选供应商无效，请刷新后重新选择")?;
    if data.provider_id.as_deref().unwrap_or(&format!("default:{}", data.provider)) == to_provider.as_str() && data.model.as_deref() == model_opt.as_deref() {
        return Ok(data.clone());
    }
    let same_agy_account = data.provider == "antigravity"
        && data.provider_id.as_deref().unwrap_or("default:antigravity") == to_provider.as_str();
    let same_claude_provider = data.provider == "claude"
        && data.provider_id.as_deref().unwrap_or(&format!("default:{}", data.provider)) == to_provider.as_str();
    let is_idle_now = data.status == "idle" && data.pending_inputs.is_empty();
    let before = data.clone();
    let mut agy_hot_config: Option<(String, String)> = None;
    if data.provider == "antigravity" { data.reasoning_effort = None; }
    if same_agy_account {
        if let Some(ref m) = model_opt {
            if let Some(opt) = data.config_options.iter_mut().find(|item| item.category.as_deref() == Some("model") || item.id == "model") {
                opt.current_value = m.clone();
            }
            let model_config_id = data.config_options.iter()
                .find(|item| item.category.as_deref() == Some("model") || item.id == "model")
                .map(|item| item.id.clone())
                .unwrap_or_else(|| "model".into());
            agy_hot_config = Some((model_config_id, m.clone()));
        }
    } else if data.provider == "antigravity" {
        let mut cached = cached_acp_config_options(Some(&to_provider));
        align_model_config_options(&mut cached, model_opt.as_deref());
        data.config_options = cached;
    }
    push_model_switch_divider(&mut data, &before, Some(to_name.clone()), model_opt.clone());
    data.provider_id = Some(to_provider);
    data.provider_name = Some(to_name);
    data.model = model_opt.clone();
    let default_effort = super::ai_catalog_service::configured_default_effort(
        &data.provider, data.provider_id.as_deref(), data.model.as_deref());
    if data.provider == "codex" {
        // 切换 Codex 供应商或模型后清空会话级推理档位覆盖，回落到新模型自身配置。
        data.reasoning_effort = None;
        data.config_options = vec![codex_reasoning_config_option(None, default_effort.as_deref())];
    } else if data.provider == "claude" {
        data.config_options = vec![claude_reasoning_config_option(data.reasoning_effort.as_deref(), default_effort.as_deref())];
    }
    clear_configured_window(&mut data);
    seed_context_window(&mut data);
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if same_agy_account {
        if let Some((model_config_id, m)) = agy_hot_config {
            if let Some(worker) = control.as_ref() {
                let _ = worker.tx.send(Control::SetConfigOption {
                    config_id: model_config_id,
                    value: m,
                });
            }
        }
    } else if same_claude_provider {
        // 同一 Claude 供应商内换模型：通过 set_model 控制请求热切，不杀掉常驻进程。
        // 若常驻进程不存在或热切换随后被 CLI 拒绝，由 worker 标记 retire_after_turn 回退重启。
        let hot_value = model_opt.unwrap_or_else(|| "default".into());
        let sent = control.as_ref().is_some_and(|worker| worker.tx.send(Control::SetConfigOption {
            config_id: "model".into(), value: hot_value,
        }).is_ok());
        if !sent {
            if is_idle_now {
                cell.retire_after_turn.store(false, Ordering::Release);
                if let Some(worker) = control.take() { let _ = worker.tx.send(Control::Retire); }
            } else {
                cell.retire_after_turn.store(true, Ordering::Release);
            }
        }
    } else if is_idle_now {
        // 空闲时立即退休常驻进程（不会写回文件），下次发送消息即按新配置启动。
        cell.retire_after_turn.store(false, Ordering::Release);
        if let Some(worker) = control.take() { let _ = worker.tx.send(Control::Retire); }
    } else {
        // 运行中允许修改配置，但不打断当前回合：标记当前回合结束后再退休旧进程，下一次新消息生效。
        cell.retire_after_turn.store(true, Ordering::Release);
    }
    let snapshot = data.clone();
    drop(data);
    drop(control);
    emit_update(&cell);
    Ok(snapshot)
}

/// 会话内更新动态配置项（Antigravity ACP 模型/模式/思考强度，或 Codex 思考等级）。
/// 运行中修改不会打断当前回合，将在下一次发送新消息时生效。
pub fn set_config_option(id: &str, owner: &str, config_id: &str, value: &str) -> Result<AiSession> {
    let config_id = config_id.trim();
    let value = value.trim();
    if config_id.is_empty() || value.is_empty() {
        return Err("配置项标识与目标值不能为空".into());
    }
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if matches!(data.provider.as_str(), "codex" | "claude") {
        if config_id != "reasoning_effort" && config_id != "thought_level" {
            return Err("当前会话仅支持调整思考等级".into());
        }
        let next_effort = if value.eq_ignore_ascii_case("default") {
            None
        } else {
            let normalized = value.to_ascii_lowercase();
            let valid = if data.provider == "codex" {
                super::codex_catalog::CODEX_CATALOG_REASONING_LEVELS.iter().any(|(level, _)| *level == normalized.as_str())
            } else {
                matches!(normalized.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
            };
            if !valid {
                return Err("所选思考等级无效".into());
            }
            Some(normalized)
        };
        if data.reasoning_effort == next_effort && !data.config_options.is_empty() {
            return Ok(data.clone());
        }
        let default_effort = super::ai_catalog_service::configured_default_effort(
            &data.provider, data.provider_id.as_deref(), data.model.as_deref());
        let before = data.clone();
        data.reasoning_effort = next_effort.clone();
        data.config_options = if data.provider == "codex" {
            vec![codex_reasoning_config_option(next_effort.as_deref(), default_effort.as_deref())]
        } else {
            vec![claude_reasoning_config_option(next_effort.as_deref(), default_effort.as_deref())]
        };
        touch(&mut data);
        if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
        let hot_sent = if data.provider == "claude" {
            control.as_ref().is_some_and(|worker| worker.tx.send(Control::SetConfigOption {
                config_id: "reasoning_effort".into(),
                value: next_effort.clone().unwrap_or_else(|| "default".into()),
            }).is_ok())
        } else { false };
        if !hot_sent {
            if data.status == "idle" && data.pending_inputs.is_empty() {
                cell.retire_after_turn.store(false, Ordering::Release);
                if let Some(worker) = control.take() { let _ = worker.tx.send(Control::Retire); }
            } else {
                cell.retire_after_turn.store(true, Ordering::Release);
            }
        }
        let snapshot = data.clone();
        drop(data);
        drop(control);
        emit_update(&cell);
        return Ok(snapshot);
    }
    if data.provider != "antigravity" {
        return Err("当前会话不支持动态配置切换".into());
    }
    let before = data.clone();
    let mut is_model = config_id == "model";
    let mut is_mode = config_id == "mode";
    let mut is_effort = false;
    if let Some(opt) = data.config_options.iter_mut().find(|item| item.id == config_id) {
        if opt.category.as_deref() == Some("model") { is_model = true; }
        if opt.category.as_deref() == Some("mode") { is_mode = true; }
        is_effort = acp_effort_option(opt);
        opt.current_value = value.to_string();
    }
    if is_mode { data.plan_mode = value == "plan"; }
    if is_effort { data.reasoning_effort = Some(value.into()); }
    if is_model && before.model.as_deref() != Some(value) {
        data.reasoning_effort = None;
        let provider_name = data.provider_name.clone();
        push_model_switch_divider(&mut data, &before, provider_name, Some(value.to_string()));
        data.model = Some(value.to_string());
    } else if is_model {
        data.model = Some(value.to_string());
    }
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if let Some(worker) = control.as_ref() {
        let _ = worker.tx.send(Control::SetConfigOption {
            config_id: config_id.to_string(),
            value: value.to_string(),
        });
    }
    let snapshot = data.clone();
    drop(data);
    drop(control);
    emit_update(&cell);
    Ok(snapshot)
}

/// 只探测派发目标，不能变更主会话的供应商、进程或动态配置。
pub fn dispatch_config_options(id: &str, owner: &str, provider_id: &str, model: &str) -> Result<Vec<AiConfigOption>> {
    if model.len() > 256 || model.chars().any(char::is_control) { return Err("Antigravity 模型 ID 无效".into()); }
    let project = metadata(id, owner)?.project_path;
    let (provider, _, _) = resolve_handoff_selection("antigravity", provider_id, "", None)?;
    let (provider, _) = super::ai_catalog_service::selection("antigravity", Some(&provider), None)?
        .ok_or("请选择有效的 Antigravity 账号")?;
    // 不使用 cached_acp_config_options 的跨账号回退；未命中时复用会话探测的单飞锁。
    let mut options = probe_acp_config_options_singleflight(&project, Some(&provider), false, Some(model.trim()))?;
    options.retain(|opt| opt.category.as_deref() == Some("model") || opt.id == "model" || acp_effort_option(opt));
    Ok(options)
}

/// 探测并填充 Antigravity 会话的 ACP 动态配置项（用于新建尚未发首条消息前展示真实模型列表）。
/// - `force = false`：只读取内存/磁盘持久化缓存，永不主动后台刷新；仅在本地完全无缓存且无预热 worker 时才探测一次。
/// - `force = true`：用户手动点击「刷新」时重新探测并更新内存、磁盘缓存与当前会话。
pub fn probe_config_options(id: &str, owner: &str, force: bool) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let (project_path, provider_id, has_existing) = {
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if data.provider != "antigravity" {
            return Ok(data.clone());
        }
        if !force && !data.config_options.is_empty() {
            return Ok(data.clone());
        }
        (data.project_path.clone(), data.provider_id.clone(), !data.config_options.is_empty())
    };
    let options = if !force {
        let cached = cached_acp_config_options(provider_id.as_deref());
        if !cached.is_empty() {
            cached
        } else if cell.control.lock().ok().is_some_and(|ctrl| ctrl.is_some()) {
            // 预热 worker 正在启动同一会话的 agy acp 握手，握手完成后会自动回写 configOptions 并推送更新，避免并发拉起第二个进程。
            return get(id, owner);
        } else {
            probe_acp_config_options_singleflight(&project_path, provider_id.as_deref(), false, None)?
        }
    } else {
        probe_acp_config_options_singleflight(&project_path, provider_id.as_deref(), true, None)?
    };
    if options.is_empty() {
        return get(id, owner);
    }
    let snapshot = {
        let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        let mut changed = false;
        if force || data.config_options.is_empty() || !has_existing {
            let mut next_opts = options;
            align_model_config_options(&mut next_opts, data.model.as_deref());
            if data.model.as_deref().unwrap_or_default().is_empty() {
                if let Some(model) = acp::current_model_from_options(&next_opts) {
                    data.model = Some(model);
                }
            }
            if data.config_options != next_opts {
                data.config_options = next_opts;
                changed = true;
            }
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
        }
        data.clone()
    };
    emit_update(&cell);
    Ok(snapshot)
}
fn build_approval_receipt(pending: &AiApproval, input: &AnswerAiApproval) -> AiMessage {
    let accepted = matches!(input.decision.as_str(), "accept" | "acceptForSession" | "allow" | "approve");
    let decision = if accepted { "accept" } else { "decline" }.to_string();
    let questions = pending.details.get("questions").and_then(Value::as_array);
    let is_question = questions.is_some_and(|q| !q.is_empty())
        || pending.method == approval::CLAUDE_HOOK_METHOD
        || pending.method.contains("requestUserInput");
    let title = if is_question {
        if accepted { "已回答问题" } else { "已跳过问题" }
    } else if accepted {
        "已允许操作"
    } else {
        "已拒绝操作"
    }.to_string();
    let trim_short = |raw: &str, max_chars: usize| -> String {
        let first_line = raw.lines().next().unwrap_or(raw).trim();
        let mut short: String = first_line.chars().take(max_chars).collect();
        if first_line.chars().count() > max_chars { short.push('…'); }
        short
    };
    let detail = if is_question {
        let mut parts: Vec<String> = Vec::new();
        if accepted {
            let mut seen_keys = HashSet::new();
            let extract_ans = |v: &Value| -> String {
                v.as_str().map(str::to_string).or_else(|| {
                    v.get("answers").and_then(Value::as_array).map(|arr| {
                        arr.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("、")
                    })
                }).unwrap_or_default().trim().to_string()
            };
            if let Some(items) = questions {
                for q in items {
                    let Some(qid) = q["id"].as_str() else { continue; };
                    let Some(val) = input.answers.get(qid) else { continue; };
                    seen_keys.insert(qid.to_string());
                    let ans = extract_ans(val);
                    if ans.is_empty() { continue; }
                    let label = q["header"].as_str().map(str::trim).filter(|s| !s.is_empty())
                        .or_else(|| q["question"].as_str().map(str::trim).filter(|s| !s.is_empty()))
                        .unwrap_or("");
                    let label_short = trim_short(label, 24);
                    let ans_short = trim_short(&ans, 60);
                    parts.push(if label_short.is_empty() { ans_short } else { format!("{label_short}: {ans_short}") });
                }
            }
            if let Some(map) = input.answers.as_object() {
                for (k, v) in map {
                    if seen_keys.contains(k) { continue; }
                    let ans = extract_ans(v);
                    if ans.is_empty() { continue; }
                    let key_short = trim_short(k, 24);
                    let ans_short = trim_short(&ans, 60);
                    parts.push(if key_short.is_empty() { ans_short } else { format!("{key_short}: {ans_short}") });
                }
            }
        } else if let Some(items) = questions {
            for q in items {
                let label = q["header"].as_str().map(str::trim).filter(|s| !s.is_empty())
                    .or_else(|| q["question"].as_str().map(str::trim).filter(|s| !s.is_empty()))
                    .unwrap_or("");
                if !label.is_empty() {
                    parts.push(trim_short(label, 40));
                }
            }
        }
        parts.join("；")
    } else {
        let raw = pending.details["command"].as_str()
            .or_else(|| pending.details["parsedCmd"].as_str())
            .or_else(|| pending.details["title"].as_str())
            .or_else(|| pending.details["toolName"].as_str())
            .or_else(|| pending.details["tool_name"].as_str())
            .or_else(|| pending.details["filePath"].as_str())
            .or_else(|| pending.details["reason"].as_str())
            .map(str::trim)
            .unwrap_or("");
        trim_short(raw, 90)
    };
    let detail = match input.feedback.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(fb) if detail.is_empty() => format!("意见：{fb}"),
        Some(fb) => format!("{detail}｜意见：{fb}"),
        None => detail,
    };
    let text = if detail.is_empty() { title.clone() } else { format!("{title}：{detail}") };
    AiMessage { tool_running: false,
        id: format!("sys-approval-{}", pending.id),
        role: "system".into(),
        text,
        created_at: chrono::Utc::now().timestamp_millis(),
        skill_name: None,
        subagent: None,
        subagent_key: None,
        model_switch: None,
        images: Vec::new(),
        todo: false,
        system_notice: Some(crate::models::ai_chat::AiSystemNotice {
            kind: "approvalReceipt".into(),
            title,
            detail: (!detail.is_empty()).then_some(detail),
            decision: Some(decision), child_session_id: None,
        }), agent_provider: None,
    }
}
fn append_approval_receipt(data: &mut AiSession, receipt: AiMessage) {
    if !data.messages.iter().any(|m| m.id == receipt.id) {
        data.messages.push(receipt);
    }
}
pub fn answer(id: &str, owner: &str, input: AnswerAiApproval) -> Result<()> {
    let cell = load(id, owner)?;
    let pending = {
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        let pending = data.approvals.iter().find(|a| a.id == input.approval_id).ok_or("该请求已经结束，请刷新会话")?;
        approval::validate(pending, &input)?;
        pending.clone()
    };
    let receipt = build_approval_receipt(&pending, &input);
    let mode_override = if input.decision == "accept" {
        input.mode_override.as_deref().map(str::trim)
            .filter(|m| approval::is_valid_permission_mode_value(m))
            .map(str::to_string)
    } else {
        None
    };
    if pending.method == approval::CLAUDE_HOOK_METHOD {
        if input.decision == "accept" {
            super::ClaudeHookService::answer_all(&input.approval_id, approval::claude_hook_answers(&pending, &input)?)?;
        } else { super::ClaudeHookService::decline(&input.approval_id)?; }
        update(&cell, |data| {
            if let Some(mode) = mode_override {
                if mode == "plan" { data.plan_mode = true; }
                else { data.plan_mode = false; data.permission_mode = Some(mode); }
            }
            data.approvals.retain(|item| item.id != input.approval_id);
            append_approval_receipt(data, receipt);
            if data.status == "approval" && data.approvals.is_empty() { data.status = "running".into(); }
        });
        let is_question = business_question_summary(std::slice::from_ref(&pending)).is_some();
        crate::services::orchestration_service::record_tool_approval_receipt(owner, id, &input.approval_id, &input.decision, is_question);
        return Ok(());
    }
    let approval_id_for_receipt = input.approval_id.clone();
    let decision_for_receipt = input.decision.clone();
    let result = cell.control.lock().map_err(|_| "AI 会话状态不可用")?.as_ref().ok_or("执行已经结束")?
        .tx.send(Control::Approval(input)).map_err(|_| "执行已经结束".to_string());
    if result.is_ok() {
        update(&cell, |data| {
            if let Some(mode) = mode_override {
                if mode == "plan" { data.plan_mode = true; }
                else { data.plan_mode = false; data.permission_mode = Some(mode); }
            }
            append_approval_receipt(data, receipt);
        });
        let is_question = business_question_summary(std::slice::from_ref(&pending)).is_some();
        crate::services::orchestration_service::record_tool_approval_receipt(owner, id, &approval_id_for_receipt, &decision_for_receipt, is_question);
    }
    result
}
/// 单条消息最多附带的图片数量与体积：base64 解码后校验，防止超大附件拖垮会话与 CLI。
const MAX_IMAGE_COUNT: usize = 8;
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_IMAGE_TOTAL_BYTES: usize = 24 * 1024 * 1024;

/// 把客户端提交的 base64 图片写入 `ClientData/ai-images`，返回只含元数据的附件。
/// 消息与排队项只保存路径，不内嵌 base64，避免会话文件与推送帧被大图撑爆。
fn save_send_images(images: &[SendAiImage]) -> Result<Vec<AiImage>> {
    if images.is_empty() { return Ok(Vec::new()); }
    if images.len() > MAX_IMAGE_COUNT { return Err(format!("一次最多发送 {MAX_IMAGE_COUNT} 张图片")); }
    let dir = PathService::require_data_dir()?.join("ClientData").join("ai-images");
    fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败：{e}"))?;
    let engine = base64::engine::general_purpose::STANDARD;
    let mut saved = Vec::with_capacity(images.len());
    let mut total = 0usize;
    for (index, image) in images.iter().enumerate() {
        let (media_type, extension) = normalized_image_type(&image.media_type)
            .ok_or_else(|| format!("第 {} 张图片格式不支持（仅 PNG / JPEG / GIF / WebP）", index + 1))?;
        // 前端直接传 data URL 时也能工作，避免两端各自处理前缀。
        let payload = image.data.split_once(',')
            .filter(|(head, _)| head.starts_with("data:"))
            .map(|(_, body)| body)
            .unwrap_or(&image.data);
        let bytes = engine.decode(payload.trim()).map_err(|_| format!("第 {} 张图片数据无效", index + 1))?;
        if bytes.is_empty() { return Err(format!("第 {} 张图片为空", index + 1)); }
        if bytes.len() > MAX_IMAGE_BYTES { return Err(format!("第 {} 张图片超过 10MB", index + 1)); }
        if !looks_like_image(media_type, &bytes) {
            return Err(format!("第 {} 张图片数据与格式不匹配", index + 1));
        }
        total = total.saturating_add(bytes.len());
        if total > MAX_IMAGE_TOTAL_BYTES { return Err("图片总大小超过 24MB".into()); }
        let path = dir.join(format!("{}.{}", Uuid::new_v4(), extension));
        fs::write(&path, bytes).map_err(|e| format!("保存图片失败：{e}"))?;
        saved.push(AiImage {
            path: path.to_string_lossy().to_string(),
            media_type: media_type.to_string(),
            name: if image.name.trim().is_empty() { format!("图片{}", index + 1) }
                else { image.name.chars().take(120).collect() },
        });
    }
    Ok(saved)
}

fn normalized_image_type(input: &str) -> Option<(&'static str, &'static str)> {
    match input.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some(("image/png", "png")),
        "image/jpeg" | "image/jpg" => Some(("image/jpeg", "jpg")),
        "image/gif" => Some(("image/gif", "gif")),
        "image/webp" => Some(("image/webp", "webp")),
        _ => None,
    }
}

/// 轻量魔数校验：拒绝把任意文件伪装成图片送进多模态内容块。
fn looks_like_image(media_type: &str, bytes: &[u8]) -> bool {
    match media_type {
        "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G']),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF8"),
        "image/webp" => bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

/// Claude stream-json 的图片内容块：从落盘文件重新编码为 base64。
fn claude_image_blocks(images: &[AiImage]) -> Result<Vec<Value>> {
    let engine = base64::engine::general_purpose::STANDARD;
    images.iter().map(|image| {
        let bytes = fs::read(&image.path).map_err(|e| format!("无法读取图片附件：{e}"))?;
        Ok(json!({"type":"image","source":{"type":"base64","media_type":image.media_type,"data":engine.encode(bytes)}}))
    }).collect()
}

/// Codex app-server `turn/start` 的 input：文本 + `localImage` 绝对路径，由 CLI 自己读文件。
fn codex_user_input(text: &str, images: &[AiImage]) -> Value {
    let mut input = Vec::with_capacity(images.len() + 1);
    if !text.is_empty() { input.push(json!({"type":"text","text":text})); }
    for image in images { input.push(json!({"type":"localImage","path":image.path})); }
    Value::Array(input)
}

/// 安卓显式请求精简确认；旧客户端继续接收完整会话。
pub fn send_result(id: &str, owner: &str, input: SendAiMessage, compact: bool) -> Result<SendAiMessageResult> {
    if input.target_handoff.is_some() && !input.agent_selections.is_empty() { return Err("同一条消息不能同时交接和配置派发目标".into()); }
    let cell = load(id, owner)?;
    let request_id = input.request_id.clone();
    let outcome = send_locked(id, owner, &cell, input, compact, None);
    emit_update(&cell);
    outcome.map(|session| SendAiMessageResult { session, request_id })
}

/// 预热原生会话 CLI 进程与握手（不阻塞 UI 渲染，让用户在输入首条消息的同时后台完成启动）。
pub fn warmup(id: &str, owner: &str) -> Result<()> {
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    if control.is_some() {
        return Ok(());
    }
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !matches!(data.provider.as_str(), "claude" | "codex" | "antigravity")
        || data.status != "idle"
        || !data.pending_inputs.is_empty()
        || data.pending_handoff_context.is_some()
    {
        return Ok(());
    }
    start_prewarm(&cell, &mut control)
}

/// 兼容桌面 Tauri 命令与旧调用方：返回完整快照的既有语义不变。
fn apply_turn_handoff(id: &str, owner: &str, target: &TurnHandoffTarget) -> Result<()> {
    let cell = load(id, owner)?;
    {
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if !matches!(data.status.as_str(), "idle" | "forceStopped" | "interrupted" | "error") {
            return Err("当前回合仍在运行，请等待结束或停止后再使用 @ 切换引擎".into());
        }
    }
    drop(cell);
    let provider_id = target.provider_id.as_deref().unwrap_or("");
    let model = target.model.as_deref().unwrap_or("");
    handoff_provider_configured(id, owner, &target.agent, provider_id, model, !target.use_default_selection)?;
    Ok(())
}

/// 兼容桌面 Tauri 命令与旧调用方：返回完整快照的既有语义不变。
pub fn send(id: &str, owner: &str, input: SendAiMessage) -> Result<AiSession> {
    if input.target_handoff.is_some() && !input.agent_selections.is_empty() { return Err("同一条消息不能同时交接和配置派发目标".into()); }
    let cell = load(id, owner)?;
    let outcome = send_locked(id, owner, &cell, input, false, None);
    emit_update(&cell);
    outcome
}
/// 只供服务端结果回流使用，客户端无法通过消息正文伪造固定配置或交接上下文。
fn send_delegation_result(id: &str, owner: &str, input: SendAiMessage, context: Option<AiDelegationContext>) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let outcome = send_locked(id, owner, &cell, input, false, context);
    emit_update(&cell);
    outcome
}

fn send_locked(id: &str, owner: &str, cell: &Arc<Cell>, input: SendAiMessage, compact: bool, context: Option<AiDelegationContext>) -> Result<AiSession> {
    let SendAiMessage { text, request_id, steer, agent_selections, images: draft_images, target_handoff } = input;
    if text.trim().is_empty() && draft_images.is_empty() { return Err("消息不能为空".into()); }
    Uuid::parse_str(&request_id).map_err(|_| "消息请求标识无效")?;
    // 幂等检查必须在 target_handoff 之前执行，避免网络重试二次交接或在运行态误报拒绝。
    {
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
        if data.request_ids.contains(&request_id) { return Ok(response_snapshot(&data, compact)); }
    }
    let agent_selections = normalize_agent_selections(agent_selections)?;
    // 先校验并落盘图片，避免无效输入已触发不可回滚交接。
    let images = save_send_images(&draft_images)?;
    if let Some(target) = target_handoff {
        apply_turn_handoff(id, owner, &target)?;
    }
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
    if data.request_ids.contains(&request_id) { return Ok(response_snapshot(&data, compact)); }
    // 原生插话，或会话空闲且没有排队消息时，直接把消息交给当前 CLI 进程。
    // 插话由 CLI 自己决定在合适节点消费；排队则等当前回合任务完全结束后再写入同一个进程。
    let idle_delivery = matches!(data.status.as_str(), "idle" | "forceStopped") && data.pending_inputs.is_empty();
    if let Some(worker) = control.as_ref().filter(|_| data.status != "stopping" && (steer || idle_delivery)) {
        // forceStopped 只是给客户端看的终止结果；旧 worker 已被摘除，这里不会命中。
        let has_context = context.is_some();
        let previous_context = context.and_then(|context| data.delegation_contexts.insert(request_id.clone(), context));
        let outcome = deliver_now(&cell, &mut data, &worker.tx, request_id.clone(), text, images, agent_selections, compact);
        if outcome.is_err() && has_context {
            match previous_context {
                Some(context) => { data.delegation_contexts.insert(request_id, context); }
                None => { data.delegation_contexts.remove(&request_id); }
            }
            let _ = persist_data(&cell, &data);
        }
        return outcome;
    }
    // 先报错后回流时，没有 worker 的父会话走下方新回合分支。回调不能替用户解除普通消息的暂停。
    let keep_paused = context.is_some() && data.queue_paused && !data.pending_inputs.is_empty()
        && !(data.status == "error" && data.error.as_deref().is_some_and(is_delegation_provider_outage)
            && only_pending_delegation_results(&data));
    if control.is_some() || keep_paused {
        // 执行期间或用户队列暂停期间只入队。
        let before = data.clone();
        if let Some(context) = context { data.delegation_contexts.insert(request_id.clone(), context); }
        bind_agent_selections(&mut data, &request_id, agent_selections);
        data.request_ids.push(request_id.clone());
        data.pending_inputs.push(PendingInput { text, request_id, images });
        touch(&mut data);
        let snapshot = response_snapshot(&data, compact);
        if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
        return Ok(snapshot);
    }
    let before = data.clone();
    if let Some(context) = context { data.delegation_contexts.insert(request_id.clone(), context); }
    bind_agent_selections(&mut data, &request_id, agent_selections);
    data.request_ids.push(request_id.clone());
    // 新消息进队尾，先启动队首：中断/出错后保留的排队消息仍按用户发送顺序执行。
    data.pending_inputs.push(PendingInput { text, request_id, images });
    let next = begin_pending_turn(&mut data).ok_or("没有排队中的消息")?;
    let snapshot = response_snapshot(&data, compact);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if let Err(error) = start_turn(cell, next, &mut control) {
        // 保持发送与 worker 安装串行，失败时还原本次发送。
        *data = before;
        persist_data(&cell, &data)?;
        return Err(error);
    }
    Ok(snapshot)
}

/// 把指定排队消息立即插话到当前回合：直接交给运行中的 CLI 进程，由它选择合适节点接收，
/// 不中断当前任务。worker 已退出（中断/出错后队列保留）时按选中消息启动新回合，其余随后自动续发。
pub fn flush(id: &str, owner: &str, request_id: Option<&str>) -> Result<()> {
    let cell = load(id, owner)?;
    let outcome = flush_locked(&cell, request_id);
    emit_update(&cell);
    outcome
}
fn flush_locked(cell: &Arc<Cell>, request_id: Option<&str>) -> Result<()> {
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
    if data.status == "stopping" || data.status == "forceStopped" { return Err("请发送新消息后再操作排队消息".into()); }
    if data.pending_inputs.is_empty() { return Err("没有排队中的消息".into()); }
    let index = match request_id {
        Some(request_id) => data.pending_inputs.iter().position(|item| item.request_id == request_id)
            .ok_or("该消息不在排队队列中")?,
        None => 0,
    };
    let before = data.clone();
    if let Some(worker) = control.as_ref() {
        // 运行中或空闲常驻：直接把选中的消息交给当前 CLI 进程，不重置队列顺序，也不打断当前任务。
        let item = data.pending_inputs.remove(index);
        data.queue_paused = false;
        accept_input(&mut data, &item.request_id, &item.text, &item.images);
        if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
        if worker.tx.send(Control::Message { text: item.text, request_id: item.request_id, images: item.images }).is_err() {
            *data = before;
            persist_data(&cell, &data)?;
            return Err("服务端进程已退出，请再次发送消息".into());
        }
        return Ok(());
    }
    // worker 已退出（中断/出错后队列保留）：把选中消息移到队首并启动新回合，其余随后自动续发。
    if index > 0 {
        let item = data.pending_inputs.remove(index);
        data.pending_inputs.insert(0, item);
    }
    let next = begin_pending_turn(&mut data).ok_or("没有排队中的消息")?;
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if let Err(error) = start_turn(cell, next, &mut control) {
        *data = before;
        data.status = "error".into(); data.error = Some(error.clone());
        if !data.pending_inputs.is_empty() { data.queue_paused = true; }
        touch(&mut data);
        data.result_revision = data.revision;
        persist_data(&cell, &data)?;
        return Err(error);
    }
    Ok(())
}

/// 将所有排队消息按序合并为一条立即发送（空行拼接文本、依次合并图片），并解除队列暂停。
pub fn flush_all(id: &str, owner: &str) -> Result<AiSession> {
    flush_all_response(id, owner, false)
}
pub fn flush_all_response(id: &str, owner: &str, compact: bool) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let outcome = flush_all_locked(&cell, compact);
    emit_update(&cell);
    outcome
}
fn flush_all_locked(cell: &Arc<Cell>, compact: bool) -> Result<AiSession> {
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
    if data.status == "stopping" || data.status == "forceStopped" { return Err("请发送新消息后再操作排队消息".into()); }
    if data.pending_inputs.is_empty() { return Err("没有排队中的消息".into()); }
    let selections = merged_agent_selections(&data);
    let context = merged_delegation_context(&data)?;
    let before = data.clone();
    let drained: Vec<PendingInput> = data.pending_inputs.drain(..).collect();
    let request_id = if drained.len() == 1 { drained[0].request_id.clone() } else { Uuid::new_v4().to_string() };
    if let Some(context) = context { data.delegation_contexts.insert(request_id.clone(), context); }
    bind_agent_selections(&mut data, &request_id, selections);
    let text = drained.iter()
        .map(|item| item.text.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let images: Vec<AiImage> = drained.into_iter().flat_map(|item| item.images).collect();
    data.queue_paused = false;
    if let Some(worker) = control.as_ref() {
        accept_input(&mut data, &request_id, &text, &images);
        let snapshot = response_snapshot(&data, compact);
        if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
        if worker.tx.send(Control::Message { text, request_id, images }).is_err() {
            *data = before;
            persist_data(&cell, &data)?;
            return Err("服务端进程已退出，请再次发送消息".into());
        }
        return Ok(snapshot);
    }
    data.pending_inputs.push(PendingInput { text, request_id, images });
    let next = begin_pending_turn(&mut data).ok_or("没有排队中的消息")?;
    let snapshot = response_snapshot(&data, compact);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if let Err(error) = start_turn(cell, next, &mut control) {
        *data = before;
        data.status = "error".into(); data.error = Some(error.clone());
        if !data.pending_inputs.is_empty() { data.queue_paused = true; }
        touch(&mut data);
        data.result_revision = data.revision;
        persist_data(&cell, &data)?;
        return Err(error);
    }
    Ok(snapshot)
}

/// 直接交付给运行中的 CLI：消息立即进入聊天记录并置为执行中，
/// 由 worker 决定是插话到当前回合还是开始新回合。
fn deliver_now(cell: &Cell, data: &mut AiSession, control: &mpsc::Sender<Control>,
    request_id: String, text: String, images: Vec<AiImage>, agent_selections: Vec<AgentSelection>, compact: bool) -> Result<AiSession> {
    let before = data.clone();
    let new_turn = matches!(data.status.as_str(), "idle" | "forceStopped");
    bind_agent_selections(data, &request_id, agent_selections);
    let wire_text = if new_turn {
        match data.pending_handoff_context.take() {
            Some(ctx) => format!("{ctx}\n\n---\n\n{text}"),
            None => text.clone(),
        }
    } else {
        text.clone()
    };
    accept_input(data, &request_id, &text, &images);
    let snapshot = response_snapshot(data, compact);
    if let Err(error) = persist_data(cell, data) { *data = before; return Err(error); }
    if control.send(Control::Message { text: wire_text, request_id, images }).is_err() {
        *data = before;
        persist_data(cell, data)?;
        return Err("服务端进程已退出，请再次发送消息".into());
    }
    Ok(snapshot)
}

/// 会话首条消息的标题：纯图片消息没有正文，用图片数量兜底。
fn input_title(text: &str, images: &[AiImage]) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() { format!("{} 张图片", images.len()) } else { trimmed.chars().take(36).collect() }
}

/// 立即写入聊天记录；排队消息出队时由 begin_pending_turn 完成同样的登记。
fn accept_input(data: &mut AiSession, request_id: &str, text: &str, images: &[AiImage]) {
    // 空闲态直达的消息开启新回合：上一轮的任务清单与子代理不再适用，清空以免残留。
    // forceStopped 只是给客户端看的终止结果，下一条消息仍开启新的续接回合。
    let new_turn = matches!(data.status.as_str(), "idle" | "forceStopped" | "interrupted" | "error");
    if !data.request_ids.iter().any(|id| id == request_id) { data.request_ids.push(request_id.to_string()); }
    if new_turn {
        if let Some(tree_hash) = capture_git_tree_checkpoint(&data.project_path) {
            evict_oldest_checkpoint(data);
            data.turn_checkpoints.insert(request_id.to_string(), tree_hash);
        }
    }
    data.messages.push(AiMessage { tool_running: false, id: request_id.to_string(), role: "user".into(), text: text.into(),
        created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, model_switch: None, subagent_key: None, subagent: None,
        images: images.to_vec(), todo: false, system_notice: None, agent_provider: None, });
    if new_turn {
        reset_todos_for_new_turn(&mut data.todos);
        data.agents.retain(|a| a.origin.as_deref() == Some("delegated"));
        data.thinking = None;
        data.prompt_suggestion = None;
        data.result_revision = 0;
        data.queue_paused = false;
    } else {
        data.prompt_suggestion = None;
    }
    if data.title == "新对话" { data.title = input_title(text, images); }
    // 等待确认时保留 approval 状态，让决策卡片继续显示；其余情况视为执行中。
    if data.approvals.is_empty() { data.status = "running".into(); }
    data.error = None;
    touch(data);
}

/// 原地编辑队列，不改变消息的请求标识与排队顺序。
pub fn update_pending_input(id: &str, owner: &str, request_id: &str, text: String) -> Result<AiSession> {
    if text.trim().is_empty() { return Err("消息不能为空".into()); }
    change_pending_input(id, owner, request_id, Some(text), false)
}

pub fn delete_pending_input(id: &str, owner: &str, request_id: &str) -> Result<AiSession> {
    delete_pending_input_response(id, owner, request_id, false)
}

pub fn delete_pending_input_response(id: &str, owner: &str, request_id: &str, compact: bool) -> Result<AiSession> {
    change_pending_input(id, owner, request_id, None, compact)
}
fn change_pending_input(id: &str, owner: &str, request_id: &str, text: Option<String>, compact: bool) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let outcome = change_pending_input_with_response(&cell, request_id, text, compact);
    emit_update(&cell);
    outcome
}
#[cfg(test)]
fn change_pending_input_locked(cell: &Cell, request_id: &str, text: Option<String>) -> Result<AiSession> {
    change_pending_input_with_response(cell, request_id, text, false)
}
fn change_pending_input_with_response(cell: &Cell, request_id: &str, text: Option<String>, compact: bool) -> Result<AiSession> {
    // 与发送、删除会话、回合交接串行；已被 worker 取走的消息不能再编辑或删除。
    let _control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !cell.path.is_file() { return Err("AI 会话不存在".into()); }
    let index = data.pending_inputs.iter().position(|item| item.request_id == request_id)
        .ok_or("该消息已发送或已移出队列，请刷新会话")?;
    let prev_revision = data.revision;
    let prev_updated_at = data.updated_at;
    let prev_queue_paused = data.queue_paused;
    let mut prev_text: Option<String> = None;
    let mut removed_item: Option<PendingInput> = None;
    let mut removed_selection = None;
    let mut removed_delegation = None;
    match text {
        Some(text) => {
            prev_text = Some(std::mem::replace(&mut data.pending_inputs[index].text, text));
        }
        None => {
            removed_item = Some(data.pending_inputs.remove(index));
            removed_selection = data.agent_selection_requests.remove(request_id);
            removed_delegation = data.delegation_contexts.remove(request_id);
            if data.pending_inputs.is_empty() {
                data.queue_paused = false;
            }
        }
    }
    // 删除后仍保留 request_ids 去重记录，避免旧的发送重试令消息重新入队。
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) {
        if let Some(old_text) = prev_text {
            data.pending_inputs[index].text = old_text;
        } else if let Some(item) = removed_item {
            data.pending_inputs.insert(index, item);
            if let Some(sel) = removed_selection {
                data.agent_selection_requests.insert(request_id.to_string(), sel);
            }
            if let Some(del) = removed_delegation {
                data.delegation_contexts.insert(request_id.to_string(), del);
            }
        }
        data.queue_paused = prev_queue_paused;
        data.revision = prev_revision;
        data.updated_at = prev_updated_at;
        return Err(error);
    }
    Ok(response_snapshot(&data, compact))
}


/// 构造后台静默执行的 git 命令：Windows 下附加 CREATE_NO_WINDOW，防止 GUI 进程弹出控制台导致整窗闪烁。
pub(crate) fn git_command() -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 捕获当前项目目录的轻量 Git tree 哈希（非 Git 仓库或失败时静默返回 None）。
fn capture_git_tree_checkpoint(project_path: &str) -> Option<String> {
    if project_path.trim().is_empty() { return None; }
    let output = git_command()
        .args(["-C", project_path, "write-tree"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() { return None; }
    let hash = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if hash.len() >= 7 { Some(hash) } else { None }
}

/// 记录 Worktree 保护边界（只读）：是否存在、活跃、脏工作区与未合并提交。
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeGuardReport {
    pub exists: bool,
    pub active: bool,
    pub dirty: bool,
    pub dirty_count: usize,
    pub dirty_sample: Vec<String>,
    pub unmerged: bool,
    pub unmerged_detail: Option<String>,
}

/// 解析 Worktree 分支相对目标分支是否存在未合并提交。
/// 目标分支缺省时优先使用记录里的 `base_branch`，否则读取主仓库当前分支；
/// 目标不存在或非祖先关系都按未合并处理（宁可不清理，绝不 `--force`）。
fn worktree_unmerged_state(wt: &AiWorktreeInfo, target_ref: Option<&str>) -> (bool, Option<String>) {
    let branch = wt.branch.trim();
    if branch.is_empty() {
        return (true, Some("Worktree 分支记录为空，无法确认已合并".into()));
    }
    let exists = git_command().args(["-C", &wt.origin_repo, "rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")])
        .output().map(|o| o.status.success()).unwrap_or(false);
    if !exists {
        // 本地分支已不存在：没有可残留的未合并提交。
        return (false, None);
    }
    let target = target_ref.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).or_else(|| {
        wt.base_branch.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    }).or_else(|| {
        git_command().args(["-C", &wt.origin_repo, "rev-parse", "--abbrev-ref", "HEAD"])
            .output().ok().filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty() && s != "HEAD")
    });
    let Some(target) = target else {
        return (true, Some("无法解析主仓库基线分支，无法确认 Worktree 分支已合并".into()));
    };
    let target_exists = git_command().args(["-C", &wt.origin_repo, "rev-parse", "-q", "--verify", &format!("refs/heads/{target}")])
        .output().map(|o| o.status.success()).unwrap_or(false);
    if !target_exists {
        return (true, Some(format!("目标分支 {target} 不存在，无法确认 Worktree 分支已合并")));
    }
    match git_command().args(["-C", &wt.origin_repo, "merge-base", "--is-ancestor", branch, &target]).output() {
        Ok(out) if out.status.success() => (false, None),
        Ok(out) if out.status.code() == Some(1) => (true, Some(format!("Worktree 分支 {branch} 存在尚未合并到 {target} 的提交"))),
        Ok(out) => (true, Some(format!("检查 Worktree 合并状态失败：{}", String::from_utf8_lossy(&out.stderr).trim()))),
        Err(e) => (true, Some(format!("执行 git 失败：{e}"))),
    }
}

/// 只读采集 Worktree 保护状态，不修改工作区、不 `stash`、不 `--force`。
pub fn worktree_guard_report(wt: &AiWorktreeInfo, active: bool, target_ref: Option<&str>) -> WorktreeGuardReport {
    let wt_path = PathService::normalize_child_process_path_str(&wt.path);
    let exists = Path::new(&wt_path).exists();
    if !exists {
        return WorktreeGuardReport { exists: false, active, ..Default::default() };
    }
    let (dirty, dirty_lines) = match git_command().args(["-C", &wt_path, "status", "--porcelain"]).output() {
        Ok(out) if out.status.success() => {
            let lines: Vec<String> = String::from_utf8_lossy(&out.stdout)
                .lines().filter(|l| !l.trim().is_empty()).map(str::to_string).collect();
            (!lines.is_empty(), lines)
        }
        // 读不到状态时保守视为脏，避免误清理。
        _ => (true, vec!["无法读取 Worktree status".to_string()]),
    };
    let (unmerged, unmerged_detail) = worktree_unmerged_state(wt, target_ref);
    WorktreeGuardReport {
        exists: true,
        active,
        dirty,
        dirty_count: dirty_lines.len(),
        dirty_sample: dirty_lines.into_iter().take(5).collect(),
        unmerged,
        unmerged_detail,
    }
}

/// 受保护清理：活跃会话、脏工作区、未合并分支一律拒绝，绝不执行 `--force`。
/// 返回结构化错误 `(code, message)`：worktree_active / worktree_dirty / worktree_unmerged /
/// worktree_remove_failed。
pub fn worktree_cleanup_remove(wt: &AiWorktreeInfo, target_ref: Option<&str>, active: bool) -> std::result::Result<(), (String, String)> {
    if active {
        return Err(("worktree_active".into(), "子会话仍在执行中，请等待完成或停止后再清理 Worktree".into()));
    }
    let report = worktree_guard_report(wt, false, target_ref);
    if !report.exists {
        // 工作副本已不存在：执行 prune 仅清理登记元数据，不影响任何目录内容。
        let _ = git_command().args(["-C", &wt.origin_repo, "worktree", "prune"]).output();
        return Ok(());
    }
    if report.dirty {
        return Err(("worktree_dirty".into(), format!(
            "Worktree 仍有 {} 项未提交修改，已保留工作副本：{}",
            report.dirty_count,
            report.dirty_sample.join(" | "),
        )));
    }
    if report.unmerged {
        return Err(("worktree_unmerged".into(), report.unmerged_detail
            .unwrap_or_else(|| "Worktree 分支存在尚未合并的提交，已保留工作副本与分支".into())));
    }
    let remove = git_command()
        .args(["-C", &wt.origin_repo, "worktree", "remove", &wt.path])
        .output()
        .map_err(|e| ("worktree_remove_failed".to_string(), format!("移除 Git Worktree 失败：{e}")))?;
    if !remove.status.success() {
        let stderr = String::from_utf8_lossy(&remove.stderr).trim().to_string();
        return Err(("worktree_remove_failed".into(), format!("移除 Git Worktree 失败：{stderr}")));
    }
    Ok(())
}

/// 为单会话创建独立 Git Worktree（隔离在 `<repo>/.terminal-buddy/worktrees/<short-id>`）。
/// 显式记录创建前解析的 `base_commit` 与主工作区脏改动边界（只读，不 stash/不搬运）。
fn create_session_worktree(project_path: &str, session_id: &str, requested_branch: Option<&str>) -> Result<AiWorktreeInfo> {
    let top = git_command()
        .args(["-C", project_path, "rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("无法执行 git：{e}"))?;
    if !top.status.success() {
        return Err("当前目录不是 Git 仓库，无法启用独立 Worktree".into());
    }
    let origin_repo = String::from_utf8_lossy(&top.stdout).trim().to_string();
    let base_branch = git_command()
        .args(["-C", project_path, "rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty() && s != "HEAD");
    let base_commit = git_command()
        .args(["-C", project_path, "rev-parse", "--verify", "HEAD^{commit}"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "无法解析当前起始提交（HEAD），不能创建 Worktree".to_string())?;
    // 主工作区未提交改动边界只作记录：git worktree add 基于显式起始提交，不携带这些改动。
    let _source_status = git_command().args(["-C", project_path, "status", "--porcelain"]).output().ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default();
    let short_id: String = session_id.chars().take(8).collect();
    let branch = requested_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let clean: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || "-_./".contains(c) { c } else { '-' }).collect();
            clean.trim_matches('/').to_string()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("tb/{short_id}"));
    let wt_root = PathBuf::from(project_path).join(".terminal-buddy").join("worktrees");
    fs::create_dir_all(&wt_root).map_err(|e| format!("创建 worktree 目录失败：{e}"))?;
    let wt_path = wt_root.join(&short_id);
    let wt_path_str = PathService::normalize_child_process_path_str(&wt_path.to_string_lossy());
    let output = git_command()
        .args(["-C", &origin_repo, "worktree", "add", "-b", &branch, &wt_path_str, &base_commit])
        .output()
        .map_err(|e| format!("创建 Git Worktree 失败：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!("创建 Git Worktree 失败：{stderr}"));
    }
    Ok(AiWorktreeInfo {
        branch,
        path: wt_path_str,
        origin_repo: PathService::normalize_child_process_path_str(&origin_repo),
        base_branch,
        base_commit: Some(base_commit),
        status: Some("initialized".into()),
        dirty: Some(false),
        unmerged: Some(false),
    })
}

/// 删除带 Worktree 的会话前检查：活跃、未提交修改、未合并提交一律拒绝（不执行 `--force`），
/// 干净且已合并才移除工作副本并保留本地分支。
fn ensure_worktree_clean_and_remove(wt: &AiWorktreeInfo) -> Result<()> {
    worktree_cleanup_remove(wt, None, false).map_err(|(code, message)| match code.as_str() {
        "worktree_dirty" => "该会话的 Git Worktree 仍有未提交修改，请先提交或清理后再删除会话".to_string(),
        other => format!("{message}（{other}）"),
    })
}

/// 推导 Claude 热切有效权限模式：沿用全局默认（None）时解析全局基础命令，若无法无损热切则返回 None 走退休重建。
fn claude_effective_hot_permission_mode(permission_mode: Option<&str>) -> Option<String> {
    if let Some(mode) = permission_mode {
        return Some(mode.to_string());
    }
    let perms = super::ai_permission_service::for_agent("claude").ok()?;
    let has_tool_filter = perms.claude_args.iter().any(|arg| {
        matches!(arg.as_str(), "--allowedTools" | "--allowed-tools" | "--disallowedTools" | "--disallowed-tools" | "--tools")
    });
    if has_tool_filter {
        return None;
    }
    if let Some(mode) = perms.claude_args.windows(2).rfind(|pair| pair[0] == "--permission-mode").map(|pair| pair[1].as_str()) {
        return Some(mode.to_string());
    }
    if perms.claude_bypasses_permissions() {
        return Some("bypassPermissions".into());
    }
    Some("default".into())
}

/// 切换会话 Plan 只读规划模式：ACP 会话尝试热切 mode 配置项；Claude/Codex 空闲时退休常驻进程并在下轮生效。
pub fn set_plan_mode(id: &str, owner: &str, enabled: bool) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if data.plan_mode == enabled {
        return Ok(data.clone());
    }
    let before = data.clone();
    data.plan_mode = enabled;
    let mut agy_hot_config: Option<(String, String)> = None;
    if data.provider == "antigravity" {
        if let Some(opt) = data.config_options.iter_mut().find(|item| item.category.as_deref() == Some("mode") || item.id == "mode") {
            let target = opt.options.iter().find(|c| {
                let lower = format!("{} {}", c.value, c.name).to_ascii_lowercase();
                if enabled { lower.contains("plan") } else { !lower.contains("plan") }
            }).map(|c| c.value.clone());
            if let Some(val) = target {
                opt.current_value = val.clone();
                agy_hot_config = Some((opt.id.clone(), val));
            }
        }
    }
    data.messages.push(AiMessage { tool_running: false,
        id: format!("sys-plan-{}", Uuid::new_v4()),
        role: "system".into(),
        text: if enabled { "已开启 Plan 规划模式（只读分析，不直接改文件）".into() } else { "已关闭 Plan 规划模式（恢复常规执行）".into() },
        created_at: chrono::Utc::now().timestamp_millis(),
        skill_name: None, subagent: None, subagent_key: None, model_switch: None,
        images: Vec::new(), todo: false,
        system_notice: Some(AiSystemNotice {
            kind: "planMode".into(),
            title: if enabled { "已开启 Plan 模式".into() } else { "已退出 Plan 模式".into() },
            detail: None,
            decision: None, child_session_id: None,
        }), agent_provider: None,
    });
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if data.provider == "antigravity" {
        if let Some((cfg_id, val)) = agy_hot_config {
            if let Some(worker) = control.as_ref() {
                let _ = worker.tx.send(Control::SetConfigOption { config_id: cfg_id, value: val });
            }
        }
    } else if data.provider == "claude" {
        let hot_target = if enabled { Some("plan".to_string()) } else { claude_effective_hot_permission_mode(data.permission_mode.as_deref()) };
        let hot_sent = hot_target.is_some_and(|target_mode| {
            control.as_ref().is_some_and(|worker| worker.tx.send(Control::SetConfigOption {
                config_id: "permission_mode".into(), value: target_mode,
            }).is_ok())
        });
        if !hot_sent {
            if matches!(data.status.as_str(), "idle" | "forceStopped") {
                cell.retire_after_turn.store(false, Ordering::Release);
                if let Some(worker) = control.take() { let _ = worker.tx.send(Control::Retire); }
            } else {
                cell.retire_after_turn.store(true, Ordering::Release);
            }
        }
    } else if matches!(data.status.as_str(), "idle" | "forceStopped") {
        cell.retire_after_turn.store(false, Ordering::Release);
        if let Some(worker) = control.take() {
            let _ = worker.tx.send(Control::Retire);
        }
    } else {
        cell.retire_after_turn.store(true, Ordering::Release);
    }
    let snapshot = data.clone();
    drop(data);
    drop(control);
    emit_update(&cell);
    Ok(snapshot)
}

/// 会话级快捷指令：`"compact"` 触发上下文压缩，`"clear"` 清空上下文并重置底层 CLI 线程。
pub fn run_command(id: &str, owner: &str, command: &str) -> Result<AiSession> {
    match command.trim().to_ascii_lowercase().as_str() {
        "compact" => {
            // Codex 不把 "/compact" 当文本 prompt 解析：在持锁下判断当前引擎避免并发交接 TOCTOU。
            let cell = load(id, owner)?;
            let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
            let is_codex = {
                let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
                if data.provider != "codex" {
                    false
                } else {
                    if matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping") || !data.pending_inputs.is_empty() {
                        return Err("会话正在执行或仍有排队消息，请等待空闲后再压缩上下文".into());
                    }
                    if data.thread_id.is_none() {
                        return Err("会话尚未开始对话，暂无上下文可压缩".into());
                    }
                    true
                }
            };
            if !is_codex {
                drop(control);
                return send(id, owner, SendAiMessage {
                    text: "/compact".into(),
                    request_id: Uuid::new_v4().to_string(),
                    steer: false,
                    images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
                });
            }
            let mut sent = control.as_ref().is_some_and(|worker| worker.tx.send(Control::Compact).is_ok());
            if !sent {
                *control = None;
                start_prewarm(&cell, &mut control)?;
                sent = control.as_ref().is_some_and(|worker| worker.tx.send(Control::Compact).is_ok());
            }
            if !sent { return Err("Codex 压缩通道不可用，请重试".into()); }
            let snapshot = {
                let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
                data.status = "running".into();
                touch(&mut data);
                data.clone()
            };
            drop(control);
            emit_update_immediate(&cell);
            Ok(snapshot)
        }
        "clear" => {
            let cell = load(id, owner)?;
            let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
            let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
            if matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping") {
                return Err("会话正在执行，请先停止后再清空上下文".into());
            }
            let before = data.clone();
            data.thread_id = None;
            data.fork_from_thread_id = None;
            data.pending_handoff_context = None;
            data.prompt_suggestion = None;
            data.provider_threads.clear();
            data.todos.clear();
            data.agents.clear();
            data.delegation_contexts.clear();
            data.thinking = None;
            data.approvals.clear();
            data.pending_inputs.clear();
            data.queue_paused = false;
            data.status = "idle".into();
            data.error = None;
            if let Some(usage) = data.usage.as_mut() {
                usage.context = AiContextUsage::default();
            }
            seed_context_window(&mut data);
            data.messages.push(AiMessage { tool_running: false,
                id: format!("sys-clear-{}", Uuid::new_v4()),
                role: "system".into(),
                text: "已清空上下文（下一条消息将开启全新的模型上下文）".into(),
                created_at: chrono::Utc::now().timestamp_millis(),
                skill_name: None, subagent: None, subagent_key: None, model_switch: None,
                images: Vec::new(), todo: false,
                system_notice: Some(AiSystemNotice {
                    kind: "clear".into(),
                    title: "已清空上下文".into(),
                    detail: Some("历史记录仍保留在屏幕，底层模型上下文已重置".into()),
                    decision: None, child_session_id: None,
                }), agent_provider: None,
            });
            touch(&mut data);
            if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
            if let Some(worker) = control.take() {
                let _ = worker.tx.send(Control::Retire);
            }
            let snapshot = data.clone();
            drop(data);
            drop(control);
            emit_update(&cell);
            Ok(snapshot)
        }
        other => Err(format!("不支持的会话指令：{other}")),
    }
}

/// 会话回溯（Rewind）：裁剪指定消息及其之后的全部回合，退休常驻进程；可选恢复该轮发送前的 Git 文件快照。
pub fn rewind(id: &str, owner: &str, message_id: &str, revert_files: bool) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping") {
        return Err("会话正在执行，请先停止后再回溯".into());
    }
    let idx = data.messages.iter().position(|m| m.id == message_id)
        .ok_or("未找到目标消息，无法回溯")?;
    let before = data.clone();
    let mut files_reverted = false;
    if revert_files {
        if let Some(tree_hash) = data.turn_checkpoints.get(message_id).cloned() {
            let temp_index = std::env::temp_dir().join(format!("tb-rewind-index-{}", Uuid::new_v4()));
            let read_out = git_command()
                .env("GIT_INDEX_FILE", &temp_index)
                .args(["-C", &data.project_path, "read-tree", &tree_hash])
                .output()
                .map_err(|e| format!("恢复文件快照失败：{e}"))?;
            if !read_out.status.success() {
                let _ = fs::remove_file(&temp_index);
                let stderr = String::from_utf8_lossy(&read_out.stderr).trim().to_string();
                return Err(format!("恢复文件快照失败：{stderr}"));
            }
            let checkout_out = git_command()
                .env("GIT_INDEX_FILE", &temp_index)
                .args(["-C", &data.project_path, "checkout-index", "-a", "-f"])
                .output()
                .map_err(|e| { let _ = fs::remove_file(&temp_index); format!("恢复文件快照失败：{e}") })?;
            let _ = fs::remove_file(&temp_index);
            if !checkout_out.status.success() {
                let stderr = String::from_utf8_lossy(&checkout_out.stderr).trim().to_string();
                return Err(format!("恢复文件快照失败：{stderr}"));
            }
            files_reverted = true;
        }
    }
    data.messages.truncate(idx);
    let kept_ids: HashSet<String> = data.messages.iter().map(|m| m.id.clone()).collect();
    data.turn_checkpoints.retain(|k, _| kept_ids.contains(k));
    data.todos = todos_from_messages(&data.messages);
    data.agents.clear();
    data.delegation_contexts.clear();
    data.thinking = None;
    data.prompt_suggestion = None;
    data.pending_handoff_context = None;
    data.approvals.clear();
    data.pending_inputs.clear();
    data.queue_paused = false;
    data.status = "idle".into();
    data.error = None;
    if let Some(usage) = data.usage.as_mut() {
        usage.context = AiContextUsage::default();
    }
    seed_context_window(&mut data);
    // 回溯后 CLI 底层会话已落后于裁剪点，清空 thread_id 以防继续携带被裁剪的上下文。
    data.thread_id = None;
    data.fork_from_thread_id = None;
    data.provider_threads.clear();
    data.messages.push(AiMessage { tool_running: false,
        id: format!("sys-rewind-{}", Uuid::new_v4()),
        role: "system".into(),
        text: if files_reverted { "已回溯会话并恢复该轮前的文件快照".into() } else { "已回溯到此轮之前，原提示词已回填输入框".into() },
        created_at: chrono::Utc::now().timestamp_millis(),
        skill_name: None, subagent: None, subagent_key: None, model_switch: None,
        images: Vec::new(), todo: false,
        system_notice: Some(AiSystemNotice {
            kind: "rewind".into(),
            title: if files_reverted { "已回溯并恢复文件".into() } else { "已回溯会话".into() },
            detail: None,
            decision: None, child_session_id: None,
        }), agent_provider: None,
    });
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    if let Some(worker) = control.take() {
        let _ = worker.tx.send(Control::Retire);
    }
    let snapshot = data.clone();
    drop(data);
    drop(control);
    emit_update(&cell);
    Ok(snapshot)
}

/// 从指定消息处分叉出一条全新的独立会话，原会话保持不变。
pub fn fork(id: &str, owner: &str, up_to_message_id: &str) -> Result<AiSession> {
    let parent_cell = load(id, owner)?;
    let parent = parent_cell.data.lock().map_err(|_| "AI 会话状态不可用")?.clone();
    let idx = parent.messages.iter().position(|m| m.id == up_to_message_id)
        .ok_or("未找到目标消息，无法分叉")?;
    let cloned_messages: Vec<AiMessage> = parent.messages[..=idx].to_vec();
    let todos = todos_from_messages(&cloned_messages);
    let now = chrono::Utc::now().timestamp_millis();
    let new_id = Uuid::new_v4().to_string();
    let fork_title = if parent.title.ends_with(" (分叉)") {
        parent.title.clone()
    } else {
        format!("{} (分叉)", parent.title)
    };
    let is_tail_fork = idx + 1 == parent.messages.len();
    let fork_from_thread_id = if parent.provider == "claude" && is_tail_fork { parent.thread_id.clone() } else { None };
    let pending_handoff_context = if fork_from_thread_id.is_none() && !cloned_messages.is_empty() {
        let scope: Vec<&AiMessage> = cloned_messages.iter().collect();
        build_handoff_slice(&parent, &parent.provider, &scope, true)
    } else {
        None
    };
    let forked = AiSession {
        id: new_id,
        title: fork_title,
        provider: parent.provider.clone(),
        provider_id: parent.provider_id.clone(),
        provider_name: parent.provider_name.clone(),
        project_path: parent.project_path.clone(),
        model: parent.model.clone(),
        reasoning_effort: parent.reasoning_effort.clone(),
        status: "idle".into(),
        messages: cloned_messages,
        approvals: Vec::new(),
        error: None,
        created_at: now,
        updated_at: now,
        revision: 1,
        result_revision: 0,
        usage: Some(usage::initial()),
        usage_checkpoint: None,
        owner: owner.into(),
        thread_id: None,
        request_ids: Vec::new(), agent_selection_requests: Default::default(), delegation_contexts: Default::default(),
        pending_inputs: Vec::new(),
        queue_paused: false,
        slash_catalog: parent.slash_catalog.clone(),
        todos,
        agents: Vec::new(),
        thinking: None,
        prompt_suggestion: None,
        compactions: 0,
        desktop_open: false,
        config_options: parent.config_options.clone(),
        plan_mode: parent.plan_mode,
        permission_mode: parent.permission_mode.clone(),
        pending_handoff_context,
        forked_from: Some(AiForkOrigin {
            session_id: parent.id.clone(),
            session_title: Some(parent.title.clone()),
            message_id: up_to_message_id.to_string(),
        }),
        worktree: None,
        fork_from_thread_id,
        turn_checkpoints: HashMap::new(), provider_threads: std::collections::HashMap::new(), delegated_from: None, hidden_in_list: false, orchestration: None,
    };
    save_new_session(forked)
}

/// 归一化会话执行权限：None / auto / 空串表示沿用全局默认。
pub fn normalize_permission_mode(mode: Option<&str>) -> Result<Option<String>> {
    match mode.map(str::trim).filter(|v| !v.is_empty()) {
        None | Some("auto") => Ok(None),
        Some("default") => Ok(Some("default".to_string())),
        Some("acceptEdits") => Ok(Some("acceptEdits".to_string())),
        Some("bypassPermissions") => Ok(Some("bypassPermissions".to_string())),
        Some(other) => Err(format!("不支持的权限模式：{other}")),
    }
}

/// 设置会话级执行权限模式（与 Plan 交互模式解耦）：None 表示沿用全局默认；
/// 可选值：`default`（每次询问）、`acceptEdits`（自动编辑）、`bypassPermissions`（完全放行）。
pub fn set_permission_mode(id: &str, owner: &str, mode: Option<String>) -> Result<AiSession> {
    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    // Claude 原生支持 auto（智能审批）与 dontAsk；其中 auto 在会话内显式选择时不能再被归一成「沿用全局」。
    let normalized = if data.provider == "claude" && mode.as_deref().map(str::trim).is_some_and(|m| matches!(m, "auto" | "dontAsk")) {
        mode.as_deref().map(str::trim).map(str::to_string)
    } else {
        normalize_permission_mode(mode.as_deref())?
    };
    if data.permission_mode == normalized {
        return Ok(data.clone());
    }
    let before = data.clone();
    data.permission_mode = normalized.clone();
    let label = match normalized.as_deref() {
        None => "沿用全局默认权限",
        Some("default") => "每次询问确认",
        Some("acceptEdits") => "自动允许编辑文件",
        Some("bypassPermissions") => "完全放行（跳过确认）",
        Some("auto") => "智能审批（Claude auto）",
        Some("dontAsk") => "不询问自动拒绝（dontAsk）",
        Some(other) => other,
    };
    data.messages.push(AiMessage { tool_running: false,
        id: format!("sys-perm-{}", Uuid::new_v4()),
        role: "system".into(),
        text: format!("执行权限已切换为：{label}"),
        created_at: chrono::Utc::now().timestamp_millis(),
        skill_name: None, subagent: None, subagent_key: None, model_switch: None,
        images: Vec::new(), todo: false,
        system_notice: Some(AiSystemNotice {
            kind: "permissionMode".into(),
            title: format!("执行权限：{label}"),
            detail: None,
            decision: None, child_session_id: None,
        }), agent_provider: None,
    });
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    // Plan 只读模式下修改常规执行权限仅落盘，不热发权限切换击穿只读态；退出 Plan 后自动生效。
    if !data.plan_mode {
        if data.provider == "claude" {
            let hot_target = claude_effective_hot_permission_mode(normalized.as_deref());
            let hot_sent = hot_target.is_some_and(|hot_value| {
                control.as_ref().is_some_and(|worker| worker.tx.send(Control::SetConfigOption {
                    config_id: "permission_mode".into(), value: hot_value,
                }).is_ok())
            });
            if !hot_sent {
                if matches!(data.status.as_str(), "idle" | "forceStopped") {
                    cell.retire_after_turn.store(false, Ordering::Release);
                    if let Some(worker) = control.take() { let _ = worker.tx.send(Control::Retire); }
                } else {
                    cell.retire_after_turn.store(true, Ordering::Release);
                }
            }
        } else if matches!(data.status.as_str(), "idle" | "forceStopped") {
            cell.retire_after_turn.store(false, Ordering::Release);
            if let Some(worker) = control.take() {
                let _ = worker.tx.send(Control::Retire);
            }
        } else {
            cell.retire_after_turn.store(true, Ordering::Release);
        }
    }
    let snapshot = data.clone();
    drop(data);
    drop(control);
    emit_update(&cell);
    Ok(snapshot)
}

fn agent_display_name(agent: &str) -> &'static str {
    match agent {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        _ => "AI Agent",
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let cut: String = text.chars().take(max_chars).collect();
    format!("{cut}…(已截断)")
}

/// 提取一段消息里的去重工具动作摘要（如 `Edit path/to/file.rs`、`Bash cargo test`），最多 12 条。
fn collect_tool_action_lines(messages: &[&AiMessage]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for msg in messages {
        if msg.role != "tool" || msg.todo || result.len() >= 12 { continue; }
        let mut lines = msg.text.lines().map(str::trim).filter(|l| !l.is_empty());
        let Some(first) = lines.next() else { continue; };
        let action = match lines.next() {
            Some(second) if first.chars().count() <= 40 => format!("{first} {second}"),
            _ => first.to_string(),
        };
        let action = truncate_chars(&action, 160);
        if seen.insert(action.clone()) { result.push(action); }
    }
    result
}

/// Antigravity 斜杠命令消毒：行首或空白后的 `/<token>` 插入零宽连字（`/a/b` 路径不受影响），
/// 防止 `agy acp` 把历史交接里的 `/compact`、`/plan` 当成当前指令执行。
fn sanitize_slash_commands_for_acp(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '/' && (i == 0 || chars[i - 1].is_whitespace()) {
            let mut j = i + 1;
            while j < chars.len() && (chars[j].is_ascii_alphanumeric() || matches!(chars[j], '_' | '-')) {
                j += 1;
            }
            if j > i + 1 && (j == chars.len() || chars[j] != '/') {
                out.push('/');
                out.push('\u{2060}');
                for ch in &chars[i + 1..j] { out.push(*ch); }
                i = j;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn finish_handoff_text(lines: Vec<String>, target_agent: &str) -> Option<String> {
    if lines.len() <= 1 { return None; }
    let body = lines.join("\n\n");
    Some(if target_agent == "antigravity" { sanitize_slash_commands_for_acp(&body) } else { body })
}

/// 打包全量跨引擎交接上下文：原始需求 + 近期工具操作摘要 + 最近对话。
fn build_handoff_context(data: &AiSession, target_agent: &str) -> Option<String> {
    let all: Vec<&AiMessage> = data.messages.iter().collect();
    build_handoff_slice(data, target_agent, &all, true)
}

/// 切回某引擎时仅打包自其上次所见游标之后的增量上下文。
fn build_delta_handoff_context(data: &AiSession, target_agent: &str, since: usize) -> Option<String> {
    let slice: Vec<&AiMessage> = data.messages.get(since..).unwrap_or(&[]).iter().collect();
    build_handoff_slice(data, target_agent, &slice, false)
}

fn build_handoff_slice(data: &AiSession, target_agent: &str, scope: &[&AiMessage], is_full: bool) -> Option<String> {
    const MAX_TOTAL_CHARS: usize = 14_000;
    let dialogue: Vec<&AiMessage> = scope.iter().copied()
        .filter(|m| matches!(m.role.as_str(), "user" | "assistant") && m.subagent.is_none() && !m.text.trim().is_empty())
        .collect();
    let tool_lines = collect_tool_action_lines(scope);
    if dialogue.is_empty() && tool_lines.is_empty() {
        return None;
    }
    let mut lines = Vec::new();
    if is_full {
        lines.push(format!(
            "[跨引擎会话交接上下文] 本会话此前由 {} 进行，现已交接给 {} 继续处理。请基于以下历史上下文直接衔接用户的下一条指令，无需重复自我介绍。",
            agent_display_name(&data.provider), agent_display_name(target_agent),
        ));
        if let Some(first_user) = dialogue.iter().find(|m| m.role == "user") {
            lines.push(format!("### 原始需求\n{}", truncate_chars(first_user.text.trim(), 1000)));
        }
    } else {
        lines.push(format!(
            "[跨引擎增量交接上下文] 本会话在你上次回复后曾交接给其他引擎推进，现在交回给 {}。以下是自你上次看到之后的增量进展，请直接衔接处理用户的下一条指令。",
            agent_display_name(target_agent),
        ));
    }
    let recent_start = if is_full { dialogue.len().saturating_sub(10) } else { 0 };
    lines.push(if is_full { "### 最近对话记录".into() } else { "### 增量对话记录".into() });
    let mut total_chars = 0usize;
    for msg in &dialogue[recent_start..] {
        let role = if msg.role == "user" { "用户" } else { "助手" };
        let snippet = truncate_chars(msg.text.trim(), 1200);
        let snippet_chars = snippet.chars().count();
        if total_chars + snippet_chars > MAX_TOTAL_CHARS { break; }
        total_chars += snippet_chars;
        lines.push(format!("- **{role}**：{snippet}"));
    }
    if !tool_lines.is_empty() {
        let mut section = String::from("### 近期工具操作摘要");
        for action in &tool_lines {
            let action_chars = action.chars().count();
            if total_chars + action_chars > MAX_TOTAL_CHARS { break; }
            total_chars += action_chars;
            section.push_str(&format!("\n- {action}"));
        }
        lines.push(section);
    }
    finish_handoff_text(lines, target_agent)
}

/// 未显式指定供应商/模型时解析默认目标（优先恢复该引擎上次使用的供应商与模型）。
pub fn resolve_handoff_selection(
    target: &str,
    provider_id: &str,
    model: &str,
    saved: Option<&ProviderThreadState>,
) -> Result<(String, Option<String>, String)> {
    let mut pid = provider_id.trim().to_string();
    if pid.is_empty() {
        if let Some(saved_pid) = saved.and_then(|s| s.provider_id.as_deref()).map(str::trim).filter(|s| !s.is_empty()) {
            pid = saved_pid.to_string();
        }
    }
    if pid.is_empty() {
        if let Ok(cat) = super::ai_catalog_service::catalog() {
            if let Some(p) = cat.providers.iter().find(|p| p.agent == target && p.is_default).or_else(|| cat.providers.iter().find(|p| p.agent == target)) {
                pid = p.id.clone();
            }
        }
        if pid.is_empty() { pid = format!("default:{target}"); }
    }
    let mut model_str = model.trim().to_string();
    if model_str.is_empty() {
        if let Some(saved_m) = saved.filter(|s| s.provider_id.as_deref() == Some(pid.as_str())).and_then(|s| s.model.as_deref()).map(str::trim).filter(|s| !s.is_empty()) {
            model_str = saved_m.to_string();
        }
    }
    if model_str.is_empty() && target != "antigravity" {
        if let Ok(cat) = super::ai_catalog_service::catalog() {
            let canonical = super::ai_catalog_service::selection(target, Some(&pid), None)
                .ok()
                .flatten()
                .map(|(id, _)| id);
            let lookup_id = canonical.as_deref().unwrap_or(pid.as_str());
            if let Some(p) = cat.providers.iter().find(|p| p.id == lookup_id) {
                if let Some(m) = p.models.first() { model_str = m.id.clone(); }
            }
        }
    }
    let model_opt = if model_str.is_empty() { None } else { Some(model_str.clone()) };
    Ok((pid, model_opt, model_str))
}

/// 会话中途跨引擎交接（Mid-thread Handoff）：支持 Claude / Codex / Antigravity 之间无损切换。
/// 切离时存档当前引擎的原生 `thread_id` 与消息游标；切回已有线程时恢复并只注入增量上下文。
pub fn handoff_provider(
    id: &str,
    owner: &str,
    target_agent: &str,
    provider_id: &str,
    model: &str,
) -> Result<AiSession> {
    handoff_provider_configured(id, owner, target_agent, provider_id, model, true)
}

fn handoff_provider_configured(id: &str, owner: &str, target_agent: &str, provider_id: &str, model: &str, restore_saved_selection: bool) -> Result<AiSession> {
    let target = target_agent.trim().to_ascii_lowercase();
    if !matches!(target.as_str(), "claude" | "codex" | "antigravity") {
        return Err(format!("不支持的目标引擎：{target_agent}"));
    }
    let saved_target;
    {
        let cell = load(id, owner)?;
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if !matches!(data.status.as_str(), "idle" | "forceStopped" | "interrupted" | "error") {
            return Err("请等待当前回合结束或停止任务后再进行跨引擎交接".into());
        }
        if data.provider == target {
            if restore_saved_selection && provider_id.trim().is_empty() && model.trim().is_empty() {
                return Ok(data.clone());
            }
            let current = ProviderThreadState { thread_id: data.thread_id.clone(), provider_id: data.provider_id.clone(), model: data.model.clone(), last_seen_msg_count: data.messages.len() };
            drop(data);
            let (pid, _, selected_model) = resolve_handoff_selection(&target, provider_id, model, if restore_saved_selection { Some(&current) } else { None })?;
            return switch_model(id, owner, &pid, &selected_model);
        }
        saved_target = data.provider_threads.get(&target).cloned();
    }
    let (effective_provider_id, model_opt, normalized_model) =
        resolve_handoff_selection(&target, provider_id, model, if restore_saved_selection { saved_target.as_ref() } else { None })?;
    let selection = super::ai_catalog_service::selection(&target, Some(effective_provider_id.as_str()), Some(normalized_model.as_str()))?;
    let (to_provider, to_name) = selection.ok_or("所选目标引擎供应商无效，请刷新后重试")?;

    let cell = load(id, owner)?;
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if !matches!(data.status.as_str(), "idle" | "forceStopped" | "interrupted" | "error") {
        return Err("请等待当前回合结束或停止任务后再进行跨引擎交接".into());
    }
    if data.provider == target {
        if restore_saved_selection && provider_id.trim().is_empty() && model.trim().is_empty() {
            return Ok(data.clone());
        }
        drop(data);
        drop(control);
        return switch_model(id, owner, &to_provider, &normalized_model);
    }
    let fresh_saved_target = data.provider_threads.get(&target).cloned();
    let before = data.clone();

    // 1) 切离旧引擎前存档原生线程与游标。
    if !before.provider.is_empty() {
        data.provider_threads.insert(
            before.provider.clone(),
            ProviderThreadState {
                thread_id: before.thread_id.clone(),
                provider_id: before.provider_id.clone(),
                model: before.model.clone(),
                last_seen_msg_count: before.messages.len(),
            },
        );
    }

    // 2) 若目标引擎已有可复用原生线程，恢复 thread_id 并仅打包增量上下文。
    let restored_thread_id = fresh_saved_target.as_ref()
        .and_then(|s| s.thread_id.as_ref())
        .filter(|tid| !tid.trim().is_empty())
        .filter(|_| fresh_saved_target.as_ref().is_some_and(|s| s.last_seen_msg_count <= data.messages.len()))
        .cloned();
    if let Some(tid) = restored_thread_id {
        data.thread_id = Some(tid);
        data.fork_from_thread_id = None;
        data.pending_handoff_context = build_delta_handoff_context(&data, &target, fresh_saved_target.as_ref().map(|s| s.last_seen_msg_count).unwrap_or(0));
    } else {
        data.thread_id = None;
        data.fork_from_thread_id = None;
        data.pending_handoff_context = build_handoff_context(&data, &target);
    }

    let from_label = format!(
        "{}{}",
        agent_display_name(&before.provider),
        before.provider_name.as_deref().map(|n| format!(" · {n}")).unwrap_or_default()
    );
    let to_label = format!("{} · {}", agent_display_name(&target), to_name);
    data.messages.push(AiMessage { tool_running: false,
        id: format!("sys-handoff-{}", Uuid::new_v4()),
        role: "system".into(),
        text: format!("跨引擎交接：{from_label} → {to_label}"),
        created_at: chrono::Utc::now().timestamp_millis(),
        skill_name: None, subagent: None, subagent_key: None,
        model_switch: Some(ModelSwitch {
            from_provider: Some(from_label),
            from_model: before.model.clone(),
            to_provider: Some(to_label),
            to_model: model_opt.clone(),
        }),
        images: Vec::new(), todo: false,
        system_notice: None,
        agent_provider: None,
    });

    data.provider = target.clone();
    data.provider_id = Some(to_provider.clone());
    data.provider_name = Some(to_name);
    data.model = model_opt.clone();
    data.reasoning_effort = None;
    let default_effort = super::ai_catalog_service::configured_default_effort(
        &target, Some(to_provider.as_str()), model_opt.as_deref());
    if target == "codex" {
        data.config_options = vec![codex_reasoning_config_option(None, default_effort.as_deref())];
    } else if target == "antigravity" {
        let mut cached = cached_acp_config_options(Some(&to_provider));
        align_model_config_options(&mut cached, model_opt.as_deref());
        data.config_options = cached;
    } else {
        data.config_options = vec![claude_reasoning_config_option(None, default_effort.as_deref())];
    }
    clear_configured_window(&mut data);
    seed_context_window(&mut data);
    touch(&mut data);
    if let Err(error) = persist_data(&cell, &data) { *data = before; return Err(error); }
    cell.retire_after_turn.store(false, Ordering::Release);
    if let Some(worker) = control.take() {
        let _ = worker.tx.send(Control::Retire);
    }
    let snapshot = data.clone();
    drop(data);
    drop(control);
    emit_update(&cell);
    Ok(snapshot)
}
