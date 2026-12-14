use super::*;

// ---------------------------------------------------------------------------
// 纯解析逻辑（可测）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct IndexMessage {
    pub seq: i64,
    pub role: String,
    pub content: String,
    pub timestamp: Option<i64>,
}

#[derive(Debug, Default, PartialEq)]
pub struct TranscriptAnalysis {
    pub project_dir: String,
    pub title: Option<String>,
    pub first_prompt: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub message_count: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub model: Option<String>,
    pub messages: Vec<IndexMessage>,
}

pub(super) fn parse_timestamp(value: &Value) -> Option<i64> {
    let raw = value.as_str()?;
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|time| time.timestamp_millis())
}

/// 提取 content 中的纯文本（字符串 content 或 text 块拼接）
pub(super) fn extract_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    if let Some(blocks) = content.as_array() {
        let parts: Vec<&str> = blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect();
        return parts.join("\n");
    }
    String::new()
}

/// 提取 tool_result 内容（string 或 [{type:"text",...}] 块），拼接后截断
pub(super) fn extract_tool_results(content: &Value) -> String {
    let Some(blocks) = content.as_array() else {
        return String::new();
    };
    let mut parts: Vec<String> = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_result") {
            continue;
        }
        let body = block.get("content").map(extract_text).unwrap_or_default();
        let errored = block
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let text = if errored {
            format!("[错误] {}", body)
        } else {
            body
        };
        if !text.trim().is_empty() {
            parts.push(text);
        }
    }
    truncate_unicode(&parts.join("\n"), TOOL_RESULT_INDEX_LIMIT)
}

pub(super) fn has_tool_result(content: &Value) -> bool {
    content.as_array().is_some_and(|blocks| {
        blocks
            .iter()
            .any(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
    })
}

/// 工具入参摘要：优先文件路径/命令等关键字段，否则紧凑 JSON 截断
pub(super) fn compact_tool_input(input: &Value) -> String {
    for key in ["file_path", "path", "notebook_path", "command", "pattern", "query", "url"] {
        if let Some(text) = input.get(key).and_then(Value::as_str) {
            return truncate_unicode(text.trim(), TOOL_INPUT_SUMMARY_LIMIT);
        }
    }
    serde_json::to_string(input)
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(TOOL_INPUT_SUMMARY_LIMIT)
        .collect()
}

pub(super) fn tool_uses(message: &Value) -> Vec<(String, String, String)> {
    let mut result = Vec::new();
    let Some(blocks) = message.get("content").and_then(Value::as_array) else {
        return result;
    };
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_use") {
            continue;
        }
        let id = block
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let name = block
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_string();
        let summary = block
            .get("input")
            .map(compact_tool_input)
            .unwrap_or_default();
        result.push((id, name, summary));
    }
    result
}

pub(super) fn truncate_unicode(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut result: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    result.push('…');
    result
}

// ---------------------------------------------------------------------------
// Skill 展开识别（与实时链路 `ai_chat_service::expanded_skill` 同一口径）
// ---------------------------------------------------------------------------

/// Skill 展开正文的首行前缀：`Base directory for this skill: <技能目录>`。
pub(super) const SKILL_EXPANSION_PREFIX: &str = "Base directory for this skill:";

/// `parent_tool_use_id` 的 Skill 前缀：CLI 把斜杠命令展开成串并写入转录时带这个标记。
pub(super) const SKILL_PARENT_PREFIX: &str = "forked-command-";

/// 从命令展开文本里取 `<command-name>`：`/git-commit-helper` → `git-commit-helper`。
pub(super) fn command_name(text: &str) -> Option<String> {
    let name = tagged_text(text, "command-name")?;
    let name = name.trim_start_matches('/');
    (!name.is_empty()).then(|| name.to_string())
}

/// 本次 Skill 调用的名称：优先取同一回合里前一条斜杠命令，缺失时用技能目录名兜底。
pub(super) fn skill_name_before(lines: &[&str], line_index: usize, body: &str) -> String {
    // 只回看最近若干行：命令与展开紧邻，过远的 `<command-name>` 属于更早的回合。
    let start = line_index.saturating_sub(SKILL_LOOKBACK_LINES);
    for line in lines[start..line_index].iter().rev() {
        let Ok(value) = serde_json::from_str::<Value>(line) else { continue; };
        if value.get("type").and_then(Value::as_str) != Some("user") { continue; }
        if let Some(name) = command_name(&extract_text(&value.get("message").and_then(|m| m.get("content")).unwrap_or(&Value::Null))) {
            return name;
        }
    }
    skill_directory_name(body).unwrap_or_else(|| "skill".to_string())
}

/// 从展开正文首行取技能目录名（`Base directory for this skill: .../skills/git-commit-helper`）。
pub(super) fn skill_directory_name(body: &str) -> Option<String> {
    let first = body.lines().next()?.trim();
    let path = first.strip_prefix(SKILL_EXPANSION_PREFIX)?.trim();
    let name = path.rsplit(['/', '\\']).next()?.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// 判断一条 user 事件是否为 Skill 展开，是则返回（技能名、展开正文）。
///
/// 判定顺序与实时链路一致：`parent_tool_use_id` 的 `forked-command-` 前缀最可靠；
/// 转录里更常见的是 `isMeta: true` 且正文以「Base directory for this skill:」开头的
/// 注入消息。两者都不满足时不做猜测——普通提问的正文里也可能出现同样的句子。
pub(super) fn skill_expansion(value: &Value, text: &str) -> Option<(String, String)> {
    let flagged = value.get("parent_tool_use_id").and_then(Value::as_str)
        .and_then(|parent| parent.strip_prefix(SKILL_PARENT_PREFIX).map(str::to_string));
    if flagged.is_none() && value.get("isMeta").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    if !text.trim_start().starts_with(SKILL_EXPANSION_PREFIX) {
        return None;
    }
    Some((flagged.unwrap_or_default(), text.trim().to_string()))
}

/// 回看斜杠命令的行数上限。
pub(super) const SKILL_LOOKBACK_LINES: usize = 20;

/// 一行 transcript 是否属于回放要忽略的注入消息：`isMeta: true` 的 user 消息是 CLI
/// 写给模型的提示（Skill 展开、Stop hook 条件、系统提醒等），不是用户发出的内容。
/// Skill 展开由 `skill_expansion` 另行处理成可展开条目，其余注入内容整条丢弃——
/// 否则恢复历史会话时它们会被当成用户提问显示出来。
pub(super) fn is_injected_user(value: &Value) -> bool {
    value.get("type").and_then(Value::as_str) == Some("user")
        && value.get("isMeta").and_then(Value::as_bool) == Some(true)
}

/// 解析整份 transcript 文本，产出索引摘要与消息列表。
/// 无法解析的行直接跳过（内部格式会演化）。
pub fn analyze_transcript(content: &str) -> TranscriptAnalysis {
    let mut analysis = TranscriptAnalysis::default();
    let mut summary_title: Option<String> = None;
    let mut ai_title: Option<String> = None;
    let mut renamed_title: Option<String> = None;
    let mut first_prompt_plain: Option<String> = None;
    let mut first_prompt_sidechain: Option<String> = None;

    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match value.get("type").and_then(Value::as_str) {
            // 官方 /resume 列表的标题来源：改名条目 > AI 摘要标题，都取文件里最后一条。
            // summary 是旧版格式，现网 transcript 已不再写，仅作兜底保留。
            Some("summary") => summary_title = field_text(&value, "summary").or(summary_title),
            Some("ai-title") => ai_title = field_text(&value, "aiTitle").or(ai_title),
            Some("custom-title") => {
                renamed_title = field_text(&value, "customTitle").or(renamed_title);
            }
            Some(kind @ ("user" | "assistant")) => {
                let Some(message) = value.get("message") else {
                    continue;
                };
                if analysis.project_dir.is_empty() {
                    if let Some(cwd) = value.get("cwd").and_then(Value::as_str) {
                        analysis.project_dir = cwd.to_string();
                    }
                }
                let timestamp = value.get("timestamp").and_then(parse_timestamp);
                if let Some(ts) = timestamp {
                    analysis.started_at = Some(analysis.started_at.map_or(ts, |start| start.min(ts)));
                    analysis.updated_at = Some(analysis.updated_at.map_or(ts, |end| end.max(ts)));
                }
                let is_sidechain = value
                    .get("isSidechain")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let seq = analysis.message_count;
                analysis.message_count += 1;

                let content = message.get("content").unwrap_or(&Value::Null);
                if kind == "user" {
                    if has_tool_result(content) {
                        let text = extract_tool_results(content);
                        if !text.trim().is_empty() {
                            analysis.messages.push(IndexMessage {
                                seq,
                                role: "tool".to_string(),
                                content: text,
                                timestamp,
                            });
                        }
                    } else if is_injected_user(&value) {
                        // isMeta 注入消息（Skill 展开、hook 提示等）不是用户的提问：
                        // 既不进索引正文，也不参与首条提问标题的推导。
                    } else {
                        let text = extract_text(content);
                        if !text.trim().is_empty() {
                            if is_sidechain {
                                if first_prompt_sidechain.is_none() {
                                    first_prompt_sidechain = Some(text.clone());
                                }
                            } else if first_prompt_plain.is_none() {
                                first_prompt_plain = Some(text.clone());
                            }
                            analysis.messages.push(IndexMessage {
                                seq,
                                role: "user".to_string(),
                                content: text,
                                timestamp,
                            });
                        }
                    }
                } else {
                    if let Some(model) = message.get("model").and_then(Value::as_str) {
                        if !model.is_empty() {
                            analysis.model = Some(model.to_string());
                        }
                    }
                    if let Some(usage) = message.get("usage") {
                        analysis.input_tokens += usage
                            .get("input_tokens")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        analysis.output_tokens += usage
                            .get("output_tokens")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                    }
                    let mut text = extract_text(content);
                    for (_id, name, summary) in tool_uses(message) {
                        text.push_str(&format!("\n[tool] {} {}", name, summary));
                    }
                    let text = text.trim().to_string();
                    if !text.is_empty() {
                        analysis.messages.push(IndexMessage {
                            seq,
                            role: "assistant".to_string(),
                            content: text,
                            timestamp,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    analysis.title = renamed_title.or(ai_title).or(summary_title);
    analysis.first_prompt = first_prompt_plain.or(first_prompt_sidechain);
    analysis
}

/// 取条目上的单个标题字段，空白视为无值。
pub(super) fn field_text(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// 回放消息（role: user / assistant / tool），seq 与索引消息保持一致
pub fn parse_replay_messages(content: &str) -> Vec<ClaudeReplayMessage> {
    // 预扫 tool_use_id → 工具名，供 tool_result 行回填
    let mut tool_names: HashMap<String, String> = HashMap::new();
    for line in content.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        if let Some(message) = value.get("message") {
            for (id, name, _summary) in tool_uses(message) {
                if !id.is_empty() {
                    tool_names.insert(id, name);
                }
            }
        }
    }

    let mut messages = Vec::new();
    let mut seq = 0_i64;
    // 保留原始行切片：Skill 展开要回看同一回合的斜杠命令来取名。
    let lines: Vec<&str> = content.lines().map(str::trim).collect();
    for (line_index, line) in lines.iter().copied().enumerate() {
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(kind) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        if kind != "user" && kind != "assistant" {
            continue;
        }
        let Some(message) = value.get("message") else {
            continue;
        };
        let timestamp = value.get("timestamp").and_then(parse_timestamp);
        let content = message.get("content").unwrap_or(&Value::Null);
        let current = seq;
        seq += 1;

        if kind == "user" {
            // Skill 展开：标记成 skill 条目，前端渲染为可展开卡片而不是用户气泡。
            if let Some((flagged, text)) = skill_expansion(&value, &extract_text(content)) {
                let name = if flagged.is_empty() {
                    skill_name_before(&lines, line_index, &text)
                } else { flagged };
                messages.push(ClaudeReplayMessage {
                    seq: current,
                    role: "user".to_string(),
                    timestamp,
                    text,
                    tools: Vec::new(),
                    tool_name: None,
                    skill_name: Some(name),
                });
                continue;
            }
            // isMeta 注入消息（Stop hook 条件、系统提醒等）不是用户发出的内容，整条丢弃。
            if is_injected_user(&value) {
                continue;
            }
            if has_tool_result(content) {
                let Some(blocks) = content.as_array() else {
                    continue;
                };
                let mut names: Vec<String> = Vec::new();
                let mut parts: Vec<String> = Vec::new();
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                        continue;
                    }
                    if let Some(id) = block.get("tool_use_id").and_then(Value::as_str) {
                        if let Some(name) = tool_names.get(id) {
                            if !names.contains(name) {
                                names.push(name.clone());
                            }
                        }
                    }
                    let body = block.get("content").map(extract_text).unwrap_or_default();
                    let errored = block
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let text = if errored {
                        format!("[错误] {}", body)
                    } else {
                        body
                    };
                    if !text.trim().is_empty() {
                        parts.push(text);
                    }
                }
                let text = truncate_unicode(&parts.join("\n\n"), TOOL_RESULT_DISPLAY_LIMIT);
                if text.trim().is_empty() {
                    continue;
                }
                messages.push(ClaudeReplayMessage {
                    seq: current,
                    role: "tool".to_string(),
                    timestamp,
                    text,
                    tools: Vec::new(),
                    tool_name: if names.is_empty() {
                        None
                    } else {
                        Some(names.join("、"))
                    },
                    skill_name: None,
                });
            } else {
                let text = extract_text(content);
                if text.trim().is_empty() {
                    continue;
                }
                messages.push(ClaudeReplayMessage {
                    seq: current,
                    role: "user".to_string(),
                    timestamp,
                    text,
                    tools: Vec::new(),
                    tool_name: None,
                    skill_name: None,
                });
            }
        } else {
            let text = extract_text(content);
            let tools = tool_uses(message)
                .into_iter()
                .map(|(_id, name, summary)| ClaudeReplayTool { name, summary })
                .collect::<Vec<_>>();
            if text.trim().is_empty() && tools.is_empty() {
                continue;
            }
            messages.push(ClaudeReplayMessage {
                seq: current,
                role: "assistant".to_string(),
                timestamp,
                text,
                tools,
                tool_name: None,
                skill_name: None,
            });
        }
    }
    messages
}

/// 显示标题：本应用内改名 > 官方会话标题（transcript 里的改名 / AI 摘要）>
/// 斜杠命令参数 > 首条提问 > 会话 ID
pub fn display_title(
    custom_title: Option<&str>,
    title: Option<&str>,
    first_prompt: Option<&str>,
    session_id: &str,
) -> String {
    let command = first_prompt.and_then(command_title);
    for candidate in [custom_title, title, command.as_deref(), first_prompt] {
        if let Some(text) = candidate.map(str::trim).filter(|text| !text.is_empty()) {
            return truncate_unicode(text, TITLE_FALLBACK_LIMIT);
        }
    }
    session_id.to_string()
}

/// 斜杠命令（`/name args`）在 transcript 里存成 `<command-*>` 标签块，整坨当标题没法读，
/// 取命令参数当标题；参数为空时退回命令名。
pub(super) fn command_title(text: &str) -> Option<String> {
    if !text.contains("<command-message>") {
        return None;
    }
    ["command-args", "command-name"]
        .into_iter()
        .find_map(|tag| tagged_text(text, tag))
}

/// 取 `<tag>…</tag>` 之间的文本，内部换行与连续空白压成单个空格（标题是单行展示的）。
pub(super) fn tagged_text(text: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    let value = text[start..end].split_whitespace().collect::<Vec<_>>().join(" ");
    (!value.is_empty()).then_some(value)
}

/// Markdown 导出渲染
pub fn render_markdown(
    title: &str,
    project_dir: &str,
    model: Option<&str>,
    message_count: usize,
    messages: &[ClaudeReplayMessage],
) -> String {
    render_markdown_for_assistant(title, project_dir, model, message_count, messages, "Claude")
}

pub(crate) fn render_markdown_for_assistant(
    title: &str,
    project_dir: &str,
    model: Option<&str>,
    message_count: usize,
    messages: &[ClaudeReplayMessage],
    assistant: &str,
) -> String {
    let mut out = String::new();
    out.push_str(&format!("# {}\n\n", title));
    if !project_dir.is_empty() {
        out.push_str(&format!("- 项目: `{}`\n", project_dir));
    }
    if let Some(model) = model {
        out.push_str(&format!("- 模型: {}\n", model));
    }
    out.push_str(&format!("- 消息数: {}\n", message_count));
    out.push_str("\n---\n\n");
    for message in messages {
        let (role_label, time) = match message.role.as_str() {
            "user" => ("你", message.timestamp),
            "assistant" => (assistant, message.timestamp),
            "system" => ("系统摘要", message.timestamp),
            _ => ("工具结果", message.timestamp),
        };
        out.push_str(&format!("## {}", role_label));
        if let Some(ts) = time {
            if let Some(text) = format_timestamp(ts) {
                out.push_str(&format!(" · {}", text));
            }
        }
        if let Some(name) = &message.tool_name {
            out.push_str(&format!(" · {}", name));
        }
        out.push_str("\n\n");
        if !message.text.is_empty() {
            out.push_str(message.text.trim());
            out.push_str("\n\n");
        }
        for tool in &message.tools {
            out.push_str(&format!("- `{}` {}\n", tool.name, tool.summary));
        }
        if !message.tools.is_empty() {
            out.push('\n');
        }
    }
    out
}

pub(super) fn format_timestamp(millis: i64) -> Option<String> {
    let time = chrono::DateTime::from_timestamp_millis(millis)?;
    Some(time.format("%Y-%m-%d %H:%M:%S").to_string())
}

