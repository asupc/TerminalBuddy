/// 终端接力：在项目目录启动真实 Agent 终端，就绪后把任务描述键入输入框。
/// 状态按终端 Agent 阶段/待决策判定；完成或失败都保留终端，只有超时/手动停止才关闭。
async fn run_agent_terminal(app: AppHandle, task: &ScheduledTask, run: &ScheduledRun) -> RunOutcome {
    let TaskTarget::AgentPrompt { project_name, agent, provider_id, model, prompt } = &task.target else {
        return failed("任务类型不匹配");
    };
    let (project_name, agent, provider_id, model, prompt) =
        (project_name.clone(), agent.clone(), provider_id.clone(), model.clone(), prompt.clone());

    let project_lookup = project_name.clone();
    let project = match blocking(move || find_project(&project_lookup)).await {
        Ok(project) => project,
        Err(error) => return failed(error),
    };
    let project_path = match project_path(&project) {
        Ok(path) => path,
        Err(error) => return failed(error),
    };
    // 先校验描述再建终端，避免非法描述留下一个空跑的终端。
    let prompt = match normalize_task_prompt(&prompt) {
        Ok(prompt) => prompt,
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

    let terminal_type = default_terminal_type();
    let command_agent = agent.clone();
    let command_provider = resolved_provider_id.clone();
    let command_model = model.clone();
    let command_terminal_type = terminal_type.to_string();
    let command = match blocking(move || {
        build_terminal_agent_command(
            &command_agent,
            command_provider.as_deref(),
            command_model.as_deref(),
            &command_terminal_type,
        )
    })
    .await
    {
        Ok(command) => command,
        Err(error) => return failed(error),
    };

    let display_name = format!("定时 · {}", task.name);
    let (owner, actor) = if cfg!(feature = "desktop") {
        (TerminalOwner::Pc, TerminalActor::Pc)
    } else {
        (TerminalOwner::Web, TerminalActor::Web)
    };
    let terminal_app = app.clone();
    let terminal_name = display_name.clone();
    let terminal_group = project_name.clone();
    let terminal_path = project_path.clone();
    let terminal_command = command;
    let terminal_id = match blocking(move || {
        let service = terminal_app.state::<TerminalService>().inner().clone();
        service.create_blank_terminal(
            terminal_type,
            Some(&terminal_name),
            Some(&terminal_group),
            0,
            0,
            Some(&terminal_path),
            Some(&terminal_command),
            true,
            terminal_app.clone(),
            owner,
            TerminalCreator::Desktop,
        )
    })
    .await
    {
        Ok(id) => id,
        Err(error) => return failed(format!("启动终端失败：{error}")),
    };

    set_active_session(&task.id, &run.id, None, Some(terminal_id.clone()));
    emit_created_terminal(&app, &terminal_id);

    let mut live_run = run.clone();
    live_run.terminal_id = Some(terminal_id.clone());
    live_run.agent = Some(agent.clone());
    live_run.provider_name = provider_name.clone();
    live_run.model = model.clone();
    let live_for_write = live_run.clone();
    let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&live_for_write)).await;
    emit_run(&app, task, &live_run);

    // 停止可能发生在终端创建之前；建完立刻补一次检查。
    if stop_requested(&task.id, &run.id) {
        let teardown_app = app.clone();
        let teardown_id = terminal_id.clone();
        let _ = crate::runtime::async_runtime::spawn_blocking(move || {
            teardown_terminal(&teardown_app, &teardown_id, TerminalCloseReason::ScheduledClose);
        })
        .await;
        return RunOutcome {
            status: "stopped".into(),
            message: Some("已手动停止".into()),
            terminal_id: Some(terminal_id),
            agent: Some(agent),
            provider_name,
            model,
            ..Default::default()
        };
    }

    // 等待 Agent 就绪后注入任务描述。不能把描述塞进启动参数：
    // 首条 argv 不经过 REPL 输入框，斜杠命令不会展开。
    let inject_started = std::time::Instant::now();
    // Codex / Antigravity 没有可用的启动阶段信号时，等一小段时间后照常键入。
    let agent_fallback_at = inject_started + std::time::Duration::from_secs(8);
    loop {
        if stop_requested(&task.id, &run.id) {
            let teardown_app = app.clone();
            let teardown_id = terminal_id.clone();
            let _ = crate::runtime::async_runtime::spawn_blocking(move || {
                teardown_terminal(&teardown_app, &teardown_id, TerminalCloseReason::ScheduledClose);
            })
            .await;
            return RunOutcome {
                status: "stopped".into(),
                message: Some("已手动停止".into()),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        }
        if inject_started.elapsed() > std::time::Duration::from_secs(60) {
            return RunOutcome {
                status: "failed".into(),
                message: Some("Agent 未启动或未注册 Hook，请查看终端".into()),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        }
        let Some(snapshot) = terminal_agent_relay::scheduled_snapshot(&app, actor, &terminal_id).await else {
            // 停止先关终端、下一轮才回到循环顶部时，这里也要按停止收尾。
            let stopped_by_user = stop_requested(&task.id, &run.id);
            return RunOutcome {
                status: if stopped_by_user { "stopped".into() } else { "failed".into() },
                message: Some(if stopped_by_user { "已手动停止".into() } else { "终端已关闭".into() }),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        };
        let ready = if agent == "codex" {
            snapshot.provider.is_some() || std::time::Instant::now() >= agent_fallback_at
        } else if agent == "antigravity" {
            // 优先等进程发现链绑定 conversation；新会话可能在首条消息后才有 id，
            // 超时后直接按启动命令已识别出的 Antigravity 就绪处理。
            snapshot.provider.as_deref() == Some("antigravity")
                && (terminal_task_service::current_binding(&terminal_id).is_some()
                    || std::time::Instant::now() >= agent_fallback_at)
        } else {
            snapshot.provider.as_deref() == Some("claude") && snapshot.phase == "idle"
        };
        if ready {
            // SessionStart / 进程发现只代表会话已建立，输入框与 MCP/技能初始化可能还在跑；
            // 留一段时间再键入，过早写入会落进尚未挂载的输入框。
            tokio::time::sleep(std::time::Duration::from_millis(if agent == "antigravity" { 2_500 } else { 1_500 })).await;
            if stop_requested(&task.id, &run.id) {
                let teardown_app = app.clone();
                let teardown_id = terminal_id.clone();
                let _ = crate::runtime::async_runtime::spawn_blocking(move || {
                    teardown_terminal(&teardown_app, &teardown_id, TerminalCloseReason::ScheduledClose);
                })
                .await;
                return RunOutcome {
                    status: "stopped".into(),
                    message: Some("已手动停止".into()),
                    terminal_id: Some(terminal_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    ..Default::default()
                };
            }
            if let Err(error) =
                terminal_agent_relay::submit_task_prompt(&app, actor, &terminal_id, &prompt).await
            {
                let stopped_by_user = stop_requested(&task.id, &run.id);
                return RunOutcome {
                    status: if stopped_by_user { "stopped".into() } else { "failed".into() },
                    message: Some(if stopped_by_user {
                        "已手动停止".into()
                    } else {
                        format!("提交任务描述失败：{}", error.message())
                    }),
                    terminal_id: Some(terminal_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    ..Default::default()
                };
            }
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }

    let timeout = std::time::Duration::from_secs(task.timeout_minutes.max(1) as u64 * 60);
    let started = std::time::Instant::now();
    let injected_at = std::time::Instant::now();
    let mut saw_running = false;
    let mut idle_streak = 0u32;
    let mut approval_notified = false;
    let mut last_summary: Option<String> = None;

    loop {
        tokio::time::sleep(std::time::Duration::from_secs(POLL_SECONDS)).await;
        if started.elapsed() > timeout {
            let teardown_app = app.clone();
            let teardown_id = terminal_id.clone();
            let _ = crate::runtime::async_runtime::spawn_blocking(move || {
                teardown_terminal(&teardown_app, &teardown_id, TerminalCloseReason::ScheduledClose);
            })
            .await;
            return RunOutcome {
                status: "timeout".into(),
                message: Some(format!("执行超时（{} 分钟），已停止", task.timeout_minutes)),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        }
        if stop_requested(&task.id, &run.id) {
            let teardown_app = app.clone();
            let teardown_id = terminal_id.clone();
            let _ = crate::runtime::async_runtime::spawn_blocking(move || {
                teardown_terminal(&teardown_app, &teardown_id, TerminalCloseReason::ScheduledClose);
            })
            .await;
            return RunOutcome {
                status: "stopped".into(),
                message: Some("已手动停止".into()),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        }
        let Some(snapshot) = terminal_agent_relay::scheduled_snapshot(&app, actor, &terminal_id).await else {
            return RunOutcome {
                status: "stopped".into(),
                message: Some("终端已关闭".into()),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        };
        if let Some(text) = &snapshot.last_assistant_message {
            last_summary = Some(text.clone());
        }
        let action = classify_terminal_snapshot(
            &mut saw_running,
            &mut idle_streak,
            snapshot.provider.as_deref(),
            &snapshot.phase,
            snapshot.turn_end.as_deref(),
            snapshot.pending_decision_count,
            false,
        );
        // 注入后 60 秒还没进入 running：描述可能没被接受（Hook 失效/输入没落进
        // 输入框），不能一直挂到 timeout_minutes。
        if matches!(action, TerminalRunAction::Continue)
            && !saw_running
            && injected_at.elapsed() > std::time::Duration::from_secs(60)
        {
            return RunOutcome {
                status: "failed".into(),
                message: Some("Agent 未响应任务描述，请查看终端".into()),
                terminal_id: Some(terminal_id),
                agent: Some(agent),
                provider_name,
                model,
                ..Default::default()
            };
        }
        match action {
            TerminalRunAction::Continue => {
                if approval_notified && snapshot.phase == "running" {
                    approval_notified = false;
                    let mut resumed = live_run.clone();
                    resumed.status = "running".into();
                    resumed.message = Some("继续执行中".into());
                    let resumed_for_write = resumed.clone();
                    let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&resumed_for_write)).await;
                    emit_run(&app, task, &resumed);
                }
            }
            TerminalRunAction::WaitingApproval => {
                if !approval_notified {
                    approval_notified = true;
                    let mut waiting = live_run.clone();
                    waiting.status = "waitingApproval".into();
                    waiting.message = Some("等待处理权限询问，请在终端中回答".into());
                    let waiting_for_write = waiting.clone();
                    let _ = crate::runtime::async_runtime::spawn_blocking(move || update_run(&waiting_for_write)).await;
                    emit_run(&app, task, &waiting);
                    if task.notify {
                        AppNotificationService::publish_scheduled(
                            "approval",
                            &task.name,
                            "等待处理权限询问，请在终端中回答",
                            &task.id,
                            &run.id,
                            None,
                        );
                    }
                }
            }
            TerminalRunAction::Completed { message } => {
                let (input_tokens, output_tokens) = terminal_usage(&terminal_id).await;
                return RunOutcome {
                    status: "completed".into(),
                    message: Some(message.or(last_summary).unwrap_or_else(|| "执行完成".to_string())),
                    terminal_id: Some(terminal_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    input_tokens,
                    output_tokens,
                    ..Default::default()
                };
            }
            TerminalRunAction::Failed { message } => {
                let (input_tokens, output_tokens) = terminal_usage(&terminal_id).await;
                return RunOutcome {
                    status: "failed".into(),
                    message: Some(message),
                    terminal_id: Some(terminal_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    input_tokens,
                    output_tokens,
                    ..Default::default()
                };
            }
            TerminalRunAction::Stopped { message } => {
                let (input_tokens, output_tokens) = terminal_usage(&terminal_id).await;
                return RunOutcome {
                    status: "stopped".into(),
                    message: Some(message),
                    terminal_id: Some(terminal_id),
                    agent: Some(agent),
                    provider_name,
                    model,
                    input_tokens,
                    output_tokens,
                    ..Default::default()
                };
            }
        }
    }
}

async fn terminal_usage(terminal_id: &str) -> (Option<u64>, Option<u64>) {
    let id = terminal_id.to_string();
    match blocking(move || agent_usage_service::usage(&id)).await {
        Ok(Some(usage)) => (usage.total.input_tokens, usage.total.output_tokens),
        _ => (None, None),
    }
}

async fn run_profile(app: AppHandle, task: &ScheduledTask, _run: &ScheduledRun) -> RunOutcome {
    let TaskTarget::ProjectProfile { project_name, profile_id, auto_close_minutes } = &task.target else {
        return failed("任务类型不匹配");
    };
    let (project_name, profile_id, auto_close_minutes) =
        (project_name.clone(), profile_id.clone(), *auto_close_minutes);

    let profile = match blocking(move || ProfileService::get_profile(&profile_id)).await {
        Ok(profile) => profile,
        Err(_) => return failed("所选终端配置已删除，请编辑任务"),
    };
    let normalized_group = if profile.group.trim().is_empty() { "默认" } else { profile.group.as_str() };
    if normalized_group != project_name {
        return failed("终端配置不属于所选项目，请编辑任务");
    }
    let project = match blocking(move || find_project(&project_name)).await {
        Ok(project) => project,
        Err(error) => return failed(error),
    };
    let project_path = match project_path(&project) {
        Ok(path) => path,
        Err(error) => return failed(error),
    };

    let display_name = format!("定时 · {}", task.name);
    let terminal_app = app.clone();
    let terminal_profile = profile.id.clone();
    let owner = if cfg!(feature = "desktop") { TerminalOwner::Pc } else { TerminalOwner::Web };
    let terminal_id = match blocking(move || {
        let service = terminal_app.state::<TerminalService>().inner().clone();
        service.create_terminal(
            &terminal_profile,
            Some(&display_name),
            None,
            None,
            0,
            0,
            Some(&project_path),
            false,
            terminal_app.clone(),
            owner,
            TerminalCreator::Desktop,
        )
    })
    .await
    {
        Ok(id) => id,
        Err(error) => return failed(format!("启动终端失败：{error}")),
    };

    set_active_session(&task.id, &_run.id, None, Some(terminal_id.clone()));
    emit_created_terminal(&app, &terminal_id);

    if auto_close_minutes > 0 {
        let close_app = app.clone();
        let close_terminal = terminal_id.clone();
        crate::runtime::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(auto_close_minutes as u64 * 60)).await;
            let _ = crate::runtime::async_runtime::spawn_blocking(move || {
                teardown_terminal(&close_app, &close_terminal, TerminalCloseReason::ScheduledClose)
            })
            .await;
        });
    }

    RunOutcome {
        status: "started".into(),
        message: Some("终端已启动".into()),
        terminal_id: Some(terminal_id),
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

