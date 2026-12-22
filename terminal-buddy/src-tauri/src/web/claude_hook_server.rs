use axum::{routing::post, Router};
use std::net::SocketAddr;
use tokio::net::TcpListener;

use crate::services::{ClaudeHookService, CLAUDE_HOOK_PORT};
use crate::web::handlers::claude_hook_handler;

// An explicit override permits a separate local server without disrupting the desktop listener.
// Port 0 lets the OS allocate a free loopback port; hooks use the resolved bound port.
fn configured_port(value: Option<&str>) -> Result<u16, String> {
    match value {
        None => Ok(CLAUDE_HOOK_PORT),
        Some(value) => value.parse::<u16>().map_err(|_| {
            "TERMINAL_BUDDY_CLAUDE_HOOK_PORT 必须是 0 到 65535 之间的整数".to_string()
        }),
    }
}

pub fn bind() -> Result<std::net::TcpListener, String> {
    let configured = std::env::var("TERMINAL_BUDDY_CLAUDE_HOOK_PORT").ok();
    let address = SocketAddr::from(([127, 0, 0, 1], configured_port(configured.as_deref())?));
    let listener = std::net::TcpListener::bind(address).map_err(|error| {
        ClaudeHookService::set_server_state(false, 0);
        format!("Claude Hook 本机服务绑定失败 {}: {}", address, error)
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("Claude Hook listener 配置失败: {}", error))?;
    let address = listener
        .local_addr()
        .map_err(|error| format!("读取 Claude Hook 服务地址失败: {}", error))?;
    ClaudeHookService::set_server_state(true, address.port());
    eprintln!("[ClaudeHook] 本机服务已启动 http://{}", address);
    Ok(listener)
}

pub async fn run(app: crate::runtime::AppHandle, listener: std::net::TcpListener) {
    let router = Router::new()
        .route("/api/claude/hooks", post(claude_hook_handler::claude_hook))
        .with_state(app);
    let listener = match TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(error) => {
            ClaudeHookService::set_server_state(false, 0);
            eprintln!("[ClaudeHook] listener 转换失败: {}", error);
            return;
        }
    };
    if let Err(error) = axum::serve(listener, router).await {
        eprintln!("[ClaudeHook] 本机服务异常退出: {}", error);
    }
    ClaudeHookService::set_server_state(false, 0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hook_port_defaults_and_explicit_overrides_are_validated() {
        assert_eq!(configured_port(None).unwrap(), CLAUDE_HOOK_PORT);
        assert_eq!(configured_port(Some("0")).unwrap(), 0);
        assert_eq!(configured_port(Some("19602")).unwrap(), 19602);
        assert_eq!(configured_port(Some("65535")).unwrap(), 65535);
        for invalid in ["", " ", "-1", "65536", "http://localhost", "19602x"] {
            assert!(configured_port(Some(invalid)).is_err(), "{invalid}");
        }
    }
}
