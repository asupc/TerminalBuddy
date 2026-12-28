//! ACP（Agent Client Protocol）v1 stdio JSON-RPC 2.0 协议适配层。
//!
//! 负责构造 ACP 请求、解析 `session/update` 通知与 `session/request_permission` 审批请求，
//! 将其统一投影回 `AiSession`（正文、思考流、任务清单、工具记录、斜杠命令、动态配置与用量），
//! 让桌面端、Web 端与 Android 端无需感知底层私有协议差异即可消费任意 ACP Agent（如 `agy acp`）。
use crate::models::ai_chat::{
    AiApproval, AiConfigOption, AiConfigOptionChoice, AiImage, AiTodo, AnswerAiApproval, SlashCatalog,
};
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;

pub(super) const ACP_PERMISSION_METHOD: &str = "acp/requestPermission";

pub(super) fn initialize_request(id: u64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientInfo": {
                "name": "terminal_buddy_native",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "clientCapabilities": {
                "elicitation": { "form": {} }
            },
        }
    })
}

pub(super) fn session_new_request(id: u64, cwd: &str) -> Value {
    session_new_request_with_mcp(id, cwd, &[])
}

pub(super) fn session_new_request_with_mcp(id: u64, cwd: &str, mcp_servers: &[Value]) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/new",
        "params": {
            "cwd": cwd,
            "mcpServers": mcp_servers,
        }
    })
}

#[cfg(test)]
pub(super) fn session_resume_request(id: u64, session_id: &str, cwd: &str) -> Value {
    session_resume_request_with_mcp(id, session_id, cwd, &[])
}

pub(super) fn session_resume_request_with_mcp(id: u64, session_id: &str, cwd: &str, mcp_servers: &[Value]) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/resume",
        "params": {
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": mcp_servers,
        }
    })
}

pub(super) fn session_close_request(id: u64, session_id: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/close",
        "params": {
            "sessionId": session_id,
        }
    })
}

#[cfg(test)]
pub(super) fn session_load_request(id: u64, session_id: &str, cwd: &str) -> Value {
    session_load_request_with_mcp(id, session_id, cwd, &[])
}

pub(super) fn session_load_request_with_mcp(id: u64, session_id: &str, cwd: &str, mcp_servers: &[Value]) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/load",
        "params": {
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": mcp_servers,
        }
    })
}

pub(super) fn session_cancel_notification(session_id: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/cancel",
        "params": {
            "sessionId": session_id,
        }
    })
}

pub(super) fn session_set_config_option_request(
    id: u64,
    session_id: &str,
    config_id: &str,
    value: &str,
) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/set_config_option",
        "params": {
            "sessionId": session_id,
            "configId": config_id,
            "value": value,
        }
    })
}

pub(super) fn session_prompt_request(
    id: u64,
    session_id: &str,
    text: &str,
    images: &[AiImage],
) -> Result<Value> {
    let mut prompt = Vec::new();
    let engine = base64::engine::general_purpose::STANDARD;
    for image in images {
        let bytes = fs::read(&image.path)
            .map_err(|error| format!("读取聊天图片失败（{}）：{error}", image.name))?;
        prompt.push(json!({
            "type": "image",
            "data": engine.encode(bytes),
            "mimeType": image.media_type,
        }));
    }
    if !text.is_empty() || prompt.is_empty() {
        prompt.push(json!({
            "type": "text",
            "text": text,
        }));
    }
    Ok(json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": prompt,
        }
    }))
}

pub(super) fn method_not_found_response(rpc_id: Value, method: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": rpc_id,
        "error": {
            "code": -32601,
            "message": format!("Unsupported client method: {method}"),
        }
    })
}

pub(super) fn supports_load_session(init_result: &Value) -> bool {
    init_result
        .pointer("/agentCapabilities/loadSession")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// agy 在 `agentCapabilities.sessionCapabilities.resume` 中声明支持不回放历史的续接。
pub(super) fn supports_resume_session(init_result: &Value) -> bool {
    init_result
        .pointer("/agentCapabilities/sessionCapabilities/resume")
        .is_some_and(|value| !value.is_null())
}

pub(super) const ACP_ELICITATION_METHOD: &str = "acp/elicitationForm";
pub(super) const ACP_ELICITATION_CONFIRM_METHOD: &str = "acp/elicitation";

enum AcpElicitationKind {
    Form(Vec<super::ai_chat_approval::ElicitationField>),
    Confirm,
}

/// ACP `elicitation/create`（agy `ask_question` 工具的结构化提问）。
pub(super) struct AcpElicitationRequest {
    pub approval: AiApproval,
    rpc_id: Value,
    kind: AcpElicitationKind,
}

impl AcpElicitationRequest {
    pub fn from_request(rpc_id: Value, params: &Value) -> Option<Self> {
        if rpc_id.is_null() { return None; }
        let message = params["message"].as_str().unwrap_or("请提供补充信息").trim().to_string();
        let mode = params["mode"].as_str().unwrap_or("form");
        if mode == "form" {
            let schema = if params["requestedSchema"].is_object() { &params["requestedSchema"] } else { &params["requested_schema"] };
            let (questions, fields) = super::ai_chat_approval::build_elicitation_questions(schema);
            if !questions.is_empty() {
                let details = json!({
                    "toolName": "结构化提问",
                    "title": message,
                    "message": message,
                    "input": {},
                    "questions": questions,
                });
                return Some(Self {
                    approval: AiApproval { id: Uuid::new_v4().to_string(), method: ACP_ELICITATION_METHOD.into(), details },
                    rpc_id,
                    kind: AcpElicitationKind::Form(fields),
                });
            }
        }
        let url = params["url"].as_str().unwrap_or("");
        let reason = if url.is_empty() { message.clone() } else { format!("{message}\n\n{url}") };
        let details = json!({
            "toolName": "输入请求",
            "title": message,
            "reason": reason,
            "input": params["requestedSchema"].clone(),
        });
        Some(Self {
            approval: AiApproval { id: Uuid::new_v4().to_string(), method: ACP_ELICITATION_CONFIRM_METHOD.into(), details },
            rpc_id,
            kind: AcpElicitationKind::Confirm,
        })
    }

    pub fn decline_response(&self) -> Value {
        json!({"jsonrpc":"2.0","id":self.rpc_id,"result":{"action":"decline"}})
    }

    pub fn response(&self, answer: &AnswerAiApproval) -> Result<Value> {
        let result = match &self.kind {
            AcpElicitationKind::Confirm => {
                if answer.decision == "accept" { json!({"action":"accept","content":{}}) } else { json!({"action":"decline"}) }
            }
            AcpElicitationKind::Form(fields) => {
                if answer.decision == "accept" {
                    let content = super::ai_chat_approval::elicitation_content(fields, answer)?;
                    json!({"action":"accept","content":content})
                } else { json!({"action":"decline"}) }
            }
        };
        Ok(json!({"jsonrpc":"2.0","id":self.rpc_id,"result":result}))
    }
}

#[derive(Clone, Debug)]
struct AcpPermissionOption {
    option_id: String,
    name: String,
    kind: String,
}

pub(super) struct AcpPermissionRequest {
    pub approval: AiApproval,
    rpc_id: Value,
    options: Vec<AcpPermissionOption>,
}

impl AcpPermissionRequest {
    pub fn from_request(rpc_id: Value, params: &Value) -> Option<Self> {
        if rpc_id.is_null() {
            return None;
        }
        let options: Vec<AcpPermissionOption> = params["options"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let option_id = item["optionId"].as_str()?.trim();
                        if option_id.is_empty() {
                            return None;
                        }
                        let name = item["name"]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or(option_id)
                            .to_string();
                        let kind = item["kind"].as_str().unwrap_or_default().to_string();
                        Some(AcpPermissionOption {
                            option_id: option_id.to_string(),
                            name,
                            kind,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let tool_call = &params["toolCall"];
        let title = tool_call["title"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| tool_call["kind"].as_str().filter(|s| !s.trim().is_empty()))
            .unwrap_or("工具执行确认")
            .to_string();
        let tool_name = tool_call["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| tool_call["kind"].as_str().filter(|s| !s.trim().is_empty()))
            .unwrap_or(&title)
            .to_string();
        let command = tool_call
            .pointer("/rawInput/command")
            .and_then(Value::as_str)
            .or_else(|| tool_call.pointer("/rawInput/cmd").and_then(Value::as_str))
            .map(str::to_string);

        let details = json!({
            "toolName": tool_name,
            "title": title,
            "command": command,
            "input": tool_call.get("rawInput").cloned().unwrap_or(Value::Null),
            "options": options.iter().map(|opt| json!({
                "optionId": opt.option_id,
                "name": opt.name,
                "kind": opt.kind,
            })).collect::<Vec<_>>(),
        });

        Some(Self {
            approval: AiApproval {
                id: Uuid::new_v4().to_string(),
                method: ACP_PERMISSION_METHOD.into(),
                details,
            },
            rpc_id,
            options,
        })
    }

    pub fn auto_allow_response(&self) -> Value {
        let chosen = self
            .options
            .iter()
            .find(|opt| opt.kind == "allow_once")
            .or_else(|| self.options.iter().find(|opt| opt.kind == "allow_always"))
            .or_else(|| self.options.iter().find(|opt| opt.kind.starts_with("allow")))
            .or_else(|| self.options.first());
        match chosen {
            Some(opt) => json!({
                "jsonrpc": "2.0",
                "id": self.rpc_id,
                "result": {
                    "outcome": {
                        "outcome": "selected",
                        "optionId": opt.option_id,
                    }
                }
            }),
            None => json!({
                "jsonrpc": "2.0",
                "id": self.rpc_id,
                "result": {
                    "outcome": { "outcome": "cancelled" }
                }
            }),
        }
    }

    pub fn response(&self, answer: &AnswerAiApproval) -> Value {
        if answer.decision == "accept" {
            // 客户端若显式指定了 optionId（例如多选项按钮），优先命中该 optionId。
            let explicit = answer
                .answers
                .get("optionId")
                .and_then(Value::as_str)
                .and_then(|id| self.options.iter().find(|opt| opt.option_id == id));
            let chosen = explicit
                .or_else(|| self.options.iter().find(|opt| opt.kind == "allow_once"))
                .or_else(|| self.options.iter().find(|opt| opt.kind == "allow_always"))
                .or_else(|| self.options.iter().find(|opt| opt.kind.starts_with("allow")))
                .or_else(|| self.options.first());
            if let Some(opt) = chosen {
                return json!({
                    "jsonrpc": "2.0",
                    "id": self.rpc_id,
                    "result": {
                        "outcome": {
                            "outcome": "selected",
                            "optionId": opt.option_id,
                        }
                    }
                });
            }
        } else {
            let explicit_reject = answer
                .answers
                .get("optionId")
                .and_then(Value::as_str)
                .and_then(|id| self.options.iter().find(|opt| opt.option_id == id && opt.kind.starts_with("reject")));
            if let Some(reject) = explicit_reject
                .or_else(|| self.options.iter().find(|opt| opt.kind == "reject_once"))
                .or_else(|| self.options.iter().find(|opt| opt.kind.starts_with("reject")))
            {
                return json!({
                    "jsonrpc": "2.0",
                    "id": self.rpc_id,
                    "result": {
                        "outcome": {
                            "outcome": "selected",
                            "optionId": reject.option_id,
                        }
                    }
                });
            }
        }
        json!({
            "jsonrpc": "2.0",
            "id": self.rpc_id,
            "result": {
                "outcome": { "outcome": "cancelled" }
            }
        })
    }
}

/// 解析 ACP `session/new`、`session/resume`、`session/load` 或 `config_option_update` 里的动态配置项。
/// agy 1.6+ 始终下发标准扁平 `configOptions`（含 model / thought_level / mode），不再从旧 `models`/`modes` 合成。
pub(super) fn parse_config_options(payload: &Value) -> Vec<AiConfigOption> {
    let mut result = Vec::new();
    if let Some(items) = payload["configOptions"].as_array() {
        for item in items {
            if let Some(option) = parse_single_config_option(item) {
                result.push(option);
            }
        }
    }
    result
}

fn parse_single_config_option(item: &Value) -> Option<AiConfigOption> {
    let id = item["id"].as_str()?.trim();
    if id.is_empty() {
        return None;
    }
    let name = item["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(id)
        .to_string();
    let category = item["category"].as_str().map(str::to_string);
    let current_value = item["currentValue"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let mut choices = Vec::new();
    if let Some(raw_options) = item["options"].as_array() {
        for entry in raw_options {
            if let Some(choice) = parse_config_choice(entry) {
                choices.push(choice);
            }
        }
    }
    Some(AiConfigOption {
        id: id.to_string(),
        name,
        category,
        current_value,
        options: choices,
    })
}

fn parse_config_choice(entry: &Value) -> Option<AiConfigOptionChoice> {
    let value = entry["value"].as_str()?.trim();
    if value.is_empty() {
        return None;
    }
    let name = entry["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(value)
        .to_string();
    let description = entry["description"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    Some(AiConfigOptionChoice {
        value: value.to_string(),
        name,
        description,
    })
}

/// 从动态配置列表中提取当前模型标识，同步到 `AiSession.model`。
pub(super) fn current_model_from_options(options: &[AiConfigOption]) -> Option<String> {
    options
        .iter()
        .find(|opt| opt.category.as_deref() == Some("model") || opt.id == "model")
        .map(|opt| opt.current_value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(super) fn parse_plan_entries(entries: &Value) -> Vec<AiTodo> {
    entries
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let content = item["content"].as_str()?.trim();
                    if content.is_empty() {
                        return None;
                    }
                    let status = match item["status"].as_str().unwrap_or("pending") {
                        "in_progress" | "inProgress" | "running" => "in_progress",
                        "completed" | "done" => "completed",
                        _ => "pending",
                    };
                    Some(AiTodo {
                        id: None,
                        content: content.to_string(),
                        status: status.to_string(),
                        active_form: None, owner_agent: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn parse_available_commands(commands: &Value) -> Option<SlashCatalog> {
    let items = commands.as_array()?;
    let mut slash_commands = Vec::new();
    let mut descriptions = std::collections::BTreeMap::new();
    for item in items {
        let Some(name) = item["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let normalized = name.strip_prefix('/').unwrap_or(name).trim().to_string();
        if normalized.is_empty() {
            continue;
        }
        if !slash_commands.contains(&normalized) {
            slash_commands.push(normalized.clone());
        }
        if let Some(desc) = item["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            descriptions.entry(normalized).or_insert_with(|| desc.to_string());
        }
    }
    Some(SlashCatalog {
        skills: Vec::new(),
        slash_commands,
        terminal_slash_commands: Vec::new(),
        descriptions,
    })
}

pub(super) fn extract_content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    match content["type"].as_str().unwrap_or_default() {
        "text" => content["text"].as_str().unwrap_or_default().to_string(),
        "resource_link" => {
            let name = content["name"]
                .as_str()
                .or_else(|| content["uri"].as_str())
                .unwrap_or("resource");
            format!("[资源] {name}")
        }
        "resource" => content
            .pointer("/resource/text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        _ => content["text"].as_str().unwrap_or_default().to_string(),
    }
}

pub(super) fn format_tool_call_text(update: &Value) -> String {
    let title = update["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| update["kind"].as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("工具调用");
    let status = match update["status"].as_str().unwrap_or_default() {
        "pending" => "（等待中）",
        "in_progress" => "（执行中）",
        "completed" => "（已完成）",
        "failed" => "（失败）",
        _ => "",
    };
    let mut lines = vec![format!("{title}{status}")];
    if let Some(cmd) = update
        .pointer("/rawInput/command")
        .and_then(Value::as_str)
        .or_else(|| update.pointer("/rawInput/cmd").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
    {
        lines.push(format!("$ {cmd}"));
    }
    if let Some(locations) = update["locations"].as_array() {
        let paths: Vec<String> = locations
            .iter()
            .filter_map(|loc| {
                let path = loc["path"].as_str().filter(|p| !p.trim().is_empty())?;
                Some(match loc.get("line").and_then(Value::as_i64) {
                    Some(line) => format!("{path}:{line}"),
                    None => path.to_string(),
                })
            })
            .collect();
        if !paths.is_empty() {
            lines.push(format!("路径：{}", paths.join(", ")));
        }
    }
    let mut body_texts: Vec<String> = Vec::new();
    if let Some(contents) = update["content"].as_array() {
        for item in contents {
            match item["type"].as_str().unwrap_or_default() {
                "content" => {
                    let text = extract_content_text(&item["content"]);
                    if !text.trim().is_empty() {
                        body_texts.push(text);
                    }
                }
                "diff" => {
                    if let Some(path) = item["path"].as_str() {
                        body_texts.push(format!("修改文件：{path}"));
                    }
                }
                _ => {
                    let text = extract_content_text(item);
                    if !text.trim().is_empty() {
                        body_texts.push(text);
                    }
                }
            }
        }
    }
    if let Some(output) = update["rawOutput"].as_str().filter(|s| !s.trim().is_empty()) {
        // 同时包含结构化 content 与 rawOutput 时，rawOutput 若未覆盖则一并输出（旧逻辑只在无正文时展示）。
        if !body_texts.iter().any(|t| t.contains(output)) {
            body_texts.push(output.to_string());
        }
    } else if update["rawOutput"].is_object() || update["rawOutput"].is_array() {
        let rendered = update["rawOutput"].to_string();
        if !body_texts.iter().any(|t| t.contains(&rendered)) {
            body_texts.push(rendered.chars().take(8000).collect());
        }
    }
    lines.extend(body_texts);
    lines.join("\n")
}

/// 从 ACP `usage_update` 提取上下文已用量与总窗口（若提供）。
pub(super) fn parse_usage_update(update: &Value) -> (Option<u64>, Option<u64>) {
    let used = update["used"].as_u64();
    let size = update["size"].as_u64().filter(|n| *n > 0);
    (used, size)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SKIP_LABEL_FOR_TEST: &str = "（留空跳过）";

    #[test]
    fn parses_flat_config_options() {
        let payload = json!({
            "configOptions": [
                {
                    "id": "model",
                    "name": "Model",
                    "category": "model",
                    "currentValue": "gemini-4-neon",
                    "options": [
                        { "value": "gemini-4-neon", "name": "Gemini Neon" },
                        { "value": "gemini-4-carbon", "name": "Gemini Carbon" }
                    ]
                },
                {
                    "id": "mode",
                    "name": "Mode",
                    "category": "mode",
                    "currentValue": "default",
                    "options": [
                        { "value": "default", "name": "Default" },
                        { "value": "plan", "name": "Plan" }
                    ]
                }
            ]
        });
        let parsed = parse_config_options(&payload);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].options.len(), 2);
        assert_eq!(
            current_model_from_options(&parsed).as_deref(),
            Some("gemini-4-neon")
        );
    }

    #[test]
    fn ignores_legacy_modes_and_models_without_config_options() {
        // agy 1.6+ 始终返回 configOptions；仅有旧 models/modes 时不伪造选项。
        let payload = json!({
            "models": {
                "currentModelId": "gemini-4-neon-high",
                "availableModels": [{ "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon" }]
            },
            "modes": {
                "currentModeId": "default",
                "availableModes": [{ "id": "default", "name": "Default" }]
            }
        });
        assert!(parse_config_options(&payload).is_empty());
    }

    #[test]
    fn elicitation_create_maps_options_and_restores_const_values() {
        let req = AcpElicitationRequest::from_request(
            json!(77),
            &json!({
                "sessionId": "s-1",
                "mode": "form",
                "message": "选择部署环境",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "env": { "type": "string", "title": "环境", "oneOf": [
                            { "const": "staging-eu", "title": "欧洲预发" },
                            { "const": "prod-us", "title": "美东生产" }
                        ]},
                        "region": { "type": "string", "title": "可用区" }
                    },
                    "required": ["env"]
                }
            }),
        ).unwrap();
        assert_eq!(req.approval.method, ACP_ELICITATION_METHOD);
        assert_eq!(req.approval.details["questions"][0]["options"][0]["label"], "欧洲预发");
        // 第二题为非必填自由文本，带「留空跳过」选项；提交时选择跳过则不写入 content。
        let resp = req.response(&AnswerAiApproval {
            approval_id: req.approval.id.clone(),
            decision: "accept".into(),
            answers: json!({
                "field-0": { "answers": ["美东生产"] },
                "field-1": { "answers": [SKIP_LABEL_FOR_TEST] }
            }),
            feedback: None,
            mode_override: None,
        }).unwrap();
        assert_eq!(resp["id"], 77);
        assert_eq!(resp["result"]["action"], "accept");
        assert_eq!(resp["result"]["content"]["env"], "prod-us");
        assert!(resp["result"]["content"].get("region").is_none());

        let decline = req.response(&AnswerAiApproval {
            approval_id: req.approval.id.clone(),
            decision: "decline".into(),
            answers: json!({}),
            feedback: None,
            mode_override: None,
        }).unwrap();
        assert_eq!(decline["result"]["action"], "decline");
    }

    #[test]
    fn resume_and_close_requests_use_expected_wire_shape() {
        let resume = session_resume_request(9, "sess-1", "D:/work");
        assert_eq!(resume["method"], "session/resume");
        assert_eq!(resume["params"]["sessionId"], "sess-1");
        assert_eq!(resume["params"]["cwd"], "D:/work");
        let close = session_close_request(10, "sess-1");
        assert_eq!(close["method"], "session/close");
        assert_eq!(close["params"]["sessionId"], "sess-1");
        assert!(supports_resume_session(&json!({"agentCapabilities": {"sessionCapabilities": {"resume": {}}}})));
        assert!(!supports_resume_session(&json!({"agentCapabilities": {"loadSession": true}})));
    }

    #[test]
    fn permission_request_selects_allow_or_reject_option() {
        let req = AcpPermissionRequest::from_request(
            json!(42),
            &json!({
                "toolCall": {
                    "title": "Run tests",
                    "kind": "execute",
                    "rawInput": { "command": "cargo test" }
                },
                "options": [
                    { "optionId": "allow-1", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "deny-1", "name": "Reject once", "kind": "reject_once" }
                ]
            }),
        )
        .unwrap();
        assert_eq!(req.approval.method, ACP_PERMISSION_METHOD);
        let auto = req.auto_allow_response();
        assert_eq!(auto["result"]["outcome"]["optionId"], "allow-1");

        let declined = req.response(&AnswerAiApproval {
            approval_id: req.approval.id.clone(),
            decision: "decline".into(),
            answers: json!({}),
            feedback: None,
            mode_override: None,
        });
        assert_eq!(declined["result"]["outcome"]["optionId"], "deny-1");
    }

    #[test]
    fn parses_plan_and_available_commands() {
        let todos = parse_plan_entries(&json!([
            { "content": "Inspect code", "status": "completed" },
            { "content": "Implement ACP", "status": "in_progress" },
            { "content": "Run tests", "status": "pending" }
        ]));
        assert_eq!(todos.len(), 3);
        assert_eq!(todos[0].status, "completed");
        assert_eq!(todos[1].status, "in_progress");
        assert_eq!(todos[2].status, "pending");

        let catalog = parse_available_commands(&json!([
            { "name": "/review", "description": "Review diff" },
            { "name": "compact", "description": "Compact context" }
        ]))
        .unwrap();
        assert_eq!(catalog.slash_commands, vec!["review", "compact"]);
        assert_eq!(catalog.descriptions.get("review").map(String::as_str), Some("Review diff"));
        assert_eq!(catalog.descriptions.get("compact").map(String::as_str), Some("Compact context"));
    }
}
