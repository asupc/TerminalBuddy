/// 终端进入 teardown 的原因。仅用于日志与语义区分，不影响清理动作本身。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminalCloseReason {
    /// 桌面端主动关闭标签页。
    DesktopClose,
    /// Web 端 `DELETE /api/terminals/{id}`。
    WebClose,
    /// PTY EOF：`exit`、SSH 断线、child crash。
    NaturalExit,
    /// 创建事务失败回滚。
    StartupRollback,
    /// 定时任务到点自动关闭。
    ScheduledClose,
    /// 应用退出。
    AppShutdown,
}

impl TerminalCloseReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::DesktopClose => "desktop-close",
            Self::WebClose => "web-close",
            Self::NaturalExit => "natural-exit",
            Self::StartupRollback => "startup-rollback",
            Self::ScheduledClose => "scheduled-close",
            Self::AppShutdown => "app-shutdown",
        }
    }
}

/// teardown 与创建回滚共用的资源释放原语（不含事件发送）。
/// 必须在 instances 锁外调用：`backend.close()` 会阻塞在 kill/wait 上。
fn release_terminal_resources(
    app: &AppHandle,
    terminal_id: &str,
    backend: Option<TerminalBackend>,
    reason: TerminalCloseReason,
) {
    // hook token + pending decision + 待确认通知卡片，本身幂等。
    ClaudeHookService::unregister_terminal(terminal_id);
    let task_log_dir = crate::services::terminal_task_service::forget_terminal(terminal_id);
    // 终端 Agent 会话接力：真正 teardown 才结束（发 terminal_closed、清镜像/租约/阶段）。
    // phase=ended 不走这里——PTY 仍活着，只读镜像保留。
    crate::services::terminal_agent_relay::on_terminal_closed(Some(app), terminal_id);
    // 模型终端的临时 --settings 文件与映射条目，幂等（无映射时为 no-op）。
    crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(terminal_id);
    // SSH 终端才有 session，其余为 no-op。
    app.state::<SshSessionService>().close_session(terminal_id);
    // 丢弃 Web 订阅者 → 各 WS 的 recv() 返回 None → 向手机端发送 Exited。
    app.state::<WebServiceState>().close_all(terminal_id);
    let Some(mut backend) = backend else {
        if let Some(dir) = task_log_dir { let _ = fs::remove_dir_all(dir); }
        return;
    };
    let terminal_id = terminal_id.to_string();
    let _cleanup_task = crate::runtime::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let exit_code = backend.close();
        if let Some(dir) = task_log_dir { let _ = fs::remove_dir_all(dir); }
        log_debug(&format!(
            "[teardown] backend closed, id={}, reason={}, exit_code={}, elapsed_ms={}",
            terminal_id,
            reason.as_str(),
            format_exit_code(exit_code),
            started.elapsed().as_millis(),
        ));
    });
}

/// 终端生命周期的唯一出口：显式关闭、Web 关闭、PTY EOF 全部走这里。
///
/// 语义：先从 `instances` 原子移除，只有拿到实例的那一次调用才拥有资源所有权并
/// 发送事件；重复调用返回 `false` 且不做任何事，因此 `terminal-closed` /
/// session change 对每个终端恰好发送一次。
///
/// 可以从 PTY 输出线程调用：阻塞的 kill/wait 被丢到阻塞线程池，本函数不 join
/// 任何线程，不存在自死锁。
pub fn teardown_terminal(app: &AppHandle, terminal_id: &str, reason: TerminalCloseReason) -> bool {
    let service = app.state::<TerminalService>();
    let instance = lock_instances_map(&service.instances).remove(terminal_id);
    let Some(instance) = instance else {
        // 已被其他路径接管（幂等收尾），不重复发事件。
        return false;
    };
    log_debug(&format!(
        "[teardown] start, id={}, reason={}",
        terminal_id,
        reason.as_str()
    ));
    // 唤醒可能正阻塞在流控上的转发线程，否则它要等满超时才退出。
    instance.output_flow.close();
    release_terminal_resources(app, terminal_id, Some(instance.backend), reason);
    // 采样缓存按 terminal_id 持有上一帧计数，关闭时一并清理，防止长期运行累积。
    if let Some(cache) = app.try_state::<crate::commands::MonitorCache>() {
        cache.remove_terminal(terminal_id);
    }
    // 桌面端 removeSession 幂等，但这里也只会收到一次。
    let _ = app.emit("terminal-closed", terminal_id);
    service.notify_sessions_changed();
    // 广播给 App 通知通道：手机端「最近会话」据此实时移除已关闭的 Agent 会话。
    crate::services::AppNotificationService::publish_terminals_changed(
        terminal_id,
        instance.display_name.clone(),
        false,
    );
    true
}

/// 创建事务的回滚守卫：`commit()` 之前 drop 就回滚全部已获取资源。
struct TerminalCreation {
    terminal_id: String,
    /// 仅用于失败日志定位，不含凭据。
    terminal_type: String,
    instances: Arc<Mutex<HashMap<String, TerminalInstance>>>,
    app: AppHandle,
    stage: &'static str,
    hook_registered: bool,
    backend: Option<TerminalBackend>,
    reader: Option<Box<dyn Read + Send>>,
    inserted: bool,
    committed: bool,
}

impl TerminalCreation {
    fn new(
        terminal_id: &str,
        terminal_type: &str,
        instances: Arc<Mutex<HashMap<String, TerminalInstance>>>,
        app: AppHandle,
    ) -> Self {
        Self {
            terminal_id: terminal_id.to_string(),
            terminal_type: terminal_type.to_string(),
            instances,
            app,
            stage: "prepare",
            hook_registered: false,
            backend: None,
            reader: None,
            inserted: false,
            committed: false,
        }
    }

    /// 失败日志统一带上 id / type / 阶段；不得写入 env、token 或凭据。
    fn fail(&self, error: &str) -> String {
        log_debug(&format!(
            "[create] FAILED, id={}, type={}, stage={}, error={}",
            self.terminal_id, self.terminal_type, self.stage, error
        ));
        error.to_string()
    }

    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for TerminalCreation {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        log_debug(&format!(
            "[teardown] start, id={}, reason={}, stage={}",
            self.terminal_id,
            TerminalCloseReason::StartupRollback.as_str(),
            self.stage
        ));
        // 丢弃 reader（释放 PTY 读端），并取回 backend 的唯一所有权。
        self.reader = None;
        let mut backend = self.backend.take();
        if self.inserted {
            if let Some(instance) = lock_instances_map(&self.instances).remove(&self.terminal_id) {
                backend = Some(instance.backend);
            }
        }
        if !self.hook_registered {
            // hook token 还没注册时不要调用 unregister，避免误清同 id 的其他状态。
            // 但引用展开已登记的临时 --settings 文件必须清理（spawn 失败泄漏）。
            crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(&self.terminal_id);
            if let Some(mut backend) = backend {
                let _ = crate::runtime::async_runtime::spawn_blocking(move || backend.close());
            }
            return;
        }
        release_terminal_resources(
            &self.app,
            &self.terminal_id,
            backend,
            TerminalCloseReason::StartupRollback,
        );
        // 回滚路径不发 terminal-closed / session change：创建成功事件从未发出。
    }
}

/// 终端尺寸默认值：0/空值回退 24x80。
fn resolve_terminal_size(rows: u16, cols: u16) -> (u16, u16) {
    // 与 resize 链路保持一致：0 用默认值，异常大值钳到 500，避免一次性
    // 申请超大 ConPTY 缓冲（rows=65535 会放大底层内存占用）。
    let rows = if rows == 0 { 24 } else { rows.clamp(1, 500) };
    let cols = if cols == 0 { 80 } else { cols.clamp(1, 500) };
    (rows, cols)
}

/// 组装终端环境变量：profile 变量 + CLAUDE_CONFIG_DIR（未设置时）+ TERMINAL_BUDDY_* 三个标志位。
fn build_terminal_env(terminal_id: &str, extra_env: Option<&[(String, String)]>) -> Vec<(String, String)> {
    let mut env_vars = extra_env.map(|vars| vars.to_vec()).unwrap_or_default();
    if !env_vars
        .iter()
        .any(|(key, _)| key.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR"))
    {
        if let Some(config_dir) = SettingsService::get_settings().claude_hook_config_dir {
            env_vars.push(("CLAUDE_CONFIG_DIR".to_string(), config_dir));
        }
    }
    let hook_token = ClaudeHookService::register_terminal(terminal_id);
    env_vars.push((
        "TERMINAL_BUDDY_TERMINAL_ID".to_string(),
        terminal_id.to_string(),
    ));
    env_vars.push(("TERMINAL_BUDDY_HOOK_TOKEN".to_string(), hook_token));
    env_vars.push((
        "TERMINAL_BUDDY_HOOK_PORT".to_string(),
        ClaudeHookService::server_port().to_string(),
    ));
    // 把 npm 全局前缀（claude/codex 等 CLI 安装位置）放进终端 PATH：桌面端进程不一定继承安装后的 PATH。
    let mut extra_paths: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        extra_paths.push(home.join(".local/bin"));
    }
    if let Ok(prefix) = std::env::var("NPM_CONFIG_PREFIX") {
        extra_paths.push(PathBuf::from(&prefix).join("bin"));
        extra_paths.push(PathBuf::from(prefix));
    }
    #[cfg(windows)]
    if let Ok(appdata) = std::env::var("APPDATA") {
        extra_paths.push(PathBuf::from(appdata).join("npm"));
    }
    let path_index = env_vars.iter().position(|(name, _)| name.eq_ignore_ascii_case("PATH"));
    let current_path = path_index
        .map(|index| std::ffi::OsString::from(&env_vars[index].1))
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    let mut parts: Vec<PathBuf> = extra_paths.into_iter().filter(|path| path.is_dir()).collect();
    parts.extend(std::env::split_paths(&current_path));
    if let Ok(path) = std::env::join_paths(parts) {
        let value = path.to_string_lossy().into_owned();
        match path_index {
            Some(index) => env_vars[index].1 = value,
            None => env_vars.push(("PATH".to_string(), value)),
        }
    }
    env_vars
}

/// 一次终端创建事务的全部输入。
///
/// 所有可能失败的解析（`build_init_commands`、`resolve_pwsh_exe` 等）都必须在
/// 构造本结构之前完成，事务内部只剩 spawn backend 与 insert instance 两个
/// 需要回滚的步骤。
struct NewTerminalSpec {
    terminal_id: String,
    profile_id: String,
    display_name: String,
    group_override: Option<String>,
    owner: TerminalOwner,
    creator: TerminalCreator,
    extra_startup_params: Option<String>,
    extra_startup_mode: Option<String>,
    /// 仅用于失败日志定位，不含凭据。
    terminal_type: String,
    startup_path: Option<String>,
    profile_env: Vec<(String, String)>,
    /// 已解析完成的启动命令，事务内不再有失败点。
    init_commands: Vec<String>,
    init_rows: u16,
    init_cols: u16,
    log_prefix: &'static str,
    boot_prefix: &'static str,
}

/// 延迟 300ms 向终端写入初始化命令（等待 cmd.exe 初始化完成，保留原有时序）。
fn schedule_delayed_input(
    instances: Arc<Mutex<HashMap<String, TerminalInstance>>>,
    terminal_id: String,
    commands: Vec<String>,
    log_prefix: &str,
) {
    if commands.is_empty() {
        return;
    }
    let log_prefix = log_prefix.to_string();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(300));
        log_debug(&format!(
            "[{}] sending {} commands for {}",
            log_prefix,
            commands.len(),
            terminal_id
        ));

        // 锁内只取共享写句柄，阻塞写在锁外执行（与 write_to_terminal 一致，审查 H-2）。
        let handle = lock_instances_map(&instances)
            .get(&terminal_id)
            .and_then(|instance| instance.backend.input_handle());
        if let Some(handle) = handle {
            for command in &commands {
                let command = format!("{}\r", command);
                if let Err(error) = handle.write_input(command.as_bytes()) {
                    log_debug(&format!("[{}] failed: {}", log_prefix, error));
                    break;
                }
                log_debug(&format!("[{}] sent: {}", log_prefix, command));
            }
        }
    });
}

/// 启动输出转发线程并完成创建收尾（日志 + 会话变更通知）。
fn finalize_terminal_creation(
    service: &TerminalService,
    backend_reader: Box<dyn Read + Send>,
    terminal_id: &str,
    app: AppHandle,
    output_buffer: Arc<Mutex<TerminalOutputBuffer>>,
    output_flow: Arc<OutputFlowControl>,
    output_buffer_mode: TerminalOutputBufferMode,
    debug_prefix: &str,
    boot_prefix: &str,
) {
    spawn_output_forwarder(
        backend_reader,
        terminal_id.to_string(),
        app,
        output_buffer,
        output_flow,
        output_buffer_mode,
    );
    log_debug(&format!("[{}] DONE, id={}", debug_prefix, terminal_id));
    crate::boot_log(format!("[{}] DONE", boot_prefix));
    service.notify_sessions_changed();
    // 广播给 App 通知通道：手机端「开始对话」创建的服务端终端能立刻出现在最近会话列表。
    let display_name = lock_instances_map(&service.instances)
        .get(terminal_id)
        .map(|instance| instance.display_name.clone())
        .unwrap_or_else(|| "服务端终端".to_string());
    crate::services::AppNotificationService::publish_terminals_changed(terminal_id, display_name, true);
}

/// 按终端类型构造启动命令；ssh/docker/k8s 需要 profile 连接参数。
///
/// 这里是命令进入 PTY 前的最后一道关口，不能只依赖保存时的字段校验：
/// `Profiles/*.json` 可能由旧版本写入、被用户手工编辑，或经 `import_all_data`
/// 直接落盘。因此连接字段在此重新走一遍字段级校验 + `quote_cmd_argument`，
/// 最终所有命令行再统一过一次控制字符检查（同时覆盖 `startup_commands` 和
/// `apply_extra_startup_params` 追加的文本）。
fn build_init_commands(
    terminal_type: &str,
    startup_commands: Vec<String>,
    profile: Option<&Profile>,
) -> Result<Vec<String>, String> {
    let commands: Vec<String> = match terminal_type {
        "cmd" if cfg!(windows) => startup_commands,
        "bash" | "sh" | "zsh" => { let mut commands = vec![local_shell_command(terminal_type)]; commands.extend(startup_commands); commands },
        "powershell" => {
            let mut cmds = vec![local_shell_command(default_shell_command())];
            cmds.extend(startup_commands);
            cmds
        }
        "pwsh" => {
            let pwsh = resolve_pwsh_exe()?;
            let mut cmds = vec![local_shell_command(&pwsh)];
            cmds.extend(startup_commands);
            cmds
        }
        "ssh" => {
            let profile =
                profile.ok_or("SSH 连接缺少配置信息，无法启动。请重新选择连接后重试。")?;
            let host = filled_field(&profile.ssh_host)
                .ok_or("SSH 连接未填写主机地址，请在连接配置中补全「主机」后重试。")?;
            validate_ssh_host(host)?;
            let port = profile.ssh_port.unwrap_or(22);
            let auth_type = profile.ssh_auth_type.as_deref().unwrap_or("key");
            let mut cmd = "ssh".to_string();
            if auth_type == "key" {
                if let Some(key_path) = filled_field(&profile.ssh_key_path) {
                    validate_ssh_key_path(key_path)?;
                    cmd.push_str(&format!(
                        " -i {}",
                        quote_cmd_argument("SSH 私钥路径", key_path)?
                    ));
                }
            }
            cmd.push_str(&format!(" -p {}", port));
            // 用户名留空时只写主机：写成 `@host` 会被 ssh 当成「空用户名」而不是「用默认用户」。
            match filled_field(&profile.ssh_user) {
                Some(user) => {
                    validate_ssh_user(user)?;
                    cmd.push_str(&format!(
                        " {}@{}",
                        quote_cmd_argument("SSH 用户名", user)?,
                        quote_cmd_argument("SSH 主机", host)?
                    ));
                }
                None => cmd.push_str(&format!(" {}", quote_cmd_argument("SSH 主机", host)?)),
            }
            vec![cmd]
        }
        "docker" => {
            let container = profile
                .and_then(|p| {
                    filled_field(&p.docker_container_name)
                        .or_else(|| filled_field(&p.docker_container_id))
                })
                .ok_or("Docker 连接未填写容器名或容器 ID，请在连接配置中补全后重试。")?;
            validate_docker_container(container)?;
            vec![format!(
                "docker exec -it {} {}",
                quote_cmd_argument("Docker 容器", container)?, target_shell()
            )]
        }
        "k8s" => {
            let profile = profile
                .ok_or("Kubernetes 连接缺少配置信息，无法启动。请重新选择连接后重试。")?;
            let pod = filled_field(&profile.k8s_pod_name)
                .ok_or("Kubernetes 连接未填写 Pod 名称，请在连接配置中补全后重试。")?;
            validate_k8s_name("Kubernetes Pod", pod)?;
            let mut cmd = "kubectl exec -it".to_string();
            // 命名空间留空时必须整段省略 `-n`，否则 `-n` 会把后面的 pod 名当成自己的值，
            // kubectl 就拿不到 pod 参数了。省略后 kubectl 使用当前 context 的命名空间。
            if let Some(ns) = filled_field(&profile.k8s_namespace) {
                validate_k8s_name("Kubernetes 命名空间", ns)?;
                cmd.push_str(&format!(
                    " -n {}",
                    quote_cmd_argument("Kubernetes 命名空间", ns)?
                ));
            }
            cmd.push_str(&format!(" {}", quote_cmd_argument("Kubernetes Pod", pod)?));
            if let Some(container) = filled_field(&profile.k8s_container_name) {
                validate_k8s_name("Kubernetes 容器", container)?;
                cmd.push_str(&format!(
                    " -c {}",
                    quote_cmd_argument("Kubernetes 容器", container)?
                ));
            }
            cmd.push_str(&format!(" -- {}", target_shell()));
            vec![cmd]
        }
        _ => {
            let mut cmds = vec![local_shell_command(default_shell_command())];
            cmds.extend(startup_commands);
            cmds
        }
    };
    for command in &commands {
        reject_control_chars("启动命令", command)?;
    }
    Ok(commands)
}

fn apply_extra_startup_params(
    startup_commands: Vec<String>,
    extra_startup_params: Option<&str>,
    extra_startup_mode: Option<&str>,
) -> Vec<String> {
    let Some(extra) = extra_startup_params.filter(|extra| !extra.is_empty()) else {
        return startup_commands;
    };

    if extra_startup_mode == Some("independent") {
        vec![extra.to_string()]
    } else {
        startup_commands
            .into_iter()
            .map(|cmd| format!("{} {}", cmd, extra))
            .collect()
    }
}

impl Default for TerminalService {
    fn default() -> Self {
        Self::new()
    }
}

