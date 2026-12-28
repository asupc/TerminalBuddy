//! 原生聊天的交互适配：客户端统一按题目 ID 回答，Claude 按原始问题文本接收答案。
use crate::models::ai_chat::{AiApproval, AnswerAiApproval};
use super::ClaudeHookDecisionEvent;
use std::collections::HashMap;
use serde_json::{json, Value};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;

pub(super) fn validate(approval: &AiApproval, answer: &AnswerAiApproval) -> Result<()> {
    if !matches!(answer.decision.as_str(), "accept" | "decline") { return Err("无效的确认操作".into()); }
    if answer.decision == "decline" { return Ok(()); }
    if let Some(questions) = approval.details["questions"].as_array() {
        for question in questions {
            let id = question["id"].as_str().ok_or("问题缺少标识，请更新服务端后重试")?;
            let values = answer.answers[id]["answers"].as_array().ok_or("请回答所有问题后再提交")?;
            if values.is_empty() || values.iter().any(|value| !value.as_str().is_some_and(|text| !text.trim().is_empty())) {
                return Err("请回答所有问题后再提交".into());
            }
            if question["multiSelect"] != true && values.len() > 1 { return Err("单选问题只能提交一个答案".into()); }
            if let Some(value_type) = question["valueType"].as_str() {
                if let Some(raw) = values.first().and_then(Value::as_str).map(str::trim) {
                    if raw != SKIP_FIELD_LABEL && !raw.is_empty() {
                        match value_type {
                            "integer" if raw.parse::<i64>().is_err() => {
                                return Err(format!("字段需要整数，收到：{raw}"));
                            }
                            "number" if !raw.parse::<f64>().is_ok_and(|n| n.is_finite()) => {
                                return Err(format!("字段需要有效数字，收到：{raw}"));
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

pub(super) fn is_valid_permission_mode_value(mode: &str) -> bool {
    matches!(mode, "default" | "acceptEdits" | "bypassPermissions" | "plan" | "auto" | "dontAsk")
}

/// 非必填 Elicitation 字段在选项里提供的「跳过」标签：映射为不写入 `content`。
const SKIP_FIELD_LABEL: &str = "（留空跳过）";

#[derive(Clone, Copy)]
enum ElicitationNumericKind {
    Integer,
    Number,
}

enum ElicitationFieldKind {
    Text { numeric: Option<ElicitationNumericKind> },
    Choice { multi: bool, values: Vec<(String, Value)> },
}

pub(super) struct ElicitationField {
    pub key: String,
    question_id: String,
    kind: ElicitationFieldKind,
}

fn const_choices(items: &Value) -> Vec<(String, Value)> {
    items.as_array().map(|arr| {
        arr.iter().filter_map(|entry| {
            if let Some(val) = entry.get("const") {
                let label = entry["title"].as_str().map(str::to_string)
                    .unwrap_or_else(|| val.as_str().map(str::to_string).unwrap_or_else(|| val.to_string()));
                return Some((label, val.clone()));
            }
            if entry.is_string() || entry.is_number() || entry.is_boolean() {
                let label = entry.as_str().map(str::to_string).unwrap_or_else(|| entry.to_string());
                return Some((label, entry.clone()));
            }
            None
        }).collect()
    }).unwrap_or_default()
}

/// 把 MCP Elicitation JSON Schema 的 `properties` 映射为现有问题卡片结构。
/// 同时返回字段元数据，用于把用户选择的显示文案还原成协议要求的 `const` / 数值 / 布尔值。
pub(super) fn build_elicitation_questions(schema: &Value) -> (Vec<Value>, Vec<ElicitationField>) {
    let Some(props) = schema["properties"].as_object() else { return (Vec::new(), Vec::new()); };
    let required: Vec<&str> = schema["required"].as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let mut keys: Vec<&str> = Vec::new();
    if let Some(order) = schema["property_order"].as_array() {
        for key in order.iter().filter_map(Value::as_str) {
            if props.contains_key(key) && !keys.contains(&key) { keys.push(key); }
        }
    }
    for key in props.keys() { if !keys.contains(&key.as_str()) { keys.push(key.as_str()); } }

    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for (index, key) in keys.iter().enumerate() {
        let prop = &props[*key];
        let prop_type = prop["type"].as_str().unwrap_or("string");
        let is_required = required.contains(key);
        let header = prop["title"].as_str().map(str::to_string).unwrap_or_else(|| key.to_string());
        let description = prop["description"].as_str().unwrap_or("").to_string();
        let multi = prop_type == "array";
        let mut values = if multi {
            let items = &prop["items"];
            let mut c = const_choices(&items["anyOf"]);
            if c.is_empty() { c = const_choices(&items["oneOf"]); }
            if c.is_empty() { c = const_choices(&items["enum"]); }
            c
        } else {
            let mut c = const_choices(&prop["oneOf"]);
            if c.is_empty() { c = const_choices(&prop["enum"]); }
            c
        };
        let options: Vec<Value>;
        let kind = if !values.is_empty() {
            if !is_required { values.insert(0, (SKIP_FIELD_LABEL.into(), Value::Null)); }
            options = values.iter().map(|(label, _)| json!({"label": label})).collect();
            ElicitationFieldKind::Choice { multi, values }
        } else if prop_type == "boolean" {
            values = vec![("是".into(), Value::Bool(true)), ("否".into(), Value::Bool(false))];
            if !is_required { values.insert(0, (SKIP_FIELD_LABEL.into(), Value::Null)); }
            options = values.iter().map(|(label, _)| json!({"label": label})).collect();
            ElicitationFieldKind::Choice { multi: false, values }
        } else {
            if !is_required {
                options = vec![json!({"label": SKIP_FIELD_LABEL})];
            } else { options = Vec::new(); }
            let numeric = match prop_type {
                "integer" => Some(ElicitationNumericKind::Integer),
                "number" => Some(ElicitationNumericKind::Number),
                _ => None,
            };
            ElicitationFieldKind::Text { numeric }
        };
        let question_id = format!("field-{index}");
        let question_text = if is_required { header.clone() } else { format!("{header}（可选）") };
        let mut q = json!({
            "id": question_id,
            "question": question_text,
            "header": header,
            "description": description,
            "options": options,
            "multiSelect": multi,
        });
        if matches!(prop_type, "integer" | "number") {
            q["valueType"] = json!(prop_type);
        }
        questions.push(q);
        fields.push(ElicitationField { key: key.to_string(), question_id, kind });
    }
    (questions, fields)
}

pub(super) fn elicitation_content(fields: &[ElicitationField], answer: &AnswerAiApproval) -> Result<Value> {
    let mut content = serde_json::Map::new();
    for field in fields {
        let values: Vec<&str> = answer.answers[&field.question_id]["answers"]
            .as_array().map(|arr| arr.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        if values.is_empty() { continue; }
        match &field.kind {
            ElicitationFieldKind::Text { numeric } => {
                let raw = values[0].trim();
                if raw == SKIP_FIELD_LABEL || raw.is_empty() { continue; }
                match numeric {
                    Some(ElicitationNumericKind::Integer) => {
                        if let Ok(n) = raw.parse::<i64>() { content.insert(field.key.clone(), json!(n)); continue; }
                        return Err(format!("字段需要整数，收到：{raw}"));
                    }
                    Some(ElicitationNumericKind::Number) => {
                        if let Ok(n) = raw.parse::<i64>() { content.insert(field.key.clone(), json!(n)); continue; }
                        if let Ok(n) = raw.parse::<f64>() {
                            if n.is_finite() { content.insert(field.key.clone(), json!(n)); continue; }
                        }
                        return Err(format!("字段需要有效数字，收到：{raw}"));
                    }
                    None => {
                        content.insert(field.key.clone(), json!(raw));
                    }
                }
            }
            ElicitationFieldKind::Choice { multi, values: choices } => {
                let mut skipped = false;
                let mut mapped = Vec::new();
                for raw in &values {
                    if *raw == SKIP_FIELD_LABEL { skipped = true; continue; }
                    let val = choices.iter().find(|(label, _)| label == raw).map(|(_, v)| v.clone())
                        .unwrap_or_else(|| json!(raw));
                    mapped.push(val);
                }
                if *multi {
                    if !(skipped && mapped.is_empty()) {
                        content.insert(field.key.clone(), Value::Array(mapped));
                    }
                }
                else if let Some(first) = mapped.into_iter().next() { content.insert(field.key.clone(), first); }
            }
        }
    }
    Ok(Value::Object(content))
}

enum ClaudeRequestKind {
    CanUseTool,
    ElicitationForm(Vec<ElicitationField>),
    ElicitationConfirm,
}

pub(super) struct ClaudeApproval {
    pub approval: AiApproval,
    pub request_id: Value,
    input: Value,
    kind: ClaudeRequestKind,
}
impl ClaudeApproval {
    pub fn from_request(value: &Value) -> Option<Self> {
        let request = &value["request"];
        value["request_id"].as_str().filter(|id| !id.is_empty())?;
        if request["subtype"] == "elicitation" {
            let mode = request["mode"].as_str().unwrap_or("form");
            let server = request["mcp_server_name"].as_str().unwrap_or("MCP");
            let message = request["message"].as_str().unwrap_or("MCP 服务请求输入");
            let label = request["title"].as_str().or_else(|| request["display_name"].as_str())
                .filter(|s| !s.trim().is_empty()).unwrap_or("MCP 输入请求");
            if mode == "form" {
                let (questions, fields) = build_elicitation_questions(&request["requested_schema"]);
                if !questions.is_empty() {
                    let details = json!({
                        "toolName": label, "title": message, "message": format!("{server}：{message}"),
                        "serverName": server, "input": {}, "questions": questions,
                    });
                    return Some(Self {
                        approval: AiApproval { id: Uuid::new_v4().to_string(), method: "claude/elicitationForm".into(), details },
                        request_id: value["request_id"].clone(), input: Value::Null,
                        kind: ClaudeRequestKind::ElicitationForm(fields),
                    });
                }
            }
            let url = request["url"].as_str().unwrap_or("");
            let reason = if url.is_empty() { message.to_string() } else { format!("{message}\n\n请打开链接完成授权：{url}") };
            let details = json!({
                "toolName": format!("{label}（{server}）"), "title": message, "reason": reason,
                "input": { "mode": mode, "url": url },
            });
            return Some(Self {
                approval: AiApproval { id: Uuid::new_v4().to_string(), method: "claude/elicitation".into(), details },
                request_id: value["request_id"].clone(), input: Value::Null,
                kind: ClaudeRequestKind::ElicitationConfirm,
            });
        }
        if request["subtype"] != "can_use_tool" { return None; }
        let tool = request["tool_name"].as_str()?;
        // 用户提问统一由 PreToolUse HTTP Hook 接管，stdio 只保留普通工具授权。
        if tool == "AskUserQuestion" { return None; }
        let input = request["input"].as_object()?;
        let details = json!({
            "toolName": tool, "input": input, "title": request["title"],
            "reason": request["decision_reason"], "command": input.get("command"),
            "blockedPath": request["blocked_path"], "toolUseId": request["tool_use_id"],
        });
        Some(Self {
            approval: AiApproval { id: Uuid::new_v4().to_string(), method: "claude/canUseTool".into(), details },
            request_id: value["request_id"].clone(), input: Value::Object(input.clone()),
            kind: ClaudeRequestKind::CanUseTool,
        })
    }

    pub fn response(&self, answer: &AnswerAiApproval) -> Result<Value> {
        validate(&self.approval, answer)?;
        let payload = match &self.kind {
            ClaudeRequestKind::ElicitationConfirm => {
                if answer.decision == "accept" { json!({"action":"accept"}) } else { json!({"action":"decline"}) }
            }
            ClaudeRequestKind::ElicitationForm(fields) => {
                if answer.decision == "accept" {
                    match elicitation_content(fields, answer) {
                        Ok(content) => json!({"action":"accept","content":content}),
                        Err(_) => json!({"action":"decline"}),
                    }
                } else { json!({"action":"decline"}) }
            }
            ClaudeRequestKind::CanUseTool => {
                if answer.decision == "decline" {
                    let msg = match answer.feedback.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        Some(fb) => format!("用户拒绝了本次请求并给出了修改意见：{fb}"),
                        None => "用户拒绝了本次请求，请根据用户的决定继续。".to_string(),
                    };
                    json!({"behavior":"deny","message":msg})
                } else {
                    let mut payload = json!({"behavior":"allow","updatedInput":self.input});
                    if let Some(mode) = answer.mode_override.as_deref().map(str::trim).filter(|m| is_valid_permission_mode_value(m)) {
                        payload["updatedPermissions"] = json!([{"type":"setMode","mode":mode,"destination":"session"}]);
                    }
                    payload
                }
            }
        };
        Ok(json!({"type":"control_response","response":{
            "subtype":"success","request_id":self.request_id,"response":payload,
        }}))
    }
}

pub(super) const CLAUDE_HOOK_METHOD: &str = "claude/preToolUse";

pub(super) fn claude_hook_approval(event: &ClaudeHookDecisionEvent) -> AiApproval {
    let questions: Vec<_> = event.questions.iter().enumerate().map(|(index, question)| json!({
        "id":format!("question-{index}"), "question":question.question, "header":question.header,
        "options":question.options, "multiSelect":question.multi_select,
    })).collect();
    AiApproval { id: event.decision_id.clone(), method: CLAUDE_HOOK_METHOD.into(), details: json!({
        "questions":questions, "expiresAt":event.expires_at,
    }) }
}

pub(super) fn claude_hook_answers(approval: &AiApproval, answer: &AnswerAiApproval) -> Result<HashMap<String, String>> {
    validate(approval, answer)?;
    let questions = approval.details["questions"].as_array().ok_or("决策问题格式不正确")?;
    let mut answers = HashMap::new();
    for question in questions {
        let id = question["id"].as_str().ok_or("问题缺少标识")?;
        let text = question["question"].as_str().ok_or("问题内容为空")?;
        let values = answer.answers[id]["answers"].as_array().ok_or("问题尚未回答")?;
        let labels: Vec<_> = values.iter().filter_map(Value::as_str).collect();
        answers.insert(text.into(), labels.join(", "));
    }
    Ok(answers)
}

// 使用应用专属名称，避免与 Codex 内置异步提问工具混淆。
const CODEX_DECISION_TOOL: &str = "terminal_buddy_request_decision";
const LEGACY_CODEX_DECISION_TOOL: &str = "request_user_input_async";

/// 追加原生聊天的决策约定，保留项目及用户配置中的开发者指令。
pub(super) fn codex_decision_instructions(configured: Option<&str>) -> String {
    let instructions = format!(r#"Terminal Buddy 原生聊天决策：
需要用户选择、确认方案或测试决策通知/卡片时，优先调用标准 request_user_input，等待用户提交答案。
标准工具不可用或确实需要多选时，若存在 {CODEX_DECISION_TOOL}，可调用该客户端工具；它会显示决策卡片并等待真实回答。
不要用 request_user_input_async 代替决策卡片请求，也不要用纯文字选项代替工具调用。
仅收到 accepted 表示请求已接收，不代表卡片已展示或用户已确认；此时应改用标准 request_user_input。收到真实答案前，不要声称决策已完成。"#);
    match configured.filter(|text| !text.trim().is_empty()) {
        Some(configured) => format!("{configured}\n\n{instructions}"),
        None => instructions,
    }
}

/// 在普通对话中提供客户端决策工具，避免模型只能输出文字选项。
/// 协议：https://developers.openai.com/codex/app-server/#dynamic-tool-calls-experimental
pub(super) fn codex_tools() -> Value {
    json!([{
        "type": "function", "name": CODEX_DECISION_TOOL,
        "description": "标准 request_user_input 不可用或需要多选时，使用此工具请求用户决策。它会在安卓聊天区、AI 上下文上方显示可点击的悬浮选择卡片，等待用户真实提交答案后才返回。优先使用标准 request_user_input；不要改用内置 request_user_input_async 或用文字声称已发送通知。",
        "inputSchema": {
            "type": "object", "properties": {
                "questions": {"type":"array", "minItems":1, "items":{
                    "type":"object", "properties":{
                        "title":{"type":"string","description":"向用户提出的问题"},
                        "options":{"type":"array","items":{"anyOf":[
                            {"type":"string"},
                            {"type":"object","properties":{"label":{"type":"string"},"description":{"type":"string"}},"required":["label"],"additionalProperties":false}
                        ]}},
                        "multiSelect":{"type":"boolean","description":"是否允许多选，默认为单选"}
                    },"required":["title"],"additionalProperties":false
                }}
            }, "required":["questions"], "additionalProperties":false
        }
    }])
}

pub(super) fn is_codex_decision_tool(params: &Value) -> bool {
    // 旧线程会从历史中恢复已注册的工具名，仍按阻塞式决策处理。
    matches!(params["tool"].as_str(), Some(CODEX_DECISION_TOOL | LEGACY_CODEX_DECISION_TOOL))
}

pub(super) fn codex_decision_details(params: &Value) -> Result<Value> {
    let arguments = if let Some(text) = params["arguments"].as_str() {
        serde_json::from_str(text).map_err(|_| "决策问题格式不正确")?
    } else { params["arguments"].clone() };
    let questions = arguments["questions"].as_array().filter(|items| !items.is_empty()).ok_or("决策请求缺少问题")?;
    let mut normalized = Vec::new();
    for (index, question) in questions.iter().enumerate() {
        let text = question["title"].as_str().or_else(|| question["question"].as_str())
            .filter(|text| !text.trim().is_empty()).ok_or("决策问题内容为空")?;
        let mut options = Vec::new();
        if let Some(items) = question["options"].as_array() {
            for option in items {
                let label = option.as_str().or_else(|| option["label"].as_str())
                    .filter(|text| !text.trim().is_empty()).ok_or("决策选项内容为空")?;
                options.push(json!({"label":label,"description":option.get("description")}));
            }
        }
        normalized.push(json!({
            "id":format!("question-{index}"), "question":text, "header":question["header"],
            "options":options, "multiSelect":question["multiSelect"] == true,
        }));
    }
    Ok(json!({"threadId":params["threadId"],"turnId":params["turnId"],"questions":normalized}))
}

pub(super) fn codex_tool_result(content: Value, success: bool) -> Value {
    json!({"contentItems":[{"type":"inputText","text":content.to_string()}],"success":success})
}

pub(super) fn codex_response(method: &str, answer: &AnswerAiApproval) -> Value {
    let accepted = answer.decision == "accept";
    let answers = if accepted { answer.answers.clone() } else { json!({}) };
    let feedback = answer.feedback.as_deref().map(str::trim).filter(|s| !s.is_empty());
    match method {
        "item/tool/call" => {
            let mut payload = json!({
                "status": if accepted { "answered" } else { "declined" },
                "answers": answers,
            });
            if let Some(fb) = feedback { payload["feedback"] = json!(fb); }
            codex_tool_result(payload, true)
        }
        "item/tool/requestUserInput" => json!({"answers":answers}),
        _ => {
            let mut payload = json!({"decision": answer.decision});
            if let Some(fb) = feedback { payload["feedback"] = json!(fb); }
            payload
        }
    }
}


