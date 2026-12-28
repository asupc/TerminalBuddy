//! 本机 Loopback 多引擎编排 MCP 服务：Grant 注册表、权限不升级校验、
//! 精简 JSON-RPC 2.0 协议分发与 6 个 `tb_*` 工具实现。
//! 仅绑定 `127.0.0.1`；每次请求必须携带会话级 `Authorization: Bearer <token>`。

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::sync::atomic::{AtomicU16, Ordering};
use uuid::Uuid;

use crate::models::ai_chat::AiCatalog;

pub const MCP_ROUTE_PATH: &str = "/mcp/orchestrator";
pub const MCP_SERVER_NAME: &str = "tb-orchestrator";
pub const MAX_DELEGATION_DEPTH: u32 = 2;
pub const WAKE_INLINE_MAX_BYTES: usize = 16_000;

/// 精简编排指令模板（< 1,800 UTF-8 字节，远低于 Codex developer_instructions 上限）。
pub const TB_ORCHESTRATION_INSTRUCTIONS: &str = "你是多引擎编排主控。普通单引擎编码无需编排工具；同引擎轻量探索用原生子代理。\n用户用 agent:<引擎>(/<模型>)? 或点名 Claude / Codex / Antigravity 执行阶段任务时：\n1. 每次派发前先调 tb_capabilities，严格遵守 requestedTargets 中用户固定的引擎、供应商、模型和思考强度，禁止替换；未指定时按可用目录选择。\n2. 调 tb_delegate_task 派发，task 须自包含（子会话不继承父历史，写清目标、方案、涉及文件与验收标准），默认 mode=\"async\"。\n3. 严禁轮询 tb_task_status 或 sleep 等待；按返回 next 直接结束本回合，子任务完成后系统会自动唤醒本会话。\n4. 审核用 role=\"review\" 新建任务；让原实施子会话返工用 tb_session_send 向 childSessionId 续发。\n5. 若你已是委托子会话，专注完成当前任务，不得再次派发子任务（深度限制会自动拦截）。";

static MCP_PORT: AtomicU16 = AtomicU16::new(0);

pub fn set_orchestrator_mcp_port(port: u16) {
    MCP_PORT.store(port, Ordering::Release);
}

pub fn orchestrator_mcp_port() -> Option<u16> {
    let port = MCP_PORT.load(Ordering::Acquire);
    if port == 0 { None } else { Some(port) }
}

pub fn orchestrator_mcp_url() -> Option<String> {
    orchestrator_mcp_port().map(|port| format!("http://127.0.0.1:{port}{MCP_ROUTE_PATH}"))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpSessionGrant {
    pub token: String,
    pub session_id: String,
    pub owner: String,
    pub project_path: String,
    pub depth: u32,
}

fn grants() -> &'static Mutex<HashMap<String, McpSessionGrant>> {
    static GRANTS: OnceLock<Mutex<HashMap<String, McpSessionGrant>>> = OnceLock::new();
    GRANTS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn new_grant_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// 注册会话 Grant 并返回 RAII guard：worker 退出（含异常/强停）时自动注销 Token。
pub fn register_session_grant(session_id: &str, owner: &str, project_path: &str, depth: u32) -> McpGrantGuard {
    let token = new_grant_token();
    let grant = McpSessionGrant {
        token: token.clone(),
        session_id: session_id.to_string(),
        owner: owner.to_string(),
        project_path: crate::services::PathService::normalize_child_process_path_str(project_path),
        depth,
    };
    if let Ok(mut map) = grants().lock() {
        map.insert(token.clone(), grant);
    }
    McpGrantGuard { token }
}

pub fn revoke_session_grant(token: &str) {
    if let Ok(mut map) = grants().lock() {
        map.remove(token);
    }
}

pub fn lookup_session_grant(token: &str) -> Option<McpSessionGrant> {
    grants().lock().ok()?.get(token).cloned()
}

/// 计算会话的委托嵌套深度：非委托会话为 0，每层父委托 +1。
pub fn session_depth_for(owner: &str, delegated_parent_id: Option<&str>) -> u32 {
    let mut depth = 0u32;
    let mut cursor = delegated_parent_id.map(str::to_string);
    while let Some(parent_id) = cursor {
        if depth >= MAX_DELEGATION_DEPTH + 4 { return depth; }
        depth += 1;
        cursor = crate::services::ai_chat_service::delegated_parent_id_of(&parent_id, owner).ok().flatten();
    }
    depth
}

pub struct McpGrantGuard {
    token: String,
}

impl McpGrantGuard {
    pub fn token(&self) -> &str { &self.token }
}

impl Drop for McpGrantGuard {
    fn drop(&mut self) {
        revoke_session_grant(&self.token);
    }
}

pub fn permission_rank(mode: Option<&str>) -> u8 {
    match mode {
        Some("bypassPermissions") => 3,
        Some("auto") => 2,
        Some("acceptEdits") => 1,
        _ => 0,
    }
}

/// 权限单调不升级硬校验：Plan 父会话拒绝实施任务；子权限不得超过父权限。
/// 返回子会话应继承的 `permission_mode`。
pub fn assert_non_escalating(
    parent_plan_mode: bool,
    parent_permission_mode: Option<&str>,
    role: Option<&str>,
    requested_permission_mode: Option<&str>,
) -> Result<Option<String>, String> {
    if parent_plan_mode && role == Some("implementation") {
        return Err("当前父会话处于 Plan 只读规划模式，无法派发实施类写入任务；请先请用户确认计划并退出 Plan 模式后再派发。".into());
    }
    let parent_rank = permission_rank(parent_permission_mode);
    if let Some(req) = requested_permission_mode.map(str::trim).filter(|s| !s.is_empty()) {
        if !matches!(req, "default" | "acceptEdits" | "auto" | "bypassPermissions") {
            return Err(format!("不支持的子任务权限模式：{req}（仅允许 default / acceptEdits / auto / bypassPermissions）"));
        }
        if permission_rank(Some(req)) > parent_rank {
            return Err(format!("子任务权限模式 {req} 高于父会话权限，已拒绝提权派发"));
        }
        let capped = match permission_rank(Some(req)).min(parent_rank) {
            3 => "bypassPermissions",
            2 => "auto",
            1 => "acceptEdits",
            _ => "default",
        };
        return Ok(Some(capped.to_string()));
    }
    Ok(parent_permission_mode.map(str::to_string))
}

fn sha256_hex16(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    hex::encode(&digest[..8])
}

pub fn tb_instructions_signature() -> String {
    sha256_hex16(TB_ORCHESTRATION_INSTRUCTIONS)
}

/// Antigravity 首轮 prompt 信封：`<user_request>` 必须前置（agy 压缩只保留开头），末尾带签名供剥离。
pub fn wrap_acp_prompt_envelope(prompt: &str) -> String {
    format!(
        "<user_request>\n{prompt}\n</user_request>\n\n<tb_orchestration_instructions>\n{}\n\n[TB {}]\n</tb_orchestration_instructions>",
        TB_ORCHESTRATION_INSTRUCTIONS,
        tb_instructions_signature(),
    )
}

/// 仅当尾部签名与当前指令指纹匹配时才剥离信封，绝不误伤用户手写的相似标签。
pub fn strip_tb_prompt_envelope(text: &str) -> String {
    let trailer_marker = "\n\n<tb_orchestration_instructions>\n";
    let Some(trailer_idx) = text.rfind(trailer_marker) else { return text.to_string() };
    let head = &text[..trailer_idx];
    let trailer = &text[trailer_idx + trailer_marker.len()..];
    let Some(user_inner) = head.strip_prefix("<user_request>\n").and_then(|s| s.strip_suffix("\n</user_request>")) else {
        return text.to_string();
    };
    let expected_suffix = format!("\n\n[TB {}]\n</tb_orchestration_instructions>", tb_instructions_signature());
    if trailer == TB_ORCHESTRATION_INSTRUCTIONS || trailer.ends_with(&expected_suffix) && trailer.starts_with(TB_ORCHESTRATION_INSTRUCTIONS) {
        user_inner.to_string()
    } else {
        text.to_string()
    }
}

pub fn acp_orchestrator_mcp_server(token: &str) -> Option<Value> {
    let url = orchestrator_mcp_url()?;
    Some(json!({
        "type": "http",
        "name": MCP_SERVER_NAME,
        "url": url,
        "headers": [{ "name": "Authorization", "value": format!("Bearer {token}") }],
    }))
}

/// 6 个工具的精简 JSON Schema（硬约束：序列化总字节 < 5,000）。
pub fn tools_list_value() -> Value {
    let role_enum = json!(["implementation", "research", "review", "design", "test", "general"]);
    let agent_enum = json!(["claude", "codex", "antigravity"]);
    json!({
        "tools": [
            {
                "name": "tb_capabilities",
                "description": "列出可用的引擎供应商与模型（不含密钥）",
                "inputSchema": { "type": "object", "properties": { "search": { "type": "string" } } }
            },
            {
                "name": "tb_delegate_task",
                "description": "派发独立子会话给指定引擎执行自包含任务",
                "inputSchema": {
                    "type": "object",
                    "required": ["task", "target"],
                    "properties": {
                        "task": { "type": "string" },
                        "target": {
                            "type": "object",
                            "required": ["agent"],
                            "properties": {
                                "agent": { "type": "string", "enum": agent_enum },
                                "providerId": { "type": "string" },
                                "model": { "type": "string" },
                                "reasoningEffort": { "type": "string" }
                            }
                        },
                        "title": { "type": "string" },
                        "role": { "type": "string", "enum": role_enum },
                        "isolation": { "type": "string", "enum": ["shared", "worktree"] },
                        "mode": { "type": "string", "enum": ["async", "wait"] },
                        "timeoutMs": { "type": "number" },
                        "clientRequestId": { "type": "string" },
                        "permissionMode": { "type": "string", "enum": ["default", "acceptEdits", "auto", "bypassPermissions"] }
                    }
                }
            },
            {
                "name": "tb_task_status",
                "description": "查询委托子任务状态与摘要",
                "inputSchema": { "type": "object", "required": ["taskId"], "properties": { "taskId": { "type": "string" } } }
            },
            {
                "name": "tb_task_cancel",
                "description": "停止委托子任务并级联停止其子任务",
                "inputSchema": {
                    "type": "object",
                    "required": ["taskId"],
                    "properties": { "taskId": { "type": "string" }, "reason": { "type": "string" } }
                }
            },
            {
                "name": "tb_session_read",
                "description": "读取同项目或同谱系会话的消息摘要",
                "inputSchema": {
                    "type": "object",
                    "required": ["sessionId"],
                    "properties": {
                        "sessionId": { "type": "string" },
                        "offset": { "type": "number" },
                        "limit": { "type": "number" }
                    }
                }
            },
            {
                "name": "tb_session_send",
                "description": "向本父会话名下的委托子会话发送续跑指令",
                "inputSchema": {
                    "type": "object",
                    "required": ["sessionId", "text"],
                    "properties": { "sessionId": { "type": "string" }, "text": { "type": "string" } }
                }
            }
        ]
    })
}

pub fn build_tools_call_result(payload: &Value, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": serde_json::to_string(payload).unwrap_or_else(|_| "{}".into()) }],
        "isError": is_error,
    })
}

/// 鉴权：校验 `Authorization: Bearer <token>`，失败返回 401。
pub fn authenticate_bearer_header(value: Option<&str>) -> Result<McpSessionGrant, u16> {
    let raw = value.ok_or(401u16)?;
    let token = raw.strip_prefix("Bearer ").or_else(|| raw.strip_prefix("bearer ")).ok_or(401u16)?.trim();
    if token.is_empty() { return Err(401); }
    lookup_session_grant(token).ok_or(401)
}

/// 处理 JSON-RPC 方法（不含 Bearer 校验；通知类返回 None 表示 HTTP 202 空体）。
pub fn handle_rpc_request(grant: &McpSessionGrant, request: &Value, id_override: Option<Value>) -> Option<Value> {
    let method = request["method"].as_str().unwrap_or("");
    if method.starts_with("notifications/") || (request.get("id").is_none() && id_override.is_none()) {
        return None;
    }
    let id = id_override.unwrap_or_else(|| request["id"].clone());
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "terminal-buddy-orchestrator", "version": env!("CARGO_PKG_VERSION") }
        }),
        "ping" => json!({}),
        "tools/list" => tools_list_value(),
        "tools/call" => {
            let params = &request["params"];
            let name = params["name"].as_str().unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let (payload, is_error) = execute_tool(grant, name, &args);
            build_tools_call_result(&payload, is_error)
        }
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("method not found: {method}") }
            }));
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn ok_tool(payload: Value) -> (Value, bool) { (payload, false) }
fn err_tool(code: &str, message: impl Into<String>) -> (Value, bool) {
    (json!({ "error": code, "message": message.into() }), true)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars { return text.to_string(); }
    format!("{}…", text.chars().take(max_chars).collect::<String>())
}

/// 执行 6 个工具之一。由 axum handler 在 `tokio::task::spawn_blocking` 中调用。
pub fn execute_tool(grant: &McpSessionGrant, name: &str, args: &Value) -> (Value, bool) {
    match name {
        "tb_capabilities" => {
            let search = args["search"].as_str().unwrap_or("").trim().to_lowercase();
            let cat: AiCatalog = match crate::services::ai_catalog_service::catalog() {
                Ok(cat) => cat,
                Err(e) => return err_tool("catalog_unavailable", e),
            };
            let providers: Vec<Value> = cat.providers.iter()
                .filter(|p| search.is_empty() || p.agent.to_lowercase().contains(&search) || p.name.to_lowercase().contains(&search) || p.id.to_lowercase().contains(&search))
                .map(|p| {
                    let mut models: Vec<Value> = p.models.iter().map(|m| json!({ "id": m.id, "label": m.label })).collect();
                    for m in &p.model_variants {
                        if !models.iter().any(|item| item["id"] == m.id) {
                            models.push(json!({ "id": m.id, "label": m.label }));
                        }
                    }
                    json!({
                        "agent": p.agent, "providerId": p.id, "name": p.name, "isDefault": p.is_default, "models": models,
                    })
                })
                .collect();
            ok_tool(json!({ "providers": providers, "requestedTargets": crate::services::ai_chat_service::requested_agent_selections(&grant.session_id, &grant.owner).unwrap_or_default() }))
        }
        "tb_delegate_task" => handle_delegate_task(grant, args),
        "tb_task_status" => {
            let task_id = args["taskId"].as_str().unwrap_or("").trim();
            if task_id.is_empty() { return err_tool("invalid_argument", "taskId 不能为空"); }
            match crate::services::ai_chat_service::find_delegated_child_by_task(&grant.session_id, task_id, &grant.owner) {
                Ok(Some(child_id)) => match crate::services::ai_chat_service::delegated_child_snapshot(&child_id, &grant.owner) {
                    Ok(snap) => {
                        if is_terminal_child_status(&snap.status) {
                            let _ = crate::services::ai_chat_service::delegate_ack_result(&child_id, &grant.owner, false);
                        }
                        let next = if is_terminal_child_status(&snap.status) {
                            "子任务已结束，无需再次轮询。"
                        } else {
                            "子任务仍在运行，完成后将自动唤醒本会话，请勿反复轮询。"
                        };
                        ok_tool(json!({
                            "taskId": task_id,
                            "childSessionId": child_id,
                            "status": snap.status,
                            "summary": snap.summary.map(|s| truncate_chars(&s, 2_200)),
                            "hasPendingApproval": snap.has_pending_approval,
                            "next": next,
                        }))
                    }
                    Err(e) => err_tool("child_unavailable", e),
                },
                Ok(None) => err_tool("task_not_found", "未找到该委托子任务"),
                Err(e) => err_tool("task_lookup_failed", e),
            }
        }
        "tb_task_cancel" => {
            let task_id = args["taskId"].as_str().unwrap_or("").trim();
            if task_id.is_empty() { return err_tool("invalid_argument", "taskId 不能为空"); }
            match crate::services::ai_chat_service::find_delegated_child_by_task(&grant.session_id, task_id, &grant.owner) {
                Ok(Some(child_id)) => {
                    let _ = crate::services::ai_chat_service::delegate_ack_result(&child_id, &grant.owner, false);
                    match crate::services::ai_chat_service::cancel_delegated_cascade(&child_id, &grant.owner) {
                        Ok(()) => ok_tool(json!({ "taskId": task_id, "status": "stopped" })),
                        Err(e) => err_tool("cancel_failed", e),
                    }
                }
                Ok(None) => err_tool("task_not_found", "未找到该委托子任务"),
                Err(e) => err_tool("task_lookup_failed", e),
            }
        }
        "tb_session_read" => handle_session_read(grant, args),
        "tb_session_send" => handle_session_send(grant, args),
        _ => err_tool("unknown_tool", format!("未知编排工具：{name}")),
    }
}

fn is_terminal_child_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "stopped" | "idle" | "error" | "interrupted" | "forceStopped")
}

fn handle_delegate_task(grant: &McpSessionGrant, args: &Value) -> (Value, bool) {
    if grant.depth >= MAX_DELEGATION_DEPTH {
        return err_tool("delegation_depth_exceeded", format!("委托嵌套深度已达上限（{}），禁止继续派发子任务", MAX_DELEGATION_DEPTH));
    }
    let task = args["task"].as_str().unwrap_or("").trim();
    if task.is_empty() { return err_tool("invalid_argument", "task 不能为空"); }
    let target = &args["target"];
    let Some(agent) = target["agent"].as_str().map(str::trim).and_then(|s| {
        let lower = s.to_ascii_lowercase();
        if matches!(lower.as_str(), "claude" | "codex" | "antigravity") { Some(lower) } else { None }
    }) else {
        return err_tool("invalid_argument", "target.agent 必须是 claude / codex / antigravity");
    };
    let role = args["role"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("general").to_string();
    let role = match role.as_str() {
        "implementation" | "research" | "review" | "design" | "test" | "general" => role,
        _ => "general".into(),
    };
    let isolation = args["isolation"].as_str().unwrap_or("shared");
    let mode = match args["mode"].as_str().unwrap_or("async") {
        "wait" => "wait",
        _ => "async",
    };
    let requested = match crate::services::ai_chat_service::requested_agent_selections(&grant.session_id, &grant.owner) {
        Ok(items) => items, Err(e) => return err_tool("session_unavailable", e),
    };
    let (provider_id, model, bound_effort) = match crate::services::ai_chat_service::enforce_agent_selection(
        &requested, &agent, target["providerId"].as_str().unwrap_or(""), target["model"].as_str().unwrap_or(""), target["reasoningEffort"].as_str(),
    ) { Ok(value) => value, Err(e) => return err_tool("target_selection_mismatch", e) };
    let permission_mode = args["permissionMode"].as_str();

    let parent = match crate::services::ai_chat_service::delegated_session_core(&grant.session_id, &grant.owner) {
        Ok(p) => p,
        Err(e) => return err_tool("parent_unavailable", e),
    };
    let requested_perm = match assert_non_escalating(parent.plan_mode, parent.permission_mode.as_deref(), Some(&role), permission_mode) {
        Ok(p) => p,
        Err(e) => return err_tool("permission_escalation_forbidden", e),
    };
    let (resolved_provider_id, resolved_model) = match crate::services::ai_chat_service::resolve_handoff_selection(
        &agent, &provider_id, &model, None,
    ) {
        Ok((pid, model_opt, _)) => {
            let canonical = crate::services::ai_catalog_service::selection(&agent, Some(&pid), model_opt.as_deref())
                .ok()
                .flatten()
                .map(|(id, _)| id)
                .unwrap_or(pid);
            (canonical, model_opt)
        }
        Err(e) => return err_tool("target_unavailable", e),
    };
    let client_request_id = args["clientRequestId"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    // 幂等命中必须先于并发限流判断：超时重试同一 clientRequestId 应返回已有子任务，而非误报限流。
    if let Some(crid) = client_request_id.as_deref() {
        if let Some((task_id, child_id)) = crate::services::ai_chat_service::find_delegated_child_by_client_request_id(&grant.session_id, crid, &grant.owner) {
            if let Ok(snap) = crate::services::ai_chat_service::delegated_child_snapshot(&child_id, &grant.owner) {
                return ok_tool(json!({
                    "taskId": task_id, "childSessionId": child_id, "status": snap.status,
                    "hasPendingApproval": snap.has_pending_approval, "deduplicated": true,
                    "next": "已存在相同 clientRequestId 的子任务，未重复创建。",
                }));
            }
        }
    }

    // 账号级并发限流保护（默认每个供应商最多 3 个同时运行的委托子会话），在 create_lock 内原子校验。
    let max_concurrency: usize = std::env::var("TERMINAL_BUDDY_DELEGATE_MAX_CONCURRENCY")
        .ok().and_then(|v| v.parse().ok()).filter(|n| *n >= 1).unwrap_or(3);
    let effort = bound_effort.filter(|s| !s.trim().is_empty());

    let created = match crate::services::ai_chat_service::create_delegated_child(
        &grant.owner,
        &grant.session_id,
        crate::services::ai_chat_service::DelegatedChildCreate {
            task: task.to_string(),
            title: args["title"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            agent,
            provider_id: Some(resolved_provider_id),
            model: resolved_model,
            reasoning_effort: effort,
            role: role.clone(),
            wake_mode: mode.to_string(),
            permission_mode: requested_perm,
            use_worktree: isolation == "worktree",
            client_request_id,
            max_concurrency: Some(max_concurrency),
        },
    ) {
        Ok(v) => v,
        Err(e) if e.starts_with("CONCURRENCY_LIMIT:") => {
            return err_tool("delegation_concurrency_limit", e.trim_start_matches("CONCURRENCY_LIMIT:").to_string());
        }
        Err(e) => return err_tool("delegate_create_failed", e),
    };
    let (task_id, child_id) = (created.0, created.1);
    if created.2 {
        // 幂等命中已有子任务：直接返回现状，不重复拉起回合。
        if let Ok(snap) = crate::services::ai_chat_service::delegated_child_snapshot(&child_id, &grant.owner) {
            return ok_tool(json!({
                "taskId": task_id, "childSessionId": child_id, "status": snap.status,
                "hasPendingApproval": snap.has_pending_approval, "deduplicated": true,
                "next": "已存在相同 clientRequestId 的子任务，未重复创建。",
            }));
        }
    }

    if mode == "async" {
        return ok_tool(json!({
            "taskId": task_id,
            "childSessionId": child_id,
            "status": "running",
            "hasPendingApproval": false,
            "next": "子任务完成后将自动唤醒本会话，请勿轮询，结束当前回合即可。",
        }));
    }

    // mode = "wait"：最多等 min(timeoutMs, 45_000) ms；超时或遇审批则升级为 async。
    let timeout_ms = args["timeoutMs"].as_u64().unwrap_or(30_000).min(45_000);
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        if let Ok(snap) = crate::services::ai_chat_service::delegated_child_snapshot(&child_id, &grant.owner) {
            if snap.status == "completed" || snap.status == "failed" || snap.status == "stopped" {
                let _ = crate::services::ai_chat_service::delegate_ack_result(&child_id, &grant.owner, false);
                return ok_tool(json!({
                    "taskId": task_id,
                    "childSessionId": child_id,
                    "status": snap.status,
                    "summary": snap.summary.map(|s| truncate_chars(&s, 1_800)),
                    "hasPendingApproval": false,
                    "next": "子任务已直接返回结果，不会再触发重复唤醒。",
                }));
            }
            if snap.has_pending_approval {
                let _ = crate::services::ai_chat_service::delegate_upgrade_wake_async(&child_id, &grant.owner);
                return ok_tool(json!({
                    "taskId": task_id,
                    "childSessionId": child_id,
                    "status": snap.status,
                    "hasPendingApproval": true,
                    "next": "子任务正在等待审批，已升级为异步唤醒；用户批准并完成或结束后将自动唤醒本会话，请勿轮询。",
                }));
            }
        }
        if std::time::Instant::now() >= deadline { break; }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let _ = crate::services::ai_chat_service::delegate_upgrade_wake_async(&child_id, &grant.owner);
    let status = crate::services::ai_chat_service::delegated_child_snapshot(&child_id, &grant.owner)
        .map(|s| s.status).unwrap_or_else(|_| "running".into());
    ok_tool(json!({
        "taskId": task_id,
        "childSessionId": child_id,
        "status": status,
        "hasPendingApproval": false,
        "next": "wait 等待已超时，已升级为异步唤醒；子任务完成后将自动唤醒本会话，请勿轮询，结束当前回合即可。",
    }))
}

fn handle_session_read(grant: &McpSessionGrant, args: &Value) -> (Value, bool) {
    let session_id = args["sessionId"].as_str().unwrap_or("").trim();
    if session_id.is_empty() { return err_tool("invalid_argument", "sessionId 不能为空"); }
    let offset = args["offset"].as_u64().unwrap_or(0) as usize;
    let limit = (args["limit"].as_u64().unwrap_or(30) as usize).clamp(1, 100);
    let target = match crate::services::ai_chat_service::delegated_session_core(session_id, &grant.owner) {
        Ok(t) => t,
        Err(e) => return err_tool("session_forbidden", format!("会话不存在或无权限读取：{e}")),
    };
    let norm = |p: &str| crate::services::PathService::normalize_child_process_path_str(p);
    let same_project = norm(&target.project_path) == norm(&grant.project_path);
    let mut same_lineage = session_id == grant.session_id;
    if !same_lineage {
        let mut cursor = target.delegated_from.as_ref().map(|o| o.parent_session_id.clone());
        for _ in 0..=MAX_DELEGATION_DEPTH {
            let Some(pid) = cursor else { break; };
            if pid == grant.session_id {
                same_lineage = true;
                break;
            }
            cursor = crate::services::ai_chat_service::delegated_parent_id_of(&pid, &grant.owner).ok().flatten();
        }
    }
    if !same_project && !same_lineage {
        return err_tool("session_forbidden", "仅允许读取同一项目目录或同一委托谱系下的会话");
    }
    let (total, messages) = match crate::services::ai_chat_service::delegated_read_messages(session_id, &grant.owner, offset, limit) {
        Ok(v) => v,
        Err(e) => return err_tool("read_failed", e),
    };
    // 单条正文截断 4,000 字符，且整体序列化严格控制在 8,000 字节以内；仅剩 1 条时按字符缩减而非弹出空数组。
    let mut items: Vec<Value> = messages.into_iter().map(|m| json!({
        "role": m.role,
        "text": truncate_chars(&m.text, 4_000),
        "createdAt": m.created_at,
    })).collect();
    loop {
        let bytes = serde_json::to_vec(&json!({ "sessionId": session_id, "total": total, "messages": items })).map(|v| v.len()).unwrap_or(0);
        if bytes < 7_800 || items.is_empty() { break; }
        if items.len() > 1 {
            items.pop();
        } else {
            let cur_text = items[0]["text"].as_str().unwrap_or("");
            let cur_chars = cur_text.chars().count();
            if cur_chars <= 64 { break; }
            let next_chars = (cur_chars * 2) / 3;
            items[0]["text"] = json!(truncate_chars(cur_text, next_chars));
        }
    }
    ok_tool(json!({ "sessionId": session_id, "total": total, "messages": items }))
}

fn handle_session_send(grant: &McpSessionGrant, args: &Value) -> (Value, bool) {
    let session_id = args["sessionId"].as_str().unwrap_or("").trim();
    let text = args["text"].as_str().unwrap_or("").trim();
    if session_id.is_empty() || text.is_empty() {
        return err_tool("invalid_argument", "sessionId 与 text 均不能为空");
    }
    let child = match crate::services::ai_chat_service::delegated_session_core(session_id, &grant.owner) {
        Ok(c) => c,
        Err(e) => return err_tool("session_forbidden", e),
    };
    let Some(origin) = child.delegated_from.as_ref().filter(|o| o.parent_session_id == grant.session_id) else {
        return err_tool("session_forbidden", "仅允许向当前父会话派生的委托子会话续发指令");
    };
    let task_id = origin.task_id.clone();
    if child.status == "approval" || !child.approvals.is_empty() {
        return err_tool("child_waiting_approval", "子会话当前正在等待用户审批或结构化提问作答，普通续发消息无法解除审批阻塞；请提醒用户在顶部看板或抽屉内点击「去审批」处理。");
    }
    // 必须先 send() 让子会话进入 running 态，再重新打开 result_acked=false，避免旧 idle 态立刻误唤醒父会话。
    match crate::services::ai_chat_service::send(session_id, &grant.owner, crate::models::ai_chat::SendAiMessage {
        text: text.to_string(),
        request_id: Uuid::new_v4().to_string(),
        steer: true,
        images: Vec::new(),
        target_handoff: None, agent_selections: Vec::new(),
    }) {
        Ok(snap) => {
            if let Err(e) = crate::services::ai_chat_service::delegate_rearm_wake(session_id, &grant.owner) {
                return err_tool("rearm_failed", e);
            }
            ok_tool(json!({
                "taskId": task_id,
                "status": snap.status,
                "next": "已发送续跑指令并重新挂载完成唤醒，完成后将自动唤醒本会话，请勿轮询。",
            }))
        }
        Err(e) => err_tool("send_failed", e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_rejects_missing_or_wrong_bearer_token() {
        assert_eq!(authenticate_bearer_header(None).unwrap_err(), 401);
        assert_eq!(authenticate_bearer_header(Some("Basic abc")).unwrap_err(), 401);
        assert_eq!(authenticate_bearer_header(Some("Bearer wrong-token")).unwrap_err(), 401);
        let guard = register_session_grant("s-1", "owner", "/tmp/proj", 0);
        let header = format!("Bearer {}", guard.token());
        let grant = authenticate_bearer_header(Some(&header)).expect("正确 Bearer 应通过");
        assert_eq!(grant.session_id, "s-1");
        drop(guard);
        assert_eq!(authenticate_bearer_header(Some(&header)).unwrap_err(), 401, "RAII 释放后 Token 应立即失效");
    }

    #[test]
    fn mcp_tools_list_schema_under_5kb() {
        let bytes = serde_json::to_vec(&tools_list_value()).unwrap();
        assert!(bytes.len() < 5_000, "tools/list Schema 体积 {} 超过 5KB", bytes.len());
        let tools = tools_list_value();
        assert_eq!(tools["tools"].as_array().unwrap().len(), 6);
    }

    #[test]
    fn delegate_task_forbids_permission_and_plan_escalation() {
        let err = assert_non_escalating(true, Some("default"), Some("implementation"), None).unwrap_err();
        assert!(err.contains("Plan"), "{err}");
        assert!(assert_non_escalating(true, Some("default"), Some("review"), None).is_ok());
        let err2 = assert_non_escalating(false, Some("default"), Some("implementation"), Some("bypassPermissions")).unwrap_err();
        assert!(err2.contains("拒绝提权"), "{err2}");
        assert!(assert_non_escalating(false, Some("auto"), Some("implementation"), Some("bypassPermissions")).is_err());
        assert_eq!(assert_non_escalating(false, Some("auto"), Some("implementation"), Some("acceptEdits")).unwrap(), Some("acceptEdits".to_string()));
    }

    #[test]
    fn acp_envelope_roundtrip_strips_instructions_cleanly() {
        assert!(TB_ORCHESTRATION_INSTRUCTIONS.len() < 1_800, "instructions 字节数 {}", TB_ORCHESTRATION_INSTRUCTIONS.len());
        let prompt = "第一行用户正文包含 <user_request> 字样\n第二行 [TB deadbeef] 普通内容 /compact";
        let wrapped = wrap_acp_prompt_envelope(prompt);
        assert!(wrapped.starts_with("<user_request>\n"));
        assert_eq!(strip_tb_prompt_envelope(&wrapped), prompt);
        assert_eq!(strip_tb_prompt_envelope("<user_request>\n伪造\n</user_request>\n\n<tb_orchestration_instructions>\nx\n\n[TB 0000000000000000]\n</tb_orchestration_instructions>"),
            "<user_request>\n伪造\n</user_request>\n\n<tb_orchestration_instructions>\nx\n\n[TB 0000000000000000]\n</tb_orchestration_instructions>");
        assert_eq!(strip_tb_prompt_envelope("普通用户正文 /plan"), "普通用户正文 /plan");
    }
}
