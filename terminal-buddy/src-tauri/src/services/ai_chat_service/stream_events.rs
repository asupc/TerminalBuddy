impl ClaudeOutputState {
    /// 子代理显示名：优先 Task tool_use 登记的 subagent_type，兜底事件自带的 agent 字段。
    fn subagent_name(&self, parent: &str, value: &Value) -> String {
        self.subagents.get(parent).cloned()
            .or_else(|| value["agent"].as_str().map(str::to_string))
            .unwrap_or_else(|| "subagent".into())
    }
    fn stream(&mut self, cell: &Cell, turn: &str, value: &Value) {
        let event = &value["event"];
        let parent = subagent_parent(value);
        match event["type"].as_str().unwrap_or("") {
            "message_start" => {
                // 子代理与主线程的消息交错到达：只在主线程上推进 current_message，
                // 子代理的消息块用 parent 前缀单独跟踪，避免串扰。
                self.message_number += 1;
                let id = event["message"]["id"].as_str().map(str::to_string)
                    .unwrap_or_else(|| format!("message-{}", self.message_number));
                match parent {
                    Some(parent) => { self.current_sub_messages.insert(parent.to_string(), id.clone()); }
                    None => { self.current_message = id.clone(); }
                }
                self.messages.entry(match parent {
                    Some(parent) => format!("sub:{parent}:{id}"),
                    None => id,
                }).or_default();
            }
            "content_block_start" | "content_block_delta" => {
                let Some(index) = event["index"].as_u64() else { return; };
                let (tracking, key, agent, group) = match parent {
                    Some(parent) => {
                        // content_block 事件没有 message id：取 message_start 记下的当前子代理消息。
                        let id = self.current_sub_messages.get(parent).cloned()
                            .unwrap_or_else(|| self.current_message.clone());
                        let name = self.subagent_name(parent, value);
                        let group = format!("{turn}:{parent}");
                        (format!("sub:{parent}:{id}"), format!("{turn}-sub-text-{parent}-{id}-{index}"), Some(name), group)
                    }
                    None => (self.current_message.clone(), format!("{turn}-text-{}-{index}", self.current_message), None, String::new()),
                };
                let blocks = self.messages.entry(tracking).or_default();
                blocks.next_index = blocks.next_index.max(index.saturating_add(1));
                let block = blocks.blocks.entry(index).or_default();
                if block.completed { return; }
                if event["type"] == "content_block_start" {
                    if block.started { return; }
                    block.started = true;
                    block.kind = event["content_block"]["type"].as_str().unwrap_or("").into();
                    if block.kind == "text" {
                        match &agent {
                            Some(name) => {
                                message_sub_quiet(cell, &key, &group, event["content_block"]["text"].as_str().unwrap_or(""), name);
                                if let Some(parent_id) = parent { touch_subagent_activity(cell, parent_id, None); }
                            }
                            None => message_append_quiet(cell, &key, event["content_block"]["text"].as_str().unwrap_or("")),
                        }
                    } else if let Some(parent_id) = parent {
                        let action = (block.kind == "tool_use")
                            .then(|| event["content_block"]["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                            .flatten();
                        touch_subagent_activity(cell, parent_id, action);
                    }
                    // 新块（正文/工具）开始：仅主线程结束上一段思考，避免子代理块截断主线程思考。
                    if block.kind != "thinking" && parent.is_none() { thinking_finish(cell); }
                } else if event["delta"]["type"] == "text_delta" {
                    block.kind = "text".into();
                    match &agent {
                        Some(name) => message_sub_quiet(cell, &key, &group, event["delta"]["text"].as_str().unwrap_or(""), name),
                        None => message_append_quiet(cell, &key, event["delta"]["text"].as_str().unwrap_or("")),
                    }
                } else if event["delta"]["type"] == "thinking_delta" {
                    // 思考内容只做主线程的实时状态，不进 messages（见 AiThinking）：
                    // 它不是聊天记录，历史回放与安卓端都不该按消息渲染它。
                    block.kind = "thinking".into();
                    if agent.is_none() {
                        thinking_append_quiet(cell, event["delta"]["thinking"].as_str().unwrap_or(""));
                    } else if let Some(parent_id) = parent {
                        touch_subagent_activity(cell, parent_id, None);
                    }
                } else if event["delta"]["type"] == "input_json_delta" {
                    if let Some(parent_id) = parent {
                        touch_subagent_activity(cell, parent_id, None);
                    }
                }
            }
            "content_block_stop" => {
                // 思考块结束：标记为非活动，前端折叠态停止滚动，等待正文或下一次思考。
                let Some(index) = event["index"].as_u64() else { return; };
                let tracking = match parent {
                    Some(parent) => self.current_sub_messages.get(parent)
                        .map(|id| format!("sub:{parent}:{id}")),
                    None => Some(self.current_message.clone()),
                };
                let was_thinking = tracking.and_then(|tracking| self.messages.get(&tracking))
                    .and_then(|blocks| blocks.blocks.get(&index))
                    .is_some_and(|block| block.kind == "thinking");
                if was_thinking && parent.is_none() { thinking_finish(cell); }
            }
            _ => {}
        }
    }
    /// 任务类工具的统一入口（TodoWrite 全量快照 / TaskCreate 追加 / TaskUpdate 改状态）。
    /// TaskCreate 的真实任务号只在结果里出现，因此这里先把调用记进 `pending_tasks`，
    /// 由 `apply_task_result` 在结果到达时落位。
    fn apply_task_tool(&mut self, cell: &Cell, name: &str, tool_id: &str, input: &Value) {
        match name {
            "TodoWrite" => {
                let todos = parse_todos(&input["todos"]);
                update(cell, |data| data.todos = todos);
            }
            "TaskCreate" => {
                let subject = text_field(input, "subject").or_else(|| text_field(input, "content"))
                    .unwrap_or_else(|| "新任务".into());
                let active_form = text_field(input, "activeForm");
                self.pending_tasks.insert(tool_id.to_string(),
                    PendingTaskCall::Create { content: subject, active_form });
            }
            "TaskUpdate" => {
                let task_id = text_field(input, "taskId").or_else(|| input["taskId"].as_i64().map(|id| id.to_string()));
                let raw_status = input["status"].as_str();
                let subject = text_field(input, "subject");
                let active_form = text_field(input, "activeForm");
                if let Some(task_id) = task_id {
                    update(cell, |data| {
                        apply_task_update(&mut data.todos, &task_id, raw_status, subject, active_form);
                    });
                }
            }
            // TaskList 是只读工具：结果到达时用 `#1 [completed] 标题` 校准整张清单。
            _ => {}
        }
    }
    /// 任务类工具的结果：TaskCreate 把新任务插进清单，TaskList 用结果重排清单。
    fn apply_task_result(&mut self, cell: &Cell, tool_id: &str, text: &str) {
        if let Some(PendingTaskCall::Create { content, active_form }) = self.pending_tasks.remove(tool_id) {
            // 结果形如 `Task #1 created successfully: 读取 AGENTS.md`，编号即后续 TaskUpdate 的 taskId。
            let task_id = text.split('#').nth(1)
                .and_then(|rest| rest.split(|c: char| !c.is_ascii_digit()).next())
                .filter(|id| !id.is_empty()).map(str::to_string);
            update(cell, |data| {
                upsert_task_todo(&mut data.todos, task_id, content, active_form);
            });
            return;
        }
        if let Some(list) = parse_task_list(text) {
            update(cell, |data| {
                // 结果只带编号、状态与标题：保留服务端已知的 activeForm，未知条目整条替换。
                let mut merged: Vec<AiTodo> = list.into_iter().map(|(id, status, content)| {
                    let active_form = task_position(&data.todos, &id)
                        .and_then(|index| data.todos.get(index)).and_then(|todo| todo.active_form.clone());
                    AiTodo { id: Some(id), content, status, active_form, owner_agent: None, }
                }).collect();
                // 结果里没有的条目（并发创建尚未返回）保留在末尾，避免短暂丢行。
                for todo in &data.todos {
                    let exists = todo.id.as_deref()
                        .map(|id| merged.iter().any(|item| item.id.as_deref() == Some(id)))
                        .unwrap_or_else(|| merged.iter().any(|item| item.content == todo.content));
                    if !exists { merged.push(todo.clone()); }
                }
                data.todos = merged;
            });
        }
    }
    fn assistant(&mut self, cell: &Cell, turn: &str, value: &Value) {        let assistant = &value["message"];
        let Some(content) = assistant["content"].as_array() else { return; };
        let parent = subagent_parent(value);
        let subagent = parent.map(|parent| self.subagent_name(parent, value));
        // 克隆一份：循环里会以可变借用调用 self 上的任务工具解析。
        let id = assistant["id"].as_str().unwrap_or(&self.current_message).to_string();
        let tracking = match parent {
            Some(parent) => format!("sub:{parent}:{id}"),
            None => id.clone(),
        };
        // 先确保块表存在；循环内按索引重新借用，避免持有 self.messages 的借用时
        // 又去调用会写 self 的任务工具解析（借用冲突）。
        self.messages.entry(tracking.clone()).or_default();
        for (offset, item) in content.iter().enumerate() {
            let kind = item["type"].as_str().unwrap_or("");
            let index = {
                let Some(blocks) = self.messages.get_mut(&tracking) else { return; };
                // 单块完成消息的数组下标会重置，按原始块顺序和类型领取尚未完成的块。
                // 保留每个块的状态，避免依赖最近事件的位置，兼容停止事件及后续块先到达。
                let index = if content.len() == 1 {
                    blocks.blocks.iter().find(|(_, block)| !block.completed && block.kind == kind)
                        .map(|(&index, _)| index).unwrap_or(blocks.next_index)
                } else { offset as u64 };
                blocks.next_index = blocks.next_index.max(index.saturating_add(1));
                let block = blocks.blocks.entry(index).or_default();
                block.kind = kind.into(); block.completed = true;
                index
            };
            if kind == "text" {
                let text = item["text"].as_str().unwrap_or("");
                match &subagent {
                    // subagent 为 Some 时 parent 必为 Some，unwrap_or("") 仅满足类型。
                    Some(name) => {
                        message_with_subagent(cell, &format!("{turn}-sub-text-{}-{id}-{index}", parent.unwrap_or("")), &format!("{turn}:{}", parent.unwrap_or("")), "assistant", text, name);
                        if let Some(parent_id) = parent { touch_subagent_activity(cell, parent_id, None); }
                    }
                    None => message(cell, &format!("{turn}-text-{id}-{index}"), "assistant", text, false),
                }
                // 正文已经落地：这段思考结束，实时状态不再展示。
                if subagent.is_none() { thinking_finish(cell); }
            }
            // 完整快照里的思考块：部分模型/代理不发 thinking_delta，只在 assistant 事件里
            // 带完整思考。此时没有增量可追加，直接把这一段作为当前思考段呈现。
            if kind == "thinking" && subagent.is_none() {
                let text = item["thinking"].as_str().unwrap_or("");
                if !text.trim().is_empty() { thinking_replace_quiet(cell, text); }
            }
            if kind == "tool_use" {
                // 主线程发起子代理时登记 tool_use_id → 子代理名，供后续带 parent 的事件取用。
                // 新版 CLI 把该工具改名为 `Agent`，旧版叫 `Task`，两者都要认——
                // 漏认时子代理消息会全部回落成通用名 "subagent"。
                if subagent_tool_name(item["name"].as_str().unwrap_or("")) && parent.is_none() {
                    if let Some(tool_id) = item["id"].as_str() {
                        let display = item["input"]["subagent_type"].as_str()
                            .or(item["input"]["description"].as_str())
                            .filter(|name| !name.trim().is_empty())
                            .unwrap_or("subagent");
                        self.subagents.insert(tool_id.to_string(), display.to_string());
                        if let Some(prompt) = item["input"]["prompt"].as_str().map(str::trim).filter(|p| !p.is_empty()) {
                            self.subagent_prompts.insert(tool_id.to_string(), prompt.to_string());
                            backfill_subagent_prompt(cell, tool_id, prompt);
                        }
                    }
                }
                // 主线程 TodoWrite：全量快照直接投影到会话级 todos，消息本身打 `todo` 标记，
                // 前端不渲染，历史恢复时据此回填（正文保留完整 input JSON）。
                let name = item["name"].as_str().unwrap_or("");
                let is_todo = parent.is_none() && is_task_tool(name);
                let tool_id = item["id"].as_str().unwrap_or_default();
                if is_todo {
                    if let Some(id) = item["id"].as_str().filter(|id| !id.is_empty()) {
                        self.todo_tools.insert(id.to_string());
                    }
                    self.apply_task_tool(cell, name, tool_id, &item["input"]);
                }
                let body = format!("{}\n{}", item["name"].as_str().unwrap_or("工具调用"), item["input"]);
                let shell_tool = is_shell_command_tool(name) && !tool_id.is_empty();
                match &subagent {
                    Some(sub_name) => {
                        let key = format!("{turn}-sub-tool-{}-{tool_id}", parent.unwrap_or(""));
                        if shell_tool {
                            message_tool_subagent_running(cell, &key, &format!("{turn}:{}", parent.unwrap_or("")), &body, sub_name, true);
                            self.track_shell_tool(tool_id, parent);
                        } else {
                            message_with_subagent(cell, &key, &format!("{turn}:{}", parent.unwrap_or("")), "tool", &body, sub_name);
                        }
                        if let Some(parent_id) = parent {
                            let action = format_subagent_action(name, &item["input"]);
                            touch_subagent_activity(cell, parent_id, Some(action));
                        }
                    }
                    None if is_todo => message_todo(cell, &format!("{turn}-tool-{tool_id}"), "tool", &body),
                    None if shell_tool => {
                        message_tool_running(cell, &format!("{turn}-tool-{tool_id}"), &body, true);
                        self.track_shell_tool(tool_id, None);
                    }
                    None => message(cell, &format!("{turn}-tool-{tool_id}"), "tool", &body, false),
                }
            }
        }
    }
    fn track_shell_tool(&mut self, tool_id: &str, parent: Option<&str>) {
        if self.pending_shell_tools.iter().any(|(id, _)| id == tool_id) { return; }
        self.pending_shell_tools.push((tool_id.to_string(), parent.map(str::to_string)));
    }
    /// CLI 的 shell 执行进度（`progress` 的 `bash_progress` 增量/快照）：写入独立 progress 消息。
    /// SDK `tool_progress` 正式协议只携带耗时/心跳、不携带输出文本，不再挂到无关的 Bash 卡片上。
    fn tool_progress(&mut self, cell: &Cell, turn: &str, value: &Value) {
        if self.pending_shell_tools.is_empty() { return; }
        let data = &value["data"];
        let requested_id = value["tool_use_id"].as_str()
            .or_else(|| value["toolUseID"].as_str())
            .or_else(|| data["tool_use_id"].as_str())
            .or_else(|| data["toolUseID"].as_str());
        let matched = requested_id.and_then(|id| self.pending_shell_tools.iter().find(|(tid, _)| tid == id).cloned());
        let Some((tool_id, parent)) = matched.or_else(|| {
            // 仅在帧本身未指明 tool_use_id 时，才归入最近一条仍在运行的 Bash。
            if requested_id.is_some() { None } else { self.pending_shell_tools.last().cloned() }
        }) else { return; };

        let buf = self.progress_buffers.entry(tool_id.clone()).or_default();
        if let Some(text) = data["fullOutput"].as_str() {
            buf.clear();
            buf.push_str(text);
        } else if let Some(chunk) = data["output"].as_str() {
            buf.push_str(chunk);
        } else {
            return;
        }
        cap_command_output(buf);
        let text = buf.clone();
        if text.is_empty() { return; }
        match parent {
            Some(parent_id) => {
                let key = format!("{turn}-sub-progress-{parent_id}-{tool_id}");
                let group = format!("{turn}:{parent_id}");
                let agent = self.subagent_name(&parent_id, value);
                message_tool_subagent_running(cell, &key, &group, &text, &agent, true);
                touch_subagent_activity(cell, &parent_id, None);
            }
            None => {
                message_tool_running(cell, &format!("{turn}-progress-{tool_id}"), &text, true);
            }
        }
    }
}
fn push_system_notice(cell: &Cell, id: String, title: &str, detail: Option<String>, kind: &str) {
    update(cell, |data| {
        let msg = AiMessage {
            tool_running: false, id, role: "system".into(), text: title.to_string(),
            created_at: chrono::Utc::now().timestamp_millis(), skill_name: None, subagent: None, subagent_key: None,
            model_switch: None, images: Vec::new(), todo: false,
            system_notice: Some(AiSystemNotice {
                kind: kind.to_string(), title: title.to_string(), detail, decision: None, child_session_id: None,
            }), agent_provider: None,
        };
        if let Some(existing) = data.messages.iter_mut().find(|m| m.id == msg.id) { *existing = msg; }
        else { data.messages.push(msg); }
        touch(data);
    });
}

fn is_shell_command_tool(name: &str) -> bool {
    matches!(name, "Bash" | "Shell" | "PowerShell")
}
/// 消息内容里的第一段文本（`content` 可能是字符串或内容块数组）。
fn first_text_block(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return (!text.trim().is_empty()).then(|| text.to_string());
    }
    content.as_array()?.iter()
        .filter(|item| item["type"] == "text")
        .find_map(|item| item["text"].as_str().filter(|text| !text.trim().is_empty()).map(str::to_string))
}
/// 从用户原始输入推导 Skill 名称：`/code-review src-a` → `code-review`。
fn skill_name_from_input(input: &str) -> Option<String> {
    let token = input.split_whitespace().next()?;
    token.strip_prefix('/')
        .filter(|name| !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')))
        .map(str::to_string)
}
fn string_list(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}
/// Skill 展开判定：主判据是 `parent_tool_use_id` 的 `forked-command-` 前缀；
/// 字段缺失时用「文本显著长于本轮原始输入」兜底（短 Skill 前缀缺失时退化为普通气泡）。
/// 兜底只对主线程 user 消话生效：子代理回传的长文本不是 Skill 展开。
fn expanded_skill(value: &Value, original: &str) -> Option<(String, String)> {
    let text = first_text_block(&value["message"]["content"])?;
    if let Some(name) = value["parent_tool_use_id"].as_str().and_then(|parent| parent.strip_prefix("forked-command-")) {
        return Some((name.to_string(), text));
    }
    if subagent_parent(value).is_some() { return None; }
    let length = text.chars().count();
    if length > original.chars().count().saturating_mul(3) && length > 500 {
        return skill_name_from_input(original).map(|name| (name, text));
    }
    None
}
fn apply_claude_event(cell: &Cell, turn: &str, state: &mut ClaudeOutputState, value: &Value) -> Result<bool> {
    if let Some(uuid) = value["uuid"].as_str().filter(|id| !id.is_empty()) {
        let event_key = format!("{}:{uuid}", value["type"].as_str().unwrap_or(""));
        if !state.seen_uuids.insert(event_key) { return Ok(false); }
    }
    // 后台任务唤醒主会话后还会产生新的回复与 result，不能沿用上一段的已结算用量。
    if state.response_completed && (value["type"] == "assistant"
        || value["type"] == "stream_event" && value["event"]["type"] == "message_start") {
        state.usage = usage::ClaudeUsageTracker::default();
        state.response_completed = false;
    }
    let may_carry_usage = match value["type"].as_str().unwrap_or("") {
        "assistant" => true,
        "result" => subagent_parent(value).is_none(),
        "system" => value["parent_tool_use_id"].as_str().unwrap_or("").is_empty()
            && matches!(value["subtype"].as_str(), Some("compact_boundary" | "status")),
        "stream_event" => matches!(
            value["event"]["type"].as_str().unwrap_or(""),
            "message_start" | "message_delta"
        ),
        _ => false,
    };
    if may_carry_usage {
        update_usage(cell, |data| state.usage.observe(data, value));
    }
    if let Some(id) = value["session_id"].as_str() {
        let mut changed = false;
        if let Ok(mut data) = cell.data.lock() {
            if data.thread_id.as_deref() != Some(id) {
                data.thread_id = Some(id.into());
                touch(&mut data);
                changed = true;
            }
        }
        if changed {
            emit_update(cell);
        }
    }
    match value["type"].as_str().unwrap_or("") {
        "stream_event" => state.stream(cell, turn, value),
        "tool_progress" => state.tool_progress(cell, turn, value),
        "progress" if value["data"]["type"] == "bash_progress" || value["data"].get("fullOutput").is_some() => {
            state.tool_progress(cell, turn, value);
        }
        "system" if value["subtype"] == "tool_progress" => state.tool_progress(cell, turn, value),
        "assistant" => state.assistant(cell, turn, value),
        "prompt_suggestion" => {
            if let Some(suggestion) = value["suggestion"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                update(cell, |data| {
                    data.prompt_suggestion = Some(suggestion.to_string());
                    touch(data);
                });
            }
        }
        "conversation_reset" => {
            let new_id = value["new_conversation_id"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            update(cell, |data| {
                if let Some(ref new_id) = new_id { data.thread_id = Some(new_id.clone()); }
                data.todos.clear();
                data.agents.retain(|a| a.origin.as_deref() == Some("delegated"));
                data.thinking = None;
                data.prompt_suggestion = None;
                if let Some(usage) = data.usage.as_mut() { usage.context = AiContextUsage::default(); }
                seed_context_window(data);
                touch(data);
            });
            push_system_notice(cell, format!("{turn}-reset-{}", value["uuid"].as_str().unwrap_or("clear")),
                "已清空上下文", Some("底层模型上下文已重置，后续对话不再携带此前的内容".into()), "clear");
            return Ok(false);
        }
        "user" => {
            // 子代理的工具结果同样带 parent_tool_use_id：写入子代理分组而不是主线程。
            let subagent = subagent_parent(value).map(|parent| state.subagent_name(parent, value));
            if let Some(blocks) = value["message"]["content"].as_array() {
                for item in blocks { if item["type"] == "tool_result" {
                    let body = item["content"].as_str().map(str::to_string).unwrap_or_else(|| item["content"].to_string());
                    let tool_id = item["tool_use_id"].as_str().unwrap_or_default();
                    // 命令执行结束：关闭对应调用卡片与进度卡片的运行态并释放进度缓冲。
                    let finished_shell = state.pending_shell_tools.iter().position(|(id, _)| id == tool_id);
                    if let Some(pos) = finished_shell {
                        let (_, parent_id) = state.pending_shell_tools.remove(pos);
                        let (call_key, progress_key) = match parent_id {
                            Some(parent) => (
                                format!("{turn}-sub-tool-{parent}-{tool_id}"),
                                format!("{turn}-sub-progress-{parent}-{tool_id}"),
                            ),
                            None => (
                                format!("{turn}-tool-{tool_id}"),
                                format!("{turn}-progress-{tool_id}"),
                            ),
                        };
                        set_tool_message_running(cell, &call_key, false);
                        set_tool_message_running(cell, &progress_key, false);
                        state.progress_buffers.remove(tool_id);
                    }
                    // TodoWrite / Task* 的工具结果与调用成对跳过渲染；历史恢复时也不会误当正文。
                    let is_todo = state.todo_tools.contains(tool_id) && subagent.is_none();
                    if is_todo {
                        if item["is_error"] == true {
                            state.pending_tasks.remove(tool_id);
                        } else {
                            state.apply_task_result(cell, tool_id, &body);
                        }
                    }
                    match &subagent {
                        Some(name) => {
                            let parent_id = subagent_parent(value).unwrap_or("");
                            message_with_subagent(cell, &format!("{turn}-sub-result-{parent_id}-{tool_id}"), &format!("{turn}:{parent_id}"), "tool", &body, name);
                            if !parent_id.is_empty() { touch_subagent_activity(cell, parent_id, None); }
                        }
                        None if is_todo => message_todo(cell, &format!("{turn}-result-{tool_id}"), "tool", &body),
                        None => message(cell, &format!("{turn}-result-{tool_id}"), "tool", &body, false),
                    }
                } }
            }
            // Skill 会被 CLI 展开成完整提示词回传；记录为可展开条目而不是普通气泡。
            let original = cell.data.lock().ok().and_then(|data| data.messages.iter()
                .rev().find(|message| message.role == "user").map(|message| message.text.clone())).unwrap_or_default();
            if let Some((name, text)) = expanded_skill(value, &original) {
                message_with_skill(cell, &format!("{turn}-skill-{name}"), &name, &text);
                return Ok(false);
            }
        }
        // 子代理启动、通知或快照到达时，若对应 Task/Agent tool_use 已先到，回填初始 prompt（resume 不覆盖）。
        "system" if matches!(value["subtype"].as_str(), Some("task_started" | "background_tasks_changed" | "task_notification")) => {
            if !state.subagent_prompts.is_empty() {
                update(cell, |data| {
                    for agent in data.agents.iter_mut() {
                        if agent.prompt.is_none() {
                            if let Some(prompt) = agent.tool_use_id.as_deref().and_then(|id| state.subagent_prompts.get(id)) {
                                agent.prompt = Some(prompt.clone());
                            }
                        }
                    }
                });
            }
        }
        "system" if value["subtype"] == "permission_denied" => {
            let tool_name = text_field(value, "tool_name").unwrap_or_else(|| "工具".into());
            let tool_use_id = text_field(value, "tool_use_id").unwrap_or_default();
            if !tool_use_id.is_empty() {
                if let Some(pos) = state.pending_shell_tools.iter().position(|(id, _)| id == &tool_use_id) {
                    let (_, parent_id) = state.pending_shell_tools.remove(pos);
                    let (call_key, progress_key) = match parent_id {
                        Some(parent) => (
                            format!("{turn}-sub-tool-{parent}-{tool_use_id}"),
                            format!("{turn}-sub-progress-{parent}-{tool_use_id}"),
                        ),
                        None => (
                            format!("{turn}-tool-{tool_use_id}"),
                            format!("{turn}-progress-{tool_use_id}"),
                        ),
                    };
                    set_tool_message_running(cell, &call_key, false);
                    set_tool_message_running(cell, &progress_key, false);
                    state.progress_buffers.remove(&tool_use_id);
                }
                state.denied_tool_ids.insert(tool_use_id.clone());
            }
            let denied_id_suffix = if tool_use_id.is_empty() { Uuid::new_v4().simple().to_string() } else { tool_use_id };
            let reason = text_field(value, "decision_reason").or_else(|| text_field(value, "message"));
            let detail = reason.map(|r| truncate_chars(&r, 600))
                .unwrap_or_else(|| "该工具调用未获自动审批或权限策略放行，模型将据此调整后续动作。".into());
            push_system_notice(cell, format!("{turn}-denied-{denied_id_suffix}"),
                &format!("工具调用被拒绝：{tool_name}"), Some(detail), "permissionDenied");
        }
        "system" if value["subtype"] == "informational" => {
            let level = value["level"].as_str().unwrap_or("info");
            if matches!(level, "warning" | "notice") {
                if let Some(content) = text_field(value, "content") {
                    let msg_id = value["uuid"].as_str().filter(|s| !s.is_empty())
                        .map(|u| format!("info-{u}"))
                        .unwrap_or_else(|| format!("info-{}", Uuid::new_v4().simple()));
                    push_system_notice(cell, msg_id,
                        if level == "warning" { "Claude 运行警告" } else { "Claude 运行提示" },
                        Some(truncate_chars(&content, 1200)), "informational");
                }
            }
        }
        "system" if value["subtype"] == "local_command_output" => {
            if let Some(content) = text_field(value, "content") {
                let msg_id = value["uuid"].as_str().filter(|s| !s.is_empty())
                    .map(|u| format!("cmdout-{u}"))
                    .unwrap_or_else(|| format!("cmdout-{}", Uuid::new_v4().simple()));
                push_system_notice(cell, msg_id,
                    "命令输出", Some(truncate_chars(&content, 4000)), "commandOutput");
            }
        }
        "system" if value["subtype"] == "commands_changed" => {
            if let Some(commands) = value["commands"].as_array() {
                let mut slash_commands: Vec<String> = Vec::new();
                let mut descriptions = std::collections::BTreeMap::new();
                for cmd in commands {
                    let Some(name) = cmd["name"].as_str().map(str::trim).map(|s| s.trim_start_matches('/')).filter(|s| !s.is_empty()) else { continue; };
                    let desc = cmd["description"].as_str().map(str::trim).filter(|s| !s.is_empty());
                    if !slash_commands.iter().any(|item| item == name) { slash_commands.push(name.to_string()); }
                    if let Some(d) = desc { descriptions.insert(name.to_string(), d.to_string()); }
                    if let Some(aliases) = cmd["aliases"].as_array() {
                        for alias in aliases.iter().filter_map(Value::as_str).map(|a| a.trim_start_matches('/')).filter(|a| !a.is_empty()) {
                            if !slash_commands.iter().any(|item| item == alias) { slash_commands.push(alias.to_string()); }
                        }
                    }
                }
                update(cell, |data| {
                    let mut catalog = data.slash_catalog.take().unwrap_or_default();
                    catalog.slash_commands = slash_commands;
                    catalog.descriptions = descriptions;
                    merge_project_skills(&mut catalog, &data.project_path, &data.provider);
                    data.slash_catalog = Some(catalog);
                });
            }
        }
        // CLI 每次启动（含 --resume）都会发 system/init，随会话缓存命令清单。
        "system" if value["subtype"] == "init" => {
            let mut catalog = SlashCatalog {
                skills: string_list(&value["skills"]),
                slash_commands: string_list(&value["slash_commands"]),
                terminal_slash_commands: string_list(&value["terminal_slash_commands"]),
                descriptions: Default::default(),
            };
            update(cell, |data| {
                merge_project_skills(&mut catalog, &data.project_path, &data.provider);
                data.slash_catalog = Some(catalog);
            });
        }
        "result" => {
            // 子代理的收尾 result 带 parent_tool_use_id：最终文本归入子代理分组，
            // 且不结算主回合（主线程的 pending_results 由自己的 result 递减）。
            if let Some(parent) = subagent_parent(value) {
                if let Some(text) = value["result"].as_str().filter(|text| !text.trim().is_empty()) {
                    let name = state.subagent_name(parent, value);
                    message_with_subagent(cell, &format!("{turn}-sub-final-{parent}"), &format!("{turn}:{parent}"), "assistant", text, &name);
                }
                touch_subagent_activity(cell, parent, None);
                return Ok(false);
            }
            // `is_error` 的 result 不一定代表进程失败：用户中断、CLI 把运行中的新消息
            // 当作重新排队的提示（"Interrupted by user" 等）都会走这里。
            // 之前直接 return Err 会把整轮判成错误/中断，用户看到的就是「发送后会话中断」。
            if value["is_error"] == true {
                let detail = value["result"].as_str().map(str::to_string)
                    .unwrap_or_else(|| value["errors"].to_string());
                // 中断类提示只结束本段回复，保留聊天记录与进程，允许继续发送；
                // 终态收敛、清思考、落盘与即时推送统一交由 run_claude 主循环完成。
                if is_interrupt_notice(&detail) {
                    update(cell, |data| {
                        data.error = None;
                    });
                    state.response_start = cell.data.lock().map_err(|_| "AI 会话状态不可用")?.messages.len();
                    state.response_number += 1;
                    state.response_completed = true;
                    return Ok(true);
                }
                return Err(detail);
            }
            if let Some(text) = value["result"].as_str() {
                // 子代理消息 id 同样以 turn 开头：主线程是否已有回答要排除子代理，
                // 否则子代理干完活、主线程只回 result 时最终文本会被误判吞掉。
                let has_answer = cell.data.lock().map_err(|_| "AI 会话状态不可用")?.messages.iter()
                    .skip(state.response_start).any(|m| m.id.starts_with(turn) && m.role == "assistant" && m.subagent.is_none());
                if !has_answer { message(cell, &format!("{turn}-result-{}", state.response_number), "assistant", text, false); }
            }
            if let Some(denials) = value["permission_denials"].as_array().filter(|items| !items.is_empty()) {
                // 逐条的 permission_denied 事件已给出真实原因与卡片，避免 result 再重复发笼统提示。
                let unreported: Vec<&Value> = denials.iter()
                    .filter(|item| item["tool_use_id"].as_str().is_none_or(|id| !state.denied_tool_ids.contains(id)))
                    .collect();
                if !unreported.is_empty() {
                    let names: Vec<&str> = unreported.iter().filter_map(|item| item["tool_name"].as_str()).collect();
                    let detail = if names.is_empty() { "部分工具操作未获权限批准".to_string() }
                        else { format!("未获权限批准的工具：{}", names.join("、")) };
                    push_system_notice(cell, format!("{turn}-permissions-{}", state.response_number),
                        "部分工具操作被拒绝", Some(detail), "permissionDenied");
                }
            }
            state.response_start = cell.data.lock().map_err(|_| "AI 会话状态不可用")?.messages.len();
            state.response_number += 1;
            state.response_completed = true;
            return Ok(true);
        }
        _ => {}
    }
    Ok(false)
}
#[derive(Default)]
struct ClaudeBackgroundTasks {
    tasks: HashSet<String>,
    has_snapshot: bool,
}
impl ClaudeBackgroundTasks {
    fn observe(&mut self, cell: &Cell, turn: &str, value: &Value) {
        if value["type"] != "system" { return; }
        let subtype = value["subtype"].as_str().unwrap_or("");
        if subtype == "background_tasks_changed" {
            if let Some(tasks) = value["tasks"].as_array() {
                // 新版 CLI 的完整快照优先于开始/完成事件，两者的到达顺序没有保证。
                self.has_snapshot = true;
                self.tasks = tasks.iter()
                    .filter(|task| {
                        task["ambient"] != true
                            && task["awaited"] != true
                            && !matches!(
                                task["status"].as_str(),
                                Some("completed" | "failed" | "stopped" | "cancelled" | "canceled")
                            )
                    })
                    .filter_map(|task| task["task_id"].as_str().filter(|id| !id.is_empty()).map(str::to_string)).collect();
            }
            return;
        }
        if !matches!(subtype, "task_started" | "task_progress" | "task_notification") { return; }
        let Some(id) = value["task_id"].as_str().filter(|id| !id.is_empty()) else { return; };
        if subtype == "task_notification" {
            self.tasks.remove(id);
        }
        if value["ambient"] == true || value["awaited"] == true { return; }
        if !self.has_snapshot && subtype == "task_started" && value["is_backgrounded"] != false {
            self.tasks.insert(id.into());
        }
        let status = match subtype {
            "task_started" => "任务已启动",
            "task_progress" => "任务正在执行",
            _ => match value["status"].as_str().unwrap_or("") {
                "completed" => "任务已完成", "failed" => "任务失败", "stopped" => "任务已停止", _ => "任务状态更新",
            },
        };
        let detail = value["summary"].as_str().or_else(|| value["description"].as_str()).unwrap_or("");
        message(cell, &format!("{turn}-background-{id}"), "tool", &format!("{status}\n{detail}"), false);
    }
}
/// 子代理状态机：把 `task_started / task_updated / task_notification` 与
/// `background_tasks_changed` 快照映射为会话级 `agents`，供底部 chip 带与抽屉展示。
///
/// 与 `ClaudeBackgroundTasks` 刻意分开维护：那边的职责是判断「后台任务是否还撑着回合」，
/// 因此 `awaited == true`（前台阻塞等待的 resumed 子代理）必须排除，否则回合永远不结束；
/// 这边要回答「派发过哪些子代理」，awaited 同样是被派发的代理，必须保留。
/// `ambient == true`（内部杂务）与 `skip_transcript == true` 两边都过滤——它们不是用户可见的子代理。
#[derive(Default)]
struct ClaudeAgents {
    /// tool_use_id → task_id：`background_tasks_changed` 快照只带 task_id，
    /// 记下映射才能在快照里补回与消息（subagentKey）的关联。
    tool_ids: HashMap<String, String>,
    /// task_id → 已见过的 run_id：同一 task 被 resume 后 run_id 会变（task_id 不变），
    /// 旧 run 的迟到帧按字典序比较判断，直接丢弃。
    runs: HashMap<String, String>,
}
impl ClaudeAgents {
    fn observe(&mut self, cell: &Cell, value: &Value) {
        if value["type"] != "system" { return; }
        match value["subtype"].as_str().unwrap_or("") {
            "task_started" => self.start(cell, value),
            "task_updated" => self.patch(cell, value),
            "task_progress" => self.progress(cell, value),
            "task_notification" => self.notify(cell, value),
            "background_tasks_changed" => self.snapshot(cell, value),
            _ => {}
        }
    }
    /// 记录 run_id 并判断该帧是否过时（CLI 文档：同一 task 的 run_id 可按字符串排序，
    /// 比已见过的更小的帧是迟到的）。没有 run_id 的帧一律接受（老版本 CLI）。
    fn accept_run(&mut self, task_id: &str, value: &Value) -> bool {
        let Some(run) = value["run_id"].as_str().filter(|run| !run.is_empty()) else { return true; };
        match self.runs.get(task_id) {
            Some(known) if run < known.as_str() => false,
            _ => { self.runs.insert(task_id.to_string(), run.to_string()); true }
        }
    }
    fn start(&mut self, cell: &Cell, value: &Value) {
        let Some(task_id) = visible_task_id(value) else { return; };
        if !self.accept_run(&task_id, value) { return; }
        let tool_use_id = text_field(value, "tool_use_id");
        let description = text_field(value, "description");
        let name = text_field(value, "subagent_type").or_else(|| description.clone())
            .unwrap_or_else(|| "subagent".into());
        let background = value["is_backgrounded"] == true;
        let parent_task_id = text_field(value, "parent_task_id");
        let depth = value["spawn_depth"].as_u64().map(|depth| depth as u32)
            .unwrap_or(if parent_task_id.is_some() { 2 } else { 1 });
        if let Some(tool_id) = &tool_use_id { self.tool_ids.insert(tool_id.clone(), task_id.clone()); }
        let now = chrono::Utc::now().timestamp_millis();
        update(cell, |data| {
            if let Some(agent) = data.agents.iter_mut().find(|agent| agent.task_id == task_id) {
                // CLI 可能重发 task_started：只补空白字段，不重置开始时间与已落定的终态。
                if agent.tool_use_id.is_none() { agent.tool_use_id = tool_use_id.clone(); }
                if agent.description.is_none() { agent.description = description.clone(); }
                if agent.name == "subagent" { agent.name = name.clone(); }
                return;
            }
            data.agents.push(AiAgent {
                task_id, tool_use_id, name, description,
                model: text_field(value, "model"),
                status: "running".into(), task_type: text_field(value, "task_type"),
                background, parent_task_id, depth,
                started_at: now, ended_at: None, summary: None, duration_ms: None, tool_uses: None,
                prompt: text_field(value, "prompt"),
                current_action: None,
                last_activity_at: Some(now), origin: None, provider: None, child_session_id: None, role: None, has_pending_approval: false, worktree_isolated: false, logical_task_id: None, attempt_id: None, attempt_no: None, worktree_base_commit: None, worktree_stage: None, delivery_state: None,
            });
        });
    }
    fn patch(&mut self, cell: &Cell, value: &Value) {
        let Some(task_id) = visible_task_id(value) else { return; };
        if !self.accept_run(&task_id, value) { return; }
        // task_updated 的变更字段固定放在 `patch` 对象里（SDKTaskUpdatedMessage）。
        if !value["patch"].is_object() { return; }
        let patch = &value["patch"];
        // 状态可缺省（只改 is_backgrounded / description），此时不碰 status。
        let status = normalize_status(patch["status"].as_str());
        let background = patch["is_backgrounded"].as_bool();
        let description = text_field(patch, "description");
        if status.is_none() && background.is_none() && description.is_none() { return; }
        let now = chrono::Utc::now().timestamp_millis();
        update(cell, |data| {
            let Some(agent) = data.agents.iter_mut().find(|agent| agent.task_id == task_id) else { return; };
            if let Some(description) = description { agent.description = Some(description); }
            if let Some(background) = background { agent.background = background; }
            let Some(status) = status else { return; };
            // 终态不回退：迟到/乱序的 running 事件不能把已结束的代理复活。
            if is_terminal(&agent.status) { return; }
            agent.status = status.clone();
            if is_terminal(&status) {
                agent.current_action = None;
                agent.ended_at.get_or_insert(now);
                if agent.duration_ms.is_none() {
                    agent.duration_ms = Some(now.saturating_sub(agent.started_at).max(0));
                }
            }
        });
    }
    fn progress(&mut self, cell: &Cell, value: &Value) {
        let Some(task_id) = visible_task_id(value) else { return; };
        if !self.accept_run(&task_id, value) { return; }
        let action = text_field(value, "last_tool_name")
            .or_else(|| text_field(value, "description"));
        let now = chrono::Utc::now().timestamp_millis();
        update(cell, |data| {
            let Some(agent) = data.agents.iter_mut().find(|agent| agent.task_id == task_id) else { return; };
            agent.last_activity_at = Some(now);
            if !is_terminal(&agent.status) {
                if let Some(act) = action {
                    let one_line = act.lines().next().unwrap_or(&act).trim();
                    let mut short: String = one_line.chars().take(60).collect();
                    if one_line.chars().count() > 60 { short.push('…'); }
                    agent.current_action = Some(short);
                }
            }
        });
    }
    fn notify(&mut self, cell: &Cell, value: &Value) {
        let Some(task_id) = visible_task_id(value) else { return; };
        if !self.accept_run(&task_id, value) { return; }
        let status = match value["status"].as_str().unwrap_or("") {
            "failed" => "failed", "stopped" => "stopped", _ => "completed",
        };
        let summary = text_field(value, "summary");
        let usage = &value["usage"];
        let duration_ms = usage["duration_ms"].as_i64().or_else(|| value["duration_ms"].as_i64());
        let tool_uses = usage["tool_uses"].as_i64();
        let tool_use_id = text_field(value, "tool_use_id").or_else(|| {
            self.tool_ids.iter().find(|(_, id)| **id == task_id).map(|(tool, _)| tool.clone())
        });
        let now = chrono::Utc::now().timestamp_millis();
        update(cell, |data| {
            let Some(agent) = data.agents.iter_mut().find(|agent| agent.task_id == task_id) else {
                // 仅当通知本身携带子代理标识时才补建终态记录，避免无 task_started 的后台 Bash 通知误入子代理列表。
                let agent_type = text_field(value, "subagent_type");
                let task_type = text_field(value, "task_type");
                let looks_like_subagent = agent_type.is_some()
                    || task_type.as_deref().is_some_and(|t| {
                        let lower = t.to_ascii_lowercase();
                        lower.contains("agent") || lower.contains("workflow")
                    });
                if !looks_like_subagent {
                    return;
                }
                let name = agent_type.or_else(|| summary.clone()).unwrap_or_else(|| "subagent".into());
                data.agents.push(AiAgent {
                    task_id, tool_use_id, name, description: summary.clone(), status: status.into(),
                    model: text_field(value, "model"),
                    task_type,
                    background: false, parent_task_id: None, depth: 1,
                    started_at: now.saturating_sub(duration_ms.unwrap_or(0)), ended_at: Some(now),
                    summary, duration_ms, tool_uses,
                    prompt: text_field(value, "prompt"),
                    current_action: None,
                    last_activity_at: Some(now), origin: None, provider: None, child_session_id: None, role: None, has_pending_approval: false, worktree_isolated: false, logical_task_id: None, attempt_id: None, attempt_no: None, worktree_base_commit: None, worktree_stage: None, delivery_state: None,
                });
                return;
            };
            // 同一 task 可收到多次通知（resume 或等待结束），后到的替换先到的展示内容。
            agent.status = status.into();
            agent.current_action = None;
            agent.ended_at = Some(now);
            agent.summary = summary.or(agent.summary.take());
            agent.duration_ms = duration_ms.or(agent.duration_ms)
                .or_else(|| Some(now.saturating_sub(agent.started_at).max(0)));
            agent.tool_uses = tool_uses.or(agent.tool_uses);
        });
    }
    /// 快照校准：以完整快照为准补齐缺失条目，缺项置终态而非删除（历史仍要给人看）。
    fn snapshot(&mut self, cell: &Cell, value: &Value) {
        let Some(tasks) = value["tasks"].as_array() else { return; };
        let visible: Vec<&Value> = tasks.iter().filter(|task| is_visible_task(task)).collect();
        // 快照带的是「当前」的 run：同样记进 runs，后续旧 run 的迟到帧才能被识别。
        for task in &visible {
            if let Some(task_id) = task["task_id"].as_str() {
                self.accept_run(task_id, task);
            }
        }
        let ids: HashSet<String> = visible.iter().filter_map(|task| task["task_id"].as_str())
            .filter(|id| !id.is_empty()).map(str::to_string).collect();
        let now = chrono::Utc::now().timestamp_millis();
        let entries: Vec<AiAgent> = visible.iter().filter_map(|task| {
            let task_id = task["task_id"].as_str().filter(|id| !id.is_empty())?.to_string();
            let status = normalize_status(task["status"].as_str()).unwrap_or_else(|| "running".into());
            let tool_use_id = text_field(task, "tool_use_id").or_else(|| self.tool_ids.iter()
                .find(|(_, id)| **id == task_id).map(|(tool, _)| tool.clone()));
            let name = text_field(task, "subagent_type").or_else(|| text_field(task, "description"))
                .unwrap_or_else(|| "subagent".into());
            Some(AiAgent {
                task_id, tool_use_id,
                description: text_field(task, "description"), name,
                model: text_field(task, "model"),
                status, task_type: text_field(task, "task_type"), background: task["is_backgrounded"] == true || task["awaited"] != true,
                parent_task_id: text_field(task, "parent_task_id"),
                depth: task["spawn_depth"].as_u64().map(|depth| depth as u32).unwrap_or(1),
                started_at: now, ended_at: None, summary: None, duration_ms: None, tool_uses: None,
                prompt: text_field(task, "prompt"),
                current_action: None,
                last_activity_at: Some(now), origin: None, provider: None, child_session_id: None, role: None, has_pending_approval: false, worktree_isolated: false, logical_task_id: None, attempt_id: None, attempt_no: None, worktree_base_commit: None, worktree_stage: None, delivery_state: None,
            })
        }).collect();
        update(cell, |data| {
            for agent in data.agents.iter_mut() {
                // 仅收束快照中消失的 Claude 原生非终态子代理，严禁误杀编排委托子任务。
                if agent.origin.as_deref() != Some("delegated") && !is_terminal(&agent.status) && !ids.contains(&agent.task_id) {
                    agent.status = "stopped".into();
                    agent.current_action = None;
                    agent.ended_at.get_or_insert(now);
                    if agent.duration_ms.is_none() {
                        agent.duration_ms = Some(now.saturating_sub(agent.started_at).max(0));
                    }
                }
            }
            for entry in &entries {
                if let Some(existing) = data.agents.iter_mut().find(|agent| agent.task_id == entry.task_id) {
                    if existing.origin.as_deref() != Some("delegated") && !is_terminal(&existing.status) {
                        existing.status = entry.status.clone();
                        existing.background = entry.background;
                        existing.last_activity_at = Some(now);
                        if is_terminal(&existing.status) {
                            existing.current_action = None;
                            existing.ended_at.get_or_insert(now);
                            if existing.duration_ms.is_none() {
                                existing.duration_ms = Some(now.saturating_sub(existing.started_at).max(0));
                            }
                        }
                    }
                    continue;
                }
                let mut entry = entry.clone();
                entry.started_at = now;
                if is_terminal(&entry.status) { entry.ended_at = Some(now); }
                data.agents.push(entry);
            }
        });
    }
}

/// 用户可见子代理的过滤：内部杂务（ambient）、不上转录的条目，以及**后台命令**
/// （`task_type == "local_bash"`，例如后台跑 `sleep` / `cargo test`）都不属于面板。
///
/// `task_*` 事件对子代理与后台 Bash 命令是同构下发的，唯一可靠的区分是 `task_type`：
/// 子代理是 `local_agent`（还有 `remote_agent` / `local_workflow` 等代理形式），
/// 而 `local_bash` / `background_shell` 是命令，没有任何子代理消息可展示——
/// 若不过滤，点开它们只会看到「该子代理尚未产生输出」的空抽屉。
fn is_visible_task(task: &Value) -> bool {
    if task["ambient"] == true || task["skip_transcript"] == true { return false; }
    if task["task_id"].as_str().is_none_or(str::is_empty) { return false; }
    !task["task_type"].as_str().is_some_and(|t| {
        matches!(t.to_ascii_lowercase().as_str(), "local_bash" | "background_shell" | "bash" | "shell")
    })
}
fn visible_task_id(value: &Value) -> Option<String> {
    if !is_visible_task(value) { return None; }
    value["task_id"].as_str().map(str::to_string)
}
fn text_field(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_string)
}
/// 回填主线程 Task/Agent tool_use 的初始 prompt 到对应 AiAgent（仅在为空时写入，resume 不覆盖）。
fn backfill_subagent_prompt(cell: &Cell, tool_use_id: &str, prompt: &str) {
    if let Ok(mut data) = cell.data.lock() {
        if let Some(agent) = data.agents.iter_mut().find(|a| a.tool_use_id.as_deref() == Some(tool_use_id)) {
            if agent.prompt.is_none() {
                agent.prompt = Some(prompt.to_string());
                touch(&mut data);
            }
        }
    }
}
/// 刷新子代理的最近活动时间与当前工具动作短行（不触发立即落盘，随下一帧合并推送）。
fn touch_subagent_activity(cell: &Cell, parent_tool_use_id: &str, action: Option<String>) {
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(mut data) = cell.data.lock() {
        if let Some(agent) = data.agents.iter_mut().find(|a| a.tool_use_id.as_deref() == Some(parent_tool_use_id)) {
            agent.last_activity_at = Some(now);
            if let Some(act) = action {
                if !is_terminal(&agent.status) {
                    agent.current_action = Some(act);
                }
            }
            touch(&mut data);
        }
    }
}
/// 为子代理工具调用生成简短可读的当前动作行（如 "Read src/app.ts" / "Bash cargo test"）。
fn format_subagent_action(name: &str, input: &Value) -> String {
    let arg = input["file_path"].as_str()
        .or_else(|| input["path"].as_str())
        .or_else(|| input["command"].as_str())
        .or_else(|| input["pattern"].as_str())
        .or_else(|| input["query"].as_str())
        .or_else(|| input["url"].as_str())
        .or_else(|| input["description"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let base = if name.trim().is_empty() { "工具调用" } else { name.trim() };
    let Some(arg) = arg else { return base.to_string(); };
    let one_line = arg.lines().next().unwrap_or(arg).trim();
    let mut short: String = one_line.chars().take(60).collect();
    if one_line.chars().count() > 60 { short.push('…'); }
    format!("{base} {short}")
}
fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "stopped" | "killed")
}
/// CLI 状态的归一：`pending / in_progress / running / paused` 归为面板可显示的状态。
fn normalize_status(status: Option<&str>) -> Option<String> {
    Some(match status? {
        "pending" => "pending", "in_progress" => "running", "running" => "running",
        "completed" => "completed", "failed" => "failed", "stopped" => "stopped",
        "killed" => "killed", "paused" => "paused",
        _ => return None,
    }.to_string())
}

/// 回合未结算时允许的最长无输出时间：与 CLI 默认 API 超时（600 秒）对齐，超过即判定任务停滞
/// （模型接口挂起、CLI 无限重试等），主动结束回合并保留聊天记录。等待用户决策不算停滞。
/// Claude / Codex 两家循环共用。
const AGENT_STALL_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);

/// 仅在输出接收超时后尝试回收，确保已经就绪的完成事件与后台输出先被处理。
fn retire_idle_process(cell: &Cell, worker_id: u64, idle_since: &mut Option<Instant>, ready: bool) -> Result<bool> {
    if !ready { *idle_since = None; return Ok(false); }
    // 开关与时长每次从设置缓存读取，修改后直接作用于已打开的会话。
    // 关闭时清掉计时，重新开启后按新配置重新计算空闲窗口。
    let Some(timeout) = SettingsService::agent_idle_recycle_timeout() else {
        *idle_since = None;
        return Ok(false);
    };
    // 与发送/出队/删除共用锁：新消息若已被接纳，则不能再退出而把消息留在旧通道里。
    let mut control = cell.control.lock().map_err(|_| "AI 会话状态不可用")?;
    // 切换模型或删除可能已交接控制权；旧 worker 不能清掉新 worker 的控制通道。
    if !control.as_ref().is_some_and(|current| current.id == worker_id) { return Ok(true); }
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    // Codex 空预热线程尚未生成可恢复 ID，但握手就绪且无消息时仍应允许空闲回收。
    let empty_codex_warmup = data.provider == "codex" && data.messages.is_empty();
    if data.status != "idle" || !data.approvals.is_empty() || !data.pending_inputs.is_empty()
        || data.thread_id.is_none() && !empty_codex_warmup {
        *idle_since = None;
        return Ok(false);
    }
    if idle_since.get_or_insert_with(Instant::now).elapsed() < timeout { return Ok(false); }
    // 先保存最终正文、用量和恢复标识，再摘掉控制通道。Retired 跳过普通 finish，
    // 避免旧 worker 收尾覆盖随即启动的新回合；run_turn 返回时由 Process::drop 回收整棵进程树。
    persist_data(cell, &data)?;
    *control = None;
    Ok(true)
}
