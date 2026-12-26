//! 多引擎编排本机 Loopback MCP HTTP 服务（Streamable HTTP JSON-RPC 2.0 最小集）。
//! 仅监听 `127.0.0.1`；所有请求经会话级 Bearer Grant 鉴权，`tools/call` 在 `spawn_blocking` 执行。

use axum::{body::Bytes, http::{HeaderMap, StatusCode}, response::{IntoResponse, Response}, routing::post, Json, Router};
use serde_json::{json, Value};
use std::net::SocketAddr;

use crate::services::ai_orchestrator_mcp::{self, authenticate_bearer_header, handle_rpc_request, MCP_ROUTE_PATH};

fn configured_port(value: Option<&str>) -> Result<u16, String> {
    match value {
        None => Ok(0),
        Some(raw) => raw.trim().parse::<u16>().map_err(|_| {
            "TERMINAL_BUDDY_MCP_PORT 必须是 0 到 65535 之间的整数".to_string()
        }),
    }
}

pub fn bind() -> Result<std::net::TcpListener, String> {
    let configured = std::env::var("TERMINAL_BUDDY_MCP_PORT").ok();
    let port = configured_port(configured.as_deref())?;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = std::net::TcpListener::bind(address)
        .map_err(|error| format!("编排 MCP 本机服务绑定失败 {}: {}", address, error))?;
    listener.set_nonblocking(true)
        .map_err(|error| format!("编排 MCP listener 配置失败: {}", error))?;
    let bound_port = listener.local_addr()
        .map_err(|error| format!("读取编排 MCP 服务地址失败: {}", error))?
        .port();
    ai_orchestrator_mcp::set_orchestrator_mcp_port(bound_port);
    eprintln!("[OrchestratorMcp] 本机服务已启动 http://127.0.0.1:{bound_port}{MCP_ROUTE_PATH}");
    Ok(listener)
}

pub async fn run(listener: std::net::TcpListener) {
    let router = build_router();
    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[OrchestratorMcp] listener 转换失败: {}", error);
            ai_orchestrator_mcp::set_orchestrator_mcp_port(0);
            return;
        }
    };
    if let Err(error) = axum::serve(listener, router).await {
        eprintln!("[OrchestratorMcp] 本机服务异常退出: {}", error);
    }
}

pub fn build_router() -> Router {
    Router::new().route(MCP_ROUTE_PATH, post(handle_mcp_post))
}

async fn handle_mcp_post(headers: HeaderMap, body: Bytes) -> Response {
    let auth_header = headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    let grant = match authenticate_bearer_header(auth_header) {
        Ok(grant) => grant,
        Err(code) => {
            return (StatusCode::from_u16(code).unwrap_or(StatusCode::UNAUTHORIZED), Json(json!({ "error": "unauthorized" }))).into_response();
        }
    };
    let parsed: Result<Value, _> = serde_json::from_slice(&body);
    let request = match parsed {
        Ok(value) => value,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32700, "message": format!("parse error: {error}") } })),
            ).into_response();
        }
    };
    let joined = tokio::task::spawn_blocking(move || -> Vec<Value> {
        if let Some(items) = request.as_array() {
            let mut out = Vec::new();
            for item in items {
                if let Some(resp) = handle_rpc_request(&grant, item, None) { out.push(resp); }
            }
            out
        } else {
            match handle_rpc_request(&grant, &request, None) {
                Some(resp) => vec![resp],
                None => Vec::new(),
            }
        }
    }).await;

    match joined {
        Ok(responses) if responses.is_empty() => StatusCode::ACCEPTED.into_response(),
        Ok(mut responses) if responses.len() == 1 => Json(responses.remove(0)).into_response(),
        Ok(responses) => Json(Value::Array(responses)).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32603, "message": error.to_string() } })),
        ).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_endpoint_enforces_bearer_and_handles_initialize() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let l = tokio::net::TcpListener::from_std(listener).unwrap();
            let _ = axum::serve(l, build_router()).await;
        });
        async fn roundtrip(addr: std::net::SocketAddr, auth: Option<&str>, body: &str) -> String {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let auth_line = auth.map(|a| format!("Authorization: {a}\r\n")).unwrap_or_default();
            let req = format!("POST {MCP_ROUTE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth_line}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), stream.read_to_end(&mut buf)).await;
            String::from_utf8_lossy(&buf).into_owned()
        }
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let unauth = roundtrip(addr, None, body).await;
        assert!(unauth.starts_with("HTTP/1.1 401"), "{unauth}");
        let wrong = roundtrip(addr, Some("Bearer bad"), body).await;
        assert!(wrong.starts_with("HTTP/1.1 401"), "{wrong}");

        let guard = crate::services::ai_orchestrator_mcp::register_session_grant("s-http", "owner", "/tmp", 0);
        let auth = format!("Bearer {}", guard.token());
        let ok = roundtrip(addr, Some(&auth), body).await;
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(ok.contains("2025-06-18"), "{ok}");
        // 通知类请求返回 202 Accepted 空体
        let notif = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let accepted = roundtrip(addr, Some(&auth), notif).await;
        assert!(accepted.starts_with("HTTP/1.1 202"), "{accepted}");
        task.abort();
    }

    #[test]
    fn mcp_port_env_validation() {
        assert_eq!(configured_port(None).unwrap(), 0);
        assert_eq!(configured_port(Some("0")).unwrap(), 0);
        assert_eq!(configured_port(Some("19777")).unwrap(), 19777);
        assert!(configured_port(Some("70000")).is_err());
    }
}
