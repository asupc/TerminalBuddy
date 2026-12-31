//! 官方 ChatGPT 登录由短生命周期的 Codex app-server 执行；应用从不接收或写入 OAuth 凭据。

use std::{
    future::Future,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{watch, Notify},
    time::timeout,
};

use super::{ai_chat_service, codex_provider_service as provider};

type AuthResult<T> = Result<T, String>;
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const AUTH_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const LOGIN_COMPLETE: &str = "account/login/completed";

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum LoginOwner {
    #[cfg(feature = "desktop")]
    Desktop,
    Web(String),
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum LoginState {
    Starting,
    Authorize {
        url: String,
        user_code: Option<String>,
    },
    Succeeded,
    Failed {
        message: String,
    },
    Canceled,
}

impl LoginState {
    fn pending(&self) -> bool {
        matches!(self, Self::Starting | Self::Authorize { .. })
    }
}

struct Flow {
    id: String,
    owner: LoginOwner,
    state: watch::Sender<LoginState>,
    cancel: Notify,
}

static FLOW: Mutex<Option<Arc<Flow>>> = Mutex::new(None);

fn active(flow: &Option<Arc<Flow>>) -> AuthResult<()> {
    if flow
        .as_ref()
        .is_some_and(|flow| flow.state.borrow().pending())
    {
        return Err("Codex 正在登录，请先完成或取消授权".into());
    }
    Ok(())
}

fn lock_error() -> String {
    "Codex 登录状态不可用，请重试".into()
}

/// 调用方持有供应商配置锁，避免登录期间启用/取消默认供应商并写入 CLI 配置。
pub(super) fn ensure_idle() -> AuthResult<()> {
    let slot = FLOW.lock().map_err(|_| lock_error())?;
    active(&slot)
}

fn check_official_provider(config: &[u8]) -> AuthResult<()> {
    let doc = provider::parse_config(config)?;
    if doc
        .get("model_provider")
        .is_some_and(|item| item.as_str() != Some("openai"))
    {
        return Err("请先取消默认 API 供应商，或在 Codex 配置中切换到内置 OpenAI 供应商".into());
    }
    Ok(())
}

pub(crate) fn start(owner: LoginOwner) -> AuthResult<String> {
    let _config = provider::config_lock().lock().map_err(|_| lock_error())?;
    let mut slot = FLOW.lock().map_err(|_| lock_error())?;
    // 页面重载后允许同一所有者重新打开尚在进行的授权，不披露其他所有者的挑战。
    if let Some(flow) = slot
        .as_ref()
        .filter(|flow| flow.owner == owner && flow.state.borrow().pending())
    {
        return Ok(flow.id.clone());
    }
    active(&slot)?;
    let home = provider::resolve_config_dir()?;
    let config = provider::read_optional(&home.join("config.toml"))?.unwrap_or_default();
    check_official_provider(&config)?;
    let flow = Arc::new(Flow {
        id: uuid::Uuid::new_v4().to_string(),
        owner,
        state: watch::Sender::new(LoginState::Starting),
        cancel: Notify::new(),
    });
    *slot = Some(flow.clone());
    let id = flow.id.clone();
    crate::runtime::async_runtime::spawn(drive_login(flow));
    Ok(id)
}

fn owned(flow: &Option<Arc<Flow>>, owner: &LoginOwner, id: &str) -> AuthResult<Arc<Flow>> {
    flow.as_ref()
        .filter(|flow| flow.id == id && &flow.owner == owner)
        .cloned()
        .ok_or_else(|| "Codex 登录请求不存在或已失效".to_string())
}

fn lookup(owner: &LoginOwner, id: &str) -> AuthResult<Arc<Flow>> {
    let slot = FLOW.lock().map_err(|_| lock_error())?;
    owned(&slot, owner, id)
}

pub(crate) fn status(owner: &LoginOwner, id: &str) -> AuthResult<LoginState> {
    Ok(lookup(owner, id)?.state.borrow().clone())
}

pub(crate) fn cancel(owner: &LoginOwner, id: &str) -> AuthResult<()> {
    lookup(owner, id)?.cancel.notify_one();
    Ok(())
}

struct CliChild {
    child: Child,
    #[cfg(windows)]
    tree: super::process_tree::ProcessTree,
}

impl CliChild {
    fn terminate(&mut self) {
        #[cfg(windows)]
        if self.tree.terminate_job() {
            return;
        }
        #[cfg(unix)]
        if let Some(id) = self.child.id() {
            // cli_command 为 CLI 创建独立进程组，包括 npm 包装进程启动的 Codex。
            unsafe { libc::kill(-(id as libc::pid_t), libc::SIGKILL) };
        }
        let _ = self.child.start_kill();
    }

    async fn stop(mut self) {
        self.terminate();
        let _ = self.child.wait().await;
    }
}

impl Drop for CliChild {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn spawn_cli() -> AuthResult<(CliChild, Rpc<ChildStdout, ChildStdin>)> {
    let mut command = ai_chat_service::cli_command("codex");
    // 与普通 Codex 会话共享 CLI 自己选定的 CODEX_HOME；首次启动时不要把
    // 尚不存在的默认目录作为显式 CODEX_HOME 传给 CLI。
    if std::env::var_os("CODEX_HOME").is_some_and(|home| home.is_empty()) {
        command.env_remove("CODEX_HOME");
    }
    command
        .args(["-c", "model_provider=\"openai\"", "app-server"])
        .stderr(Stdio::null());
    let child = Command::from(command)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "无法启动 Codex CLI，请先在设置中安装或更新 Codex CLI".to_string())?;
    let mut cli = CliChild {
        #[cfg(windows)]
        tree: child
            .raw_handle()
            .map(super::process_tree::ProcessTree::attach_raw_handle)
            .unwrap_or_default(),
        child,
    };
    let stdin = cli.child.stdin.take().ok_or("无法连接 Codex CLI 输入")?;
    let stdout = cli.child.stdout.take().ok_or("无法连接 Codex CLI 输出")?;
    Ok((cli, Rpc::new(stdout, stdin)))
}

async fn rpc_timeout<T>(task: impl Future<Output = AuthResult<T>>) -> AuthResult<T> {
    timeout(RPC_TIMEOUT, task)
        .await
        .map_err(|_| "Codex CLI 响应超时，请重试".to_string())?
}

pub(crate) async fn account_signed_in() -> AuthResult<bool> {
    let (child, mut rpc) = spawn_cli()?;
    let result = rpc_timeout(async {
        rpc.initialize().await?;
        rpc.signed_in().await
    })
    .await;
    child.stop().await;
    result
}

async fn drive_login(flow: Arc<Flow>) {
    let result = match spawn_cli() {
        Ok((child, mut rpc)) => {
            let state = run_login(&flow, &mut rpc).await;
            // 释放 CLI 回调端口后再进入终态，避免立刻重试时端口仍被占用。
            child.stop().await;
            state
        }
        Err(message) => LoginState::Failed { message },
    };
    flow.state.send_replace(result);
}

async fn run_login<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    flow: &Flow,
    rpc: &mut Rpc<R, W>,
) -> LoginState {
    let device = matches!(flow.owner, LoginOwner::Web(_));
    let start = async {
        rpc.initialize().await?;
        rpc.request("account/login/start", json!({"type": if device { "chatgptDeviceCode" } else { "chatgpt" }}))
            .await
            .map_err(|_| if device {
                "无法启动设备码授权。请在 ChatGPT 安全设置开启设备码登录，并确认主机上的 Codex CLI 已更新".into()
            } else {
                "无法启动浏览器授权。请确认 Codex CLI 已更新，且本机没有其他 Codex 登录正在进行".into()
            })
    };
    let response = match tokio::select! {
        _ = flow.cancel.notified() => return LoginState::Canceled,
        response = rpc_timeout(start) => response,
    } {
        Ok(response) => response,
        Err(message) => return LoginState::Failed { message },
    };
    let Some(login_id) = response
        .get("loginId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return LoginState::Failed {
            message: "Codex 未返回有效的登录请求".into(),
        };
    };
    let result = match challenge(&response, device) {
        Ok(state) => {
            flow.state.send_replace(state);
            tokio::select! {
                _ = flow.cancel.notified() => LoginState::Canceled,
                result = timeout(AUTH_TIMEOUT, rpc.finish_login(login_id)) => match result {
                    Ok(Ok(())) => LoginState::Succeeded,
                    Ok(Err(message)) => LoginState::Failed { message },
                    Err(_) => LoginState::Failed { message: "Codex 授权已超时，请重新登录".into() },
                },
            }
        }
        Err(message) => LoginState::Failed { message },
    };
    if !matches!(result, LoginState::Succeeded) {
        let _ = timeout(
            Duration::from_secs(3),
            rpc.request("account/login/cancel", json!({"loginId": login_id})),
        )
        .await;
    }
    result
}

fn challenge(response: &Value, device: bool) -> AuthResult<LoginState> {
    let invalid = || "Codex 未返回有效的官方授权链接或设备码".to_string();
    let (kind, url_field) = if device {
        ("chatgptDeviceCode", "verificationUrl")
    } else {
        ("chatgpt", "authUrl")
    };
    if response.get("type").and_then(Value::as_str) != Some(kind) {
        return Err(invalid());
    }
    let raw = response
        .get(url_field)
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let url = reqwest::Url::parse(raw).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || url.host_str() != Some("auth.openai.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(invalid());
    }
    let user_code = if device {
        Some(
            response
                .get("userCode")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|code| {
                    !code.is_empty() && code.len() <= 256 && !code.chars().any(char::is_control)
                })
                .ok_or_else(invalid)?
                .to_owned(),
        )
    } else {
        None
    };
    Ok(LoginState::Authorize {
        url: url.to_string(),
        user_code,
    })
}

struct Rpc<R, W> {
    lines: Lines<BufReader<R>>,
    input: W,
    next_id: u32,
    early_completions: Vec<Value>,
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Rpc<R, W> {
    fn new(stdout: R, stdin: W) -> Self {
        Self {
            lines: BufReader::new(stdout).lines(),
            input: stdin,
            next_id: 0,
            early_completions: Vec::new(),
        }
    }

    async fn send(&mut self, value: Value) -> AuthResult<()> {
        self.input
            .write_all(format!("{value}\n").as_bytes())
            .await
            .map_err(|_| "无法向 Codex CLI 发送请求".into())
    }

    async fn read(&mut self) -> AuthResult<Value> {
        let line = self
            .lines
            .next_line()
            .await
            .ok()
            .flatten()
            .ok_or("Codex CLI 已断开连接")?;
        serde_json::from_str(&line).map_err(|_| "Codex CLI 返回了无效的消息".into())
    }

    async fn request(&mut self, method: &str, params: Value) -> AuthResult<Value> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({"id": id, "method": method, "params": params}))
            .await?;
        loop {
            let msg = self.read().await?;
            if msg.get("id").and_then(Value::as_u64) == Some(id.into())
                && msg.get("method").is_none()
            {
                return msg
                    .get("result")
                    .cloned()
                    .ok_or_else(|| "Codex CLI 拒绝了账号操作".into());
            }
            // 登录完成通知可能比 start 响应更先到达，不能丢弃。
            if method == "account/login/start"
                && msg.get("method").and_then(Value::as_str) == Some(LOGIN_COMPLETE)
                && self.early_completions.len() < 16
            {
                self.early_completions.push(msg);
            }
        }
    }

    async fn initialize(&mut self) -> AuthResult<()> {
        self.request("initialize", json!({
            "clientInfo": {"name": "terminal_buddy", "title": "Terminal Buddy", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true},
        })).await?;
        self.send(json!({"method": "initialized"})).await
    }

    async fn signed_in(&mut self) -> AuthResult<bool> {
        let response = self
            .request("account/read", json!({"refreshToken": false}))
            .await?;
        Ok(response.pointer("/account/type").and_then(Value::as_str) == Some("chatgpt"))
    }

    async fn finish_login(&mut self, id: &str) -> AuthResult<()> {
        let mut early = std::mem::take(&mut self.early_completions).into_iter();
        loop {
            let msg = match early.next() {
                Some(msg) => msg,
                None => self.read().await?,
            };
            if msg.get("method").and_then(Value::as_str) == Some(LOGIN_COMPLETE)
                && msg.pointer("/params/loginId").and_then(Value::as_str) == Some(id)
            {
                if msg.pointer("/params/success").and_then(Value::as_bool) != Some(true) {
                    return Err("Codex 未完成授权，请重试".into());
                }
                return if rpc_timeout(self.signed_in()).await? {
                    Ok(())
                } else {
                    Err("Codex 未确认 ChatGPT 登录，请重试".into())
                };
            }
        }
    }
}

#[cfg(test)]
#[path = "codex_auth_tests.rs"]
mod tests;
