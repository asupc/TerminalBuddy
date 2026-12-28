pub fn run_now(app: &AppHandle, id: &str) -> Result<ScheduledRun> {
    let task = load_defs()?
        .into_iter()
        .find(|task| task.id == id)
        .ok_or_else(|| "定时任务不存在，可能已被删除".to_string())?;
    let now = Utc::now().timestamp_millis();
    {
        let mut last = last_manual().lock().unwrap_or_else(|error| error.into_inner());
        if !manual_run_allowed(last.get(id).copied(), now) {
            return Err("任务刚刚已启动，请稍后再试".into());
        }
        last.insert(id.to_string(), now);
    }
    match dispatch(app, task.clone(), "manual") {
        Ok(run) => Ok(run),
        Err(RunAdmission::TaskRunning) => {
            Ok(skipped_run(app, &task, "manual", "任务正在运行，本次已跳过"))
        }
        Err(RunAdmission::GlobalLimit) => {
            Ok(skipped_run(app, &task, "manual", "同时执行的定时任务已达上限，本次已跳过"))
        }
        Err(RunAdmission::Allowed) => Ok(skipped_run(app, &task, "manual", "本次已跳过")),
    }
}

fn skipped_run(app: &AppHandle, task: &ScheduledTask, trigger: &str, message: &str) -> ScheduledRun {
    let mut run = new_run(task, trigger);
    run.status = "skipped".to_string();
    run.finished_at = Some(run.started_at);
    run.message = Some(message.to_string());
    append_run(&run);
    emit_run(app, task, &run);
    run
}

pub fn stop(app: &AppHandle, id: &str) -> Result<()> {
    // 先取快照再释放锁：teardown / ai_chat 调用都不允许在持锁期间执行。
    // 带上 run_id，避免读取后被新一次运行顶替、误停到下一轮。
    let (run_id, mode, session, terminal) = {
        let map = lock_active();
        let entry = map
            .get(id)
            .ok_or_else(|| "任务当前没有运行中的执行".to_string())?;
        (entry.run_id.clone(), entry.mode, entry.session_id.clone(), entry.terminal_id.clone())
    };
    let request_stop = || {
        let mut map = lock_active();
        if let Some(entry) = map.get_mut(id) {
            if entry.run_id == run_id {
                entry.stop_requested = true;
            }
        }
    };
    if mode == Some(AgentRunMode::Terminal) {
        request_stop();
        if let Some(terminal) = terminal {
            teardown_terminal(app, &terminal, TerminalCloseReason::ScheduledClose);
        }
        // 终端尚未创建完成时也返回成功：执行器建完终端会立即检查停止标志。
        return Ok(());
    }
    let Some(session) = session else {
        // Agent 任务在创建会话前也会占用运行名额；此时没有 session_id 可停止。
        let is_agent = load_defs()
            .ok()
            .and_then(|tasks| tasks.into_iter().find(|task| task.id == id))
            .map(|task| matches!(task.target, TaskTarget::AgentPrompt { .. }))
            .unwrap_or(true);
        return Err(if is_agent {
            "会话正在创建，请稍后再试".to_string()
        } else {
            "项目配置任务请在终端标签中关闭".to_string()
        });
    };
    request_stop();
    let owner = crate::commands::ai_chat::desktop_owner();
    // 会话可能刚好自然结束：停止失败不应把用户操作变成报错。
    let _ = ai_chat_service::stop(&session, &owner);
    Ok(())
}

#[derive(Default)]
struct RunOutcome {
    status: String,
    message: Option<String>,
    session_id: Option<String>,
    terminal_id: Option<String>,
    agent: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

fn failed(message: impl Into<String>) -> RunOutcome {
    RunOutcome { status: "failed".into(), message: Some(message.into()), ..Default::default() }
}

async fn finish_run(app: AppHandle, task: ScheduledTask, mut run: ScheduledRun, outcome: RunOutcome) {
    let finished_at = Utc::now().timestamp_millis();
    run.status = if outcome.status.is_empty() { "failed".to_string() } else { outcome.status };
    run.finished_at = Some(finished_at);
    run.message = outcome.message;
    run.session_id = outcome.session_id.or(run.session_id);
    run.terminal_id = outcome.terminal_id.or(run.terminal_id);
    run.agent = outcome.agent.or(run.agent);
    run.provider_name = outcome.provider_name.or(run.provider_name);
    run.model = outcome.model.or(run.model);
    run.input_tokens = outcome.input_tokens.or(run.input_tokens);
    run.output_tokens = outcome.output_tokens.or(run.output_tokens);

    let run_for_write = run.clone();
    let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&run_for_write)).await;
    remove_active(&task.id, &run.id);
    let task_id = task.id.clone();
    let _ = crate::runtime::async_runtime::spawn_blocking(move || touch_task(&task_id, finished_at)).await;
    emit_run(&app, &task, &run);
    emit_changed(&app, Some(task.id.clone()), "run");
    notify_result(&app, &task, &run);
}

fn notify_result(_app: &AppHandle, task: &ScheduledTask, run: &ScheduledRun) {
    if !task.notify {
        return;
    }
    let summary = run.message.as_deref().unwrap_or("");
    match run.status.as_str() {
        "completed" => AppNotificationService::publish_scheduled(
            "completed", &task.name, summary, &task.id, &run.id, run.session_id.as_deref(),
        ),
        "failed" | "timeout" => AppNotificationService::publish_scheduled(
            "failed", &task.name, summary, &task.id, &run.id, run.session_id.as_deref(),
        ),
        "waitingApproval" => AppNotificationService::publish_scheduled(
            "approval", &task.name, summary, &task.id, &run.id, run.session_id.as_deref(),
        ),
        _ => {}
    }
}

async fn blocking<T, F>(task: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    crate::runtime::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| format!("定时任务后台操作失败：{error}"))?
}

fn find_project(name: &str) -> Result<crate::commands::profile::Project> {
    crate::commands::profile::get_projects()?
        .into_iter()
        .find(|project| project.name == name)
        .ok_or_else(|| "项目已删除或不存在，请编辑任务".to_string())
}

fn project_path(project: &crate::commands::profile::Project) -> Result<String> {
    if !Path::new(&project.path).is_dir() {
        return Err("项目路径不可用，请编辑任务".into());
    }
    Ok(project.path.clone())
}

fn summarize(session: &AiSession) -> Option<String> {
    session
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "assistant" && !message.text.trim().is_empty())
        .map(|message| truncate_chars(message.text.trim(), 500))
}

fn truncate_chars(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_string();
    }
    let mut result: String = value.chars().take(limit).collect();
    result.push('…');
    result
}

fn usage_tokens(session: &AiSession) -> (Option<u64>, Option<u64>) {
    session
        .usage
        .as_ref()
        .and_then(|usage| usage.last_turn.as_ref())
        .map(|turn| (turn.tokens.input_tokens, turn.tokens.output_tokens))
        .unwrap_or((None, None))
}

/// Agent 任务按派发时固化的形态执行：原生会话保持原有结构化链路；
/// 终端接力（设置 `nativeChatSessions=false`）改为在项目目录启动 Agent 终端。
async fn run_agent(
    app: AppHandle,
    task: &ScheduledTask,
    run: &ScheduledRun,
    mode: AgentRunMode,
) -> RunOutcome {
    match mode {
        AgentRunMode::Native => run_agent_native(app, task, run).await,
        AgentRunMode::Terminal => run_agent_terminal(app, task, run).await,
    }
}

async fn run_agent_native(app: AppHandle, task: &ScheduledTask, run: &ScheduledRun) -> RunOutcome {
    let TaskTarget::AgentPrompt { project_name, agent, provider_id, model, prompt } = &task.target else {
        return failed("任务类型不匹配");
    };
    let (project_name, agent, provider_id, model, prompt) =
        (project_name.clone(), agent.clone(), provider_id.clone(), model.clone(), prompt.clone());

    let project = match blocking(move || find_project(&project_name)).await {
        Ok(project) => project,
        Err(error) => return failed(error),
    };
    let project_path = match project_path(&project) {
        Ok(path) => path,
        Err(error) => return failed(error),
    };

    let selection_agent = agent.clone();
    let selection_model = model.clone();
    let selection = match blocking(move || {
        ai_catalog_service::selection(&selection_agent, provider_id.as_deref(), selection_model.as_deref())
    })
    .await
    {
        Ok(selection) => selection,
        Err(error) => return failed(error),
    };
    let (resolved_provider_id, provider_name) = match selection {
        Some((id, name)) => (Some(id), Some(name)),
        None => (None, None),
    };

    let owner = crate::commands::ai_chat::desktop_owner();
    let create_owner = owner.clone();
    let create_agent = agent.clone();
    let create_model = model.clone();
    let create_input = CreateAiSession {
        provider: create_agent,
        provider_id: resolved_provider_id,
        project_path,
        model: create_model,
        reasoning_effort: None,
        resume_session_id: None,
        plan_mode: false,
        use_worktree: false,
        worktree_branch: None,
        permission_mode: None,
    };
    let session = match blocking(move || ai_chat_service::create(&create_owner, create_input)).await {
        Ok(session) => session,
        Err(error) => return failed(format!("创建会话失败：{error}")),
    };

    set_active_session(&task.id, &run.id, Some(session.id.clone()), None);
    let mut live_run = run.clone();
    live_run.session_id = Some(session.id.clone());
    live_run.agent = Some(agent.clone());
    live_run.provider_name = provider_name.clone().or(session.provider_name.clone());
    live_run.model = model.clone().or(session.model.clone());
    let live_run_for_write = live_run.clone();
    let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&live_run_for_write)).await;
    emit_run(&app, task, &live_run);

    let session_id = session.id.clone();
    if stop_requested(&task.id, &run.id) {
        let _ = release_session(&session_id, &owner).await;
        return RunOutcome {
            status: "stopped".into(),
            message: Some("已手动停止".into()),
            session_id: Some(session_id),
            agent: Some(agent),
            provider_name,
            model,
            ..Default::default()
        };
    }

    let send_owner = owner.clone();
    let send_session = session_id.clone();
    let send_input = SendAiMessage {
        text: prompt,
        request_id: Uuid::new_v4().to_string(),
        steer: false,
        images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
    };
    if let Err(error) = blocking(move || ai_chat_service::send(&send_session, &send_owner, send_input)).await {
        let _ = release_session(&session_id, &owner).await;
        return RunOutcome {
            status: "failed".into(),
            message: Some(format!("发送任务失败：{error}")),
            session_id: Some(session_id),
            agent: Some(agent),
            provider_name,
            model,
            ..Default::default()
        };
    }

    let timeout = std::time::Duration::from_secs(task.timeout_minutes.max(1) as u64 * 60);
    let started = std::time::Instant::now();
    let mut approval_notified = false;
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(POLL_SECONDS)).await;
        if stop_requested(&task.id, &run.id) {
            let stop_owner = owner.clone();
            let stop_session = session_id.clone();
            let _ = blocking(move || ai_chat_service::stop(&stop_session, &stop_owner)).await;
        }
        if started.elapsed() > timeout {
            let stop_owner = owner.clone();
            let stop_session = session_id.clone();
            let _ = blocking(move || ai_chat_service::stop(&stop_session, &stop_owner)).await;
            let _ = release_session(&session_id, &owner).await;
            return RunOutcome {
                status: "timeout".into(),
                message: Some(format!("执行超时（{} 分钟），已停止", task.timeout_minutes)),
                session_id: Some(session_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        }
        let get_owner = owner.clone();
        let get_session = session_id.clone();
        let snapshot = match blocking(move || ai_chat_service::get(&get_session, &get_owner)).await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                let _ = release_session(&session_id, &owner).await;
                return RunOutcome {
                    status: "failed".into(),
                    message: Some(format!("读取会话状态失败：{error}")),
                    session_id: Some(session_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    ..Default::default()
                };
            }
        };

        // 权限询问可能先出现在 approvals 里、状态随后才切到 approval：
        // 两个信号任一存在都按「等待确认」处理，避免误判为已完成。
        if snapshot.status == "approval" || !snapshot.approvals.is_empty() {
            if !approval_notified {
                approval_notified = true;
                let mut waiting = live_run.clone();
                waiting.status = "waitingApproval".into();
                waiting.message = Some("等待处理权限询问，请打开会话回答".into());
                let waiting_for_write = waiting.clone();
                let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&waiting_for_write)).await;
                emit_run(&app, task, &waiting);
                if task.notify {
                    AppNotificationService::publish_scheduled(
                        "approval",
                        &task.name,
                        "等待处理权限询问，请打开会话回答",
                        &task.id,
                        &run.id,
                        Some(&session_id),
                    );
                }
            }
            continue;
        }

        match snapshot.status.as_str() {
            "running" | "background" | "stopping" => {
                // 用户回答权限询问后回合继续：把运行记录从「等待确认」恢复为运行中，
                // 并允许下一次询问重新发布通知。
                if approval_notified {
                    approval_notified = false;
                    let mut resumed = live_run.clone();
                    resumed.status = "running".into();
                    resumed.message = Some("继续执行中".into());
                    let resumed_for_write = resumed.clone();
                    let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&resumed_for_write)).await;
                    emit_run(&app, task, &resumed);
                }
                continue;
            }
            "idle" | "interrupted" | "error" => {
                let user_stopped = stop_requested(&task.id, &run.id);
                let (status, message) = match snapshot.status.as_str() {
                    "idle" if user_stopped => ("stopped", Some("已手动停止".to_string())),
                    "idle" => (
                        "completed",
                        Some(summarize(&snapshot).unwrap_or_else(|| "执行完成".to_string())),
                    ),
                    "interrupted" if user_stopped => ("stopped", Some("已手动停止".to_string())),
                    "interrupted" => (
                        "failed",
                        Some(snapshot.error.clone().unwrap_or_else(|| "执行被中断".to_string())),
                    ),
                    _ => (
                        "failed",
                        Some(snapshot.error.clone().unwrap_or_else(|| "Agent 执行失败".to_string())),
                    ),
                };
                let (input_tokens, output_tokens) = usage_tokens(&snapshot);
                let _ = release_session(&session_id, &owner).await;
                return RunOutcome {
                    status: status.into(),
                    message,
                    session_id: Some(session_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    input_tokens,
                    output_tokens,
                    ..Default::default()
                };
            }
            _ => continue,
        }
    }
}

async fn release_session(session_id: &str, owner: &str) -> Result<()> {
    let session_id = session_id.to_string();
    let owner = owner.to_string();
    blocking(move || ai_chat_service::release_process(&session_id, &owner)).await
}

// ---------------------------------------------------------------------------
// 终端接力执行器
// ---------------------------------------------------------------------------

/// 终端 Agent 的轮询分类结果（纯函数，便于单测）。
#[derive(Debug, PartialEq, Eq)]
enum TerminalRunAction {
    Continue,
    WaitingApproval,
    Completed { message: Option<String> },
    Failed { message: String },
    Stopped { message: String },
}

fn classify_terminal_snapshot(
    saw_running: &mut bool,
    idle_streak: &mut u32,
    provider: Option<&str>,
    phase: &str,
    turn_end: Option<&str>,
    pending: usize,
    stop_requested: bool,
) -> TerminalRunAction {
    if stop_requested {
        return TerminalRunAction::Stopped { message: "已手动停止".into() };
    }
    // 待决策卡片与 attention 两个信号任一存在都按「等待确认」处理。
    if pending > 0 || phase == "attention" {
        return TerminalRunAction::WaitingApproval;
    }
    match phase {
        "running" | "background" => {
            *saw_running = true;
            *idle_streak = 0;
            TerminalRunAction::Continue
        }
        "failed" => TerminalRunAction::Failed { message: "Agent 执行失败".into() },
        "completed" => {
            if turn_end == Some("interrupted") {
                TerminalRunAction::Failed { message: "Agent 回合已被中断".into() }
            } else {
                TerminalRunAction::Completed { message: None }
            }
        }
        "ended" => {
            if turn_end == Some("completed") || *saw_running {
                // Stop→completed 可能在一个轮询间隔内被 SessionEnd→ended 覆盖；
                // 进程在完成回合后正常退出不算失败。
                TerminalRunAction::Completed { message: None }
            } else {
                TerminalRunAction::Failed { message: "Agent 会话已结束，未报告完成".into() }
            }
        }
        "idle" => {
            if !*saw_running {
                // 启动期 SessionStart 就是 idle，等任务描述被接受。
                return TerminalRunAction::Continue;
            }
            *idle_streak += 1;
            if *idle_streak < 2 { return TerminalRunAction::Continue; }
            if provider == Some("codex") {
                // Codex 正常完成会写 completed（task_complete）；idle 表示回合被中止。
                TerminalRunAction::Stopped { message: "Agent 回合已中止".into() }
            } else if turn_end == Some("interrupted") {
                TerminalRunAction::Failed { message: "Agent 回合已被中断".into() }
            } else {
                TerminalRunAction::Completed { message: None }
            }
        }
        // unknown 等：绑定可能仍在刷新，继续等（外层有 60 秒无响应兜底）。
        _ => TerminalRunAction::Continue,
    }
}

fn shell_quote(token: &str, terminal_type: &str) -> Result<String> {
    match terminal_type {
        "powershell" | "pwsh" => Ok(format!("'{}'", token.replace('\'', "''"))),
        "bash" | "sh" | "zsh" => Ok(format!("'{}'", token.replace('\'', "'\\''"))),
        other => Err(format!("终端接力暂不支持 {} 终端", other)),
    }
}

fn agent_binary(agent: &str) -> Result<&'static str> {
    match agent {
        "claude" => Ok("claude"),
        "codex" => Ok("codex"),
        "antigravity" => Ok("agy"),
        _ => Err("请选择 Claude、Codex 或 Antigravity".into()),
    }
}

/// Antigravity CLI 的基础启动命令（与前端 `DEFAULT_ANTIGRAVITY_COMMAND` 一致）。
const DEFAULT_ANTIGRAVITY_COMMAND: &str = "agy --dangerously-skip-permissions";

/// Antigravity CLI 不走供应商 / 模型引用：直接使用「Agent 管理」里的基础启动命令，
/// 空值回退到默认的免确认命令。
fn antigravity_launch_command() -> String {
    resolve_antigravity_command(&SettingsService::get_settings().agent_commands.antigravity)
}

fn resolve_antigravity_command(configured: &str) -> String {
    let command = configured.trim();
    if command.is_empty() { DEFAULT_ANTIGRAVITY_COMMAND.to_string() } else { command.to_string() }
}

/// 组装终端里的 Agent 启动命令：供应商引用/裸命令 + 权限参数。
/// 任务描述不进入命令字符串（见 `run_agent_terminal` 的 PTY 注入）。
fn build_terminal_agent_command(
    agent: &str,
    catalog_id: Option<&str>,
    model: Option<&str>,
    terminal_type: &str,
) -> Result<String> {
    // Antigravity 的基础命令自带全部参数（含免确认开关），不再追加供应商或权限参数。
    if agent == "antigravity" {
        return Ok(antigravity_launch_command());
    }
    let head = terminal_command_head(agent, catalog_id, model)?;
    let permissions = ai_permission_service::for_agent(agent)?;
    let args = if agent == "claude" { permissions.claude_args } else { permissions.codex_args };
    let mut parts = vec![head];
    for arg in args {
        parts.push(shell_quote(&arg, terminal_type)?);
    }
    Ok(parts.join(" "))
}

/// 供应商标识 → 终端命令头（不含权限参数）。`llm:` / `codex:` 目录 id 必须剥掉
/// 来源前缀，因为终端 ref 只接受原始供应商主键；`claude:` 走独立 ref。
fn terminal_command_head(
    agent: &str,
    catalog_id: Option<&str>,
    model: Option<&str>,
) -> Result<String> {
    if agent == "antigravity" {
        return Ok(antigravity_launch_command());
    }
    let binary = agent_binary(agent)?;
    let model = model.unwrap_or_default().trim();
    let head = match catalog_id {
        None => binary.to_string(),
        Some(id) if id == format!("default:{agent}") => binary.to_string(),
        Some(id) => {
            let (source, raw) = id
                .split_once(':')
                .ok_or_else(|| "供应商配置无效，请重新选择".to_string())?;
            match (source, agent) {
                ("llm", "claude") => {
                    if model.is_empty() { return Err("所选供应商没有可用模型，请重新选择".into()); }
                    format!(
                        "{}{}:{}",
                        crate::models::llm_provider::CLAUDE_REF_PREFIX,
                        raw,
                        model
                    )
                }
                ("claude", "claude") => {
                    if model.is_empty() {
                        format!(
                            "{}{}",
                            crate::models::llm_provider::CLAUDE_PROVIDER_REF_PREFIX,
                            raw
                        )
                    } else {
                        format!(
                            "{}{}:{}",
                            crate::models::llm_provider::CLAUDE_PROVIDER_REF_PREFIX,
                            raw,
                            model
                        )
                    }
                }
                ("codex", "codex") => {
                    if model.is_empty() { return Err("所选供应商没有可用模型，请重新选择".into()); }
                    format!(
                        "{}{}:{}",
                        crate::services::codex_provider_service::CODEX_REF_PREFIX,
                        raw,
                        model
                    )
                }
                _ => return Err("供应商与 Agent 类型不匹配，请重新选择".into()),
            }
        }
    };
    Ok(head)
}

/// 任务描述的注入前校验：允许斜杠命令与换行，拒绝其余控制字符（Tab/Ctrl/Escape）。
fn normalize_task_prompt(prompt: &str) -> Result<String> {
    let prompt = prompt.replace("\r\n", "\n").replace('\r', "\n");
    if prompt.trim().is_empty() {
        return Err("任务描述不能为空".into());
    }
    if let Some(bad) = prompt.chars().find(|character| *character != '\n' && character.is_control()) {
        return Err(format!(
            "任务描述不能包含换行以外的控制字符（检测到 U+{:04X}），请删除后重试",
            bad as u32
        ));
    }
    Ok(prompt)
}

