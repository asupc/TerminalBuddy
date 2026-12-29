/// 目录解析和用户选择校验在接纳消息前完成，失败不写队列/图片/配置。
fn normalize_agent_selections(items: Vec<AgentSelection>) -> Result<Vec<AgentSelection>> {
    if items.len() > 12 { return Err("每条消息最多配置 12 个派发目标".into()); }
    let mut agents = HashSet::new();
    let mut result: Vec<AgentSelection> = Vec::new();
    for mut item in items {
        if !matches!(item.agent.as_str(), "claude" | "codex" | "antigravity") {
            return Err("派发引擎无效".into());
        }
        agents.insert(item.agent.clone());
        if agents.len() > 3 { return Err("每条消息最多配置三个不同引擎".into()); }
        let (pid, model, _) = resolve_handoff_selection(&item.agent, item.provider_id.as_deref().unwrap_or(""), item.model.as_deref().unwrap_or(""), None)?;
        let canonical_pid = super::ai_catalog_service::selection(&item.agent, Some(&pid), model.as_deref())?
            .map(|(id, _)| id)
            .unwrap_or(pid);
        let validation: CreateAiSession = serde_json::from_value(json!({
            "provider": item.agent, "providerId": canonical_pid, "projectPath": "", "model": model,
            "reasoningEffort": item.reasoning_effort,
        })).map_err(|e| e.to_string())?;
        super::ai_catalog_service::session_selection(&validation)?;
        item.reasoning_effort = item.reasoning_effort.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        item.provider_id = Some(canonical_pid); item.model = model;
        if !result.iter().any(|existing| existing == &item) { result.push(item); }
    }
    Ok(result)
}

fn bind_agent_selections(data: &mut AiSession, request_id: &str, selections: Vec<AgentSelection>) {
    let active = active_request_id(data).map(str::to_string);
    let pending: HashSet<_> = data.pending_inputs.iter().map(|p| p.request_id.clone()).collect();
    data.agent_selection_requests.retain(|id, _| Some(id) == active.as_ref() || pending.contains(id));
    let own_task = data.delegated_from.as_ref().map(|o| o.task_id.as_str());
    data.delegation_contexts.retain(|id, _| id == request_id || Some(id) == active.as_ref() || pending.contains(id) || Some(id.as_str()) == own_task);
    if !selections.is_empty() { data.agent_selection_requests.insert(request_id.to_owned(), selections); }
}

pub fn requested_agent_selections(id: &str, owner: &str) -> Result<Vec<AgentSelection>> {
    let cell = load(id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if let Some(context) = active_request_id(&data).and_then(|id| data.delegation_contexts.get(id)) {
        if !context.predecessor_session_ids.is_empty() {
            return Ok(delegation_targets(context));
        }
    }
    Ok(active_request_id(&data).and_then(|id| data.agent_selection_requests.get(id)).cloned().unwrap_or_default())
}

/// 固定用户指定的供应商/模型；同一引擎有多项配置时按模型等参数唯一匹配，禁止静默替换或猜测。
pub fn enforce_agent_selection(selections: &[AgentSelection], agent: &str, provider_id: &str, model: &str, effort: Option<&str>) -> Result<(String, String, Option<String>)> {
    let provider_id = provider_id.trim();
    let model = model.trim();
    let effort = effort.map(str::trim).filter(|s| !s.is_empty());
    let candidates: Vec<&AgentSelection> = selections.iter().filter(|s| s.agent == agent).collect();
    if candidates.is_empty() {
        if !selections.is_empty() { return Err("本条消息已指定派发引擎，不得替换成未选择的引擎".into()); }
        return Ok((provider_id.to_owned(), model.to_owned(), effort.map(str::to_owned)));
    }
    let mut models: Vec<&str> = candidates.iter().map(|c| c.model.as_deref().filter(|m| !m.is_empty()).unwrap_or("默认模型")).collect();
    models.sort_unstable();
    models.dedup();
    let options_label = models.join(" / ");
    let mut matched: Vec<&AgentSelection> = candidates.iter().copied()
        .filter(|s| model.is_empty() || s.model.as_deref().unwrap_or("") == model)
        .collect();
    if matched.is_empty() {
        return Err(format!("用户已固定 {agent} 的派发模型（可选：{options_label}），不包含模型 {model}，请按 requestedTargets 重新选择，不得替换"));
    }
    if !provider_id.is_empty() { matched.retain(|s| s.provider_id.as_deref().unwrap_or("") == provider_id); }
    if let Some(e) = effort { matched.retain(|s| s.reasoning_effort.as_deref() == Some(e)); }
    let mut tuples: Vec<(String, String, Option<String>)> = Vec::new();
    for item in &matched {
        let tuple = (item.provider_id.as_deref().unwrap_or("").to_owned(), item.model.as_deref().unwrap_or("").to_owned(), item.reasoning_effort.clone());
        if !tuples.contains(&tuple) { tuples.push(tuple); }
    }
    if tuples.len() == 1 { return Ok(tuples.remove(0)); }
    if tuples.is_empty() {
        return Err(format!("用户已固定 {agent} 的派发配置（可选模型：{options_label}），指定供应商或思考强度与固定配置不符，请重新调用 tb_capabilities 按 requestedTargets 派发，不得替换"));
    }
    Err(format!("{agent} 在本条消息中有多项派发配置（可选模型：{options_label}），请在 target.model 中指定要使用的模型，以及对应的 target.providerId / target.reasoningEffort"))
}

fn merged_agent_selections(data: &AiSession) -> Vec<AgentSelection> {
    let mut result: Vec<AgentSelection> = Vec::new();
    for pending in &data.pending_inputs {
        for selection in data.agent_selection_requests.get(&pending.request_id).into_iter().flatten() {
            if !result.contains(selection) { result.push(selection.clone()); }
        }
    }
    result
}

/// 合并排队通知时也要保留原主控快照和所有前置报告，禁止把不同原始需求串到一起。
fn merged_delegation_context(data: &AiSession) -> Result<Option<AiDelegationContext>> {
    let mut result: Option<AiDelegationContext> = None;
    for pending in &data.pending_inputs {
        let Some(context) = data.delegation_contexts.get(&pending.request_id) else { continue };
        if let Some(merged) = result.as_mut() {
            let original_id = |c: &AiDelegationContext| c.original_request.as_ref().map(|r| r.request_id.clone());
            if merged.main_target != context.main_target || merged.requested_targets != context.requested_targets || original_id(merged) != original_id(context) {
                return Err("排队消息属于不同编排任务或主控配置不同，不能合并发送；请分别发送".into());
            }
            for id in &context.predecessor_session_ids {
                if !merged.predecessor_session_ids.contains(id) { merged.predecessor_session_ids.push(id.clone()); }
            }
            merged.predecessor_worktrees.extend(context.predecessor_worktrees.clone());
        } else { result = Some(context.clone()); }
    }
    if let Some(context) = result.as_ref().filter(|c| !c.predecessor_session_ids.is_empty()) {
        for pending in &data.pending_inputs {
            let is_result = data.delegation_contexts.get(&pending.request_id).is_some_and(|c| !c.predecessor_session_ids.is_empty());
            if is_result { continue; }
            for selection in data.agent_selection_requests.get(&pending.request_id).into_iter().flatten() {
                if !delegation_targets(context).contains(selection) {
                    return Err("用户排队消息的显式代理配置与编排后续配置不同，不能合并发送；请分别发送".into());
                }
            }
        }
    }
    Ok(result)
}
