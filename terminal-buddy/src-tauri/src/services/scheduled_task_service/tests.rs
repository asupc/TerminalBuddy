use super::*;

fn fixed_task(schedule: TaskSchedule) -> ScheduledTask {
    ScheduledTask {
        id: Uuid::new_v4().to_string(),
        name: "测试任务".into(),
        enabled: true,
        timezone: "Asia/Shanghai".into(),
        schedule,
        target: TaskTarget::ProjectProfile {
            project_name: "TerminalBuddy".into(),
            profile_id: "p1".into(),
            auto_close_minutes: 0,
        },
        notify: true,
        timeout_minutes: 30,
        created_at: 0,
        updated_at: 0,
        last_scheduled_at: None,
        last_run_at: None,
    }
}

fn utc(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(year, month, day, hour, minute, 0).unwrap()
}

#[test]
fn cron_next_run_respects_task_timezone() {
    let schedule = TaskSchedule::Cron { expression: "0 9 * * *".into() };
    let after = utc(2026, 11, 17, 0, 0);
    let shanghai = parse_timezone("Asia/Shanghai").unwrap();
    let utc_zone = parse_timezone("UTC").unwrap();
    let in_shanghai = next_after(&schedule, after, shanghai).unwrap();
    let in_utc = next_after(&schedule, after, utc_zone).unwrap();
    // 北京时间 09:00 = 01:00 UTC；UTC 09:00 = 09:00 UTC，相差 8 小时。
    assert_eq!(in_shanghai, utc(2026, 11, 17, 1, 0));
    assert_eq!(in_utc, utc(2026, 11, 17, 9, 0));
    assert_eq!(in_utc - in_shanghai, Duration::hours(8));
}

#[test]
fn standard_crontab_weekdays_are_translated() {
    let shanghai = parse_timezone("Asia/Shanghai").unwrap();
    // 标准 crontab：1 = 周一 .. 5 = 周五。周五 18:00 之后下一工作日是周一 09:00。
    let weekdays = TaskSchedule::Cron { expression: "0 9 * * 1-5".into() };
    let next = next_after(&weekdays, utc(2026, 11, 13, 10, 0), shanghai).unwrap();
    assert_eq!(next, utc(2026, 11, 16, 1, 0));

    // 标准 crontab：7 = 周日。周六 18:00 之后下一次是周日 09:00。
    let sunday = TaskSchedule::Cron { expression: "0 9 * * 7".into() };
    let next = next_after(&sunday, utc(2026, 11, 14, 10, 0), shanghai).unwrap();
    assert_eq!(next, utc(2026, 11, 15, 1, 0));
}

#[test]
fn missed_occurrence_outside_grace_is_skipped() {
    let mut task = fixed_task(TaskSchedule::Cron { expression: "0 9 * * *".into() });
    task.created_at = utc(2026, 11, 15, 0, 0).timestamp_millis();
    task.last_scheduled_at = Some(task.created_at);
    let now = utc(2026, 11, 17, 12, 0);
    let (_, should_run) = due_occurrence(&task, now).unwrap();
    // 最近一次是北京时间今天 09:00，已经过去 11 小时，超出 5 分钟宽限。
    assert!(!should_run);
    // 锚点推进后同一时刻不会重复触发。
    task.last_scheduled_at = Some(now.timestamp_millis());
    assert!(due_occurrence(&task, now).is_none());
}

#[test]
fn hourly_task_does_not_burst_after_downtime() {
    let mut task = fixed_task(TaskSchedule::Cron { expression: "0 * * * *".into() });
    task.created_at = utc(2026, 11, 17, 0, 30).timestamp_millis();
    task.last_scheduled_at = Some(task.created_at);
    // 停机 6 小时：只返回一次决策且不补跑，不会逐个补跑 06:00 之前的时刻。
    let (_, should_run) = due_occurrence(&task, utc(2026, 11, 17, 6, 10)).unwrap();
    assert!(!should_run);
    // 宽限期内的最近一次仍然执行。
    let (latest, should_run) = due_occurrence(&task, utc(2026, 11, 17, 6, 3)).unwrap();
    assert_eq!(latest, utc(2026, 11, 17, 6, 0));
    assert!(should_run);
}

#[test]
fn once_task_consumes_and_stops_repeating() {
    let shanghai = parse_timezone("Asia/Shanghai").unwrap();
    let run_at = "2026-11-20T09:30";
    let at = once_as_utc(run_at, shanghai).unwrap();
    let mut task = fixed_task(TaskSchedule::Once { run_at: run_at.into() });
    task.created_at = (at - Duration::hours(1)).timestamp_millis();
    let (latest, should_run) = due_occurrence(&task, at + Duration::minutes(1)).unwrap();
    assert_eq!(latest, at);
    assert!(should_run);

    // 模拟 tick：锚点推进到计划时刻，并把仅一次任务停用。
    task.last_scheduled_at = Some(latest.timestamp_millis());
    task.enabled = false;
    assert!(due_occurrence(&task, at + Duration::minutes(10)).is_none());
}

#[test]
fn manual_run_dedup_within_five_seconds() {
    assert!(manual_run_allowed(None, 10_000));
    assert!(!manual_run_allowed(Some(10_000), 14_999));
    assert!(manual_run_allowed(Some(10_000), 15_000));
}

#[test]
fn concurrency_skip_policy() {
    assert_eq!(run_admission(false, 0), RunAdmission::Allowed);
    assert_eq!(run_admission(false, 2), RunAdmission::Allowed);
    assert_eq!(run_admission(true, 0), RunAdmission::TaskRunning);
    assert_eq!(run_admission(false, 3), RunAdmission::GlobalLimit);
}

fn test_data_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "terminal-buddy-scheduled-{name}-{}",
        Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    PathService::set_test_data_dir(Some(dir.clone()));
    dir
}

fn cleanup(dir: &Path) {
    PathService::set_test_data_dir(None);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn versioned_tasks_file_reads_legacy_array() {
    let dir = test_data_dir("legacy");
    let tasks_dir = dir.join("ScheduledTasks");
    fs::create_dir_all(&tasks_dir).unwrap();
    let task = fixed_task(TaskSchedule::Cron { expression: "0 9 * * *".into() });
    // 旧版本是无包装的数组。
    fs::write(
        tasks_dir.join("tasks.json"),
        serde_json::to_vec(&vec![task.clone()]).unwrap(),
    )
    .unwrap();
    let loaded = load_defs().unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].id, task.id);

    // 版本化包装同样可读。
    let file = TasksFile { version: 1, tasks: vec![task.clone()] };
    fs::write(tasks_dir.join("tasks.json"), serde_json::to_vec(&file).unwrap()).unwrap();
    assert_eq!(load_defs().unwrap().len(), 1);
    cleanup(&dir);
}

#[test]
fn runs_are_capped_at_100() {
    let dir = test_data_dir("runs");
    let task = fixed_task(TaskSchedule::Cron { expression: "0 9 * * *".into() });
    for index in 0..105 {
        let mut run = new_run(&task, "scheduled");
        run.id = format!("run-{index}");
        run.started_at = index;
        append_run(&run);
    }
    let runs = read_runs(&task.id);
    assert_eq!(runs.len(), MAX_RUNS_PER_TASK);
    assert_eq!(runs.first().unwrap().id, "run-5");
    assert_eq!(runs.last().unwrap().id, "run-104");
    cleanup(&dir);
}

#[test]
fn next_run_resets_after_schedule_edit() {
    let dir = test_data_dir("edit");
    let projects = vec![crate::commands::profile::Project {
        name: "TerminalBuddy".into(),
        path: dir.to_string_lossy().to_string(),
        pinned: false,
        startup_command: String::new(),
        enabled_agents: Default::default(),
    }];
    let profiles = vec![crate::models::Profile {
        id: "p1".into(),
        name: "开发环境".into(),
        group: "TerminalBuddy".into(),
        terminal_type: "cmd".into(),
        startup_path: String::new(),
        startup_commands: Vec::new(),
        environment_variables: Default::default(),
        color_theme: "dark-default".into(),
        tab_color: None,
        window_size: None,
        ssh_host: None,
        ssh_port: None,
        ssh_user: None,
        ssh_auth_type: None,
        ssh_key_path: None,
        ssh_password: None,
        docker_container_id: None,
        docker_container_name: None,
        k8s_namespace: None,
        k8s_pod_name: None,
        k8s_container_name: None,
        mstsc_host: None,
        mstsc_port: None,
        mstsc_user: None,
        mstsc_password: None,
        mstsc_resolution: None,
        created_at: String::new(),
        last_used_at: None,
        pinned: false,
    }];
    let target = TaskTarget::ProjectProfile {
        project_name: "TerminalBuddy".into(),
        profile_id: "p1".into(),
        auto_close_minutes: 0,
    };
    let make_input = |id: Option<String>, expression: &str| ScheduledTaskInput {
        id,
        name: "测试任务".into(),
        enabled: true,
        timezone: "Asia/Shanghai".into(),
        schedule: TaskSchedule::Cron { expression: expression.into() },
        target: target.clone(),
        notify: None,
        timeout_minutes: None,
    };
    let (created, is_new) = persist_save(make_input(None, "0 9 * * *"), &projects, &profiles, 1_000).unwrap();
    assert!(is_new);
    // 把锚点改到很久以前，模拟历史任务。
    {
        let _guard = store_lock().lock().unwrap();
        let mut tasks = load_defs().unwrap();
        tasks[0].last_scheduled_at = Some(0);
        save_defs(&tasks).unwrap();
    }
    let (updated, is_new) = persist_save(
        make_input(Some(created.id.clone()), "30 10 * * *"),
        &projects,
        &profiles,
        2_000_000_000_000,
    )
    .unwrap();
    assert!(!is_new);
    assert_eq!(updated.last_scheduled_at, Some(2_000_000_000_000));
    // 修改调度后从当前时刻重新计算，下次执行一定在未来。
    assert!(next_run_at(&updated, Utc.timestamp_millis_opt(2_000_000_000_000).unwrap())
        .is_some_and(|next| next > 2_000_000_000_000));
    // Enabling from the edit dialog must use the same fresh anchor as the quick toggle.
    let mut disabled = make_input(Some(updated.id.clone()), "30 10 * * *");
    disabled.enabled = false;
    persist_save(disabled, &projects, &profiles, 2_000_000_010_000).unwrap();
    let (reenabled, _) = persist_save(
        make_input(Some(updated.id.clone()), "30 10 * * *"), &projects, &profiles, 2_000_000_020_000,
    ).unwrap();
    let now = Utc::now();
    let recent_at = now - Duration::seconds(30);
    let schedule = TaskSchedule::Once { run_at: recent_at.with_timezone(&chrono_tz::Asia::Shanghai)
        .format("%Y-%m-%dT%H:%M:%S").to_string() };
    let mut once_input = make_input(None, "* * * * *");
    once_input.schedule = schedule.clone();
    once_input.enabled = false;
    let (once_task, _) = persist_save(once_input, &projects, &profiles, now.timestamp_millis()).unwrap();
    {
        let _guard = store_lock().lock().unwrap();
        let mut tasks = load_defs().unwrap();
        let task = tasks.iter_mut().find(|task| task.id == once_task.id).unwrap();
        let TaskSchedule::Once { run_at } = &task.schedule else { unreachable!() };
        task.last_scheduled_at = Some(once_as_utc(run_at, chrono_tz::Asia::Shanghai).unwrap().timestamp_millis());
        save_defs(&tasks).unwrap();
    }
    let mut reenabling_once = make_input(Some(once_task.id), "* * * * *");
    reenabling_once.schedule = schedule;
    let replay = persist_save(reenabling_once, &projects, &profiles, now.timestamp_millis());
    cleanup(&dir);
    assert_eq!(reenabled.last_scheduled_at, Some(2_000_000_020_000));
    assert!(replay.is_err(), "the edit dialog must not replay a consumed once run either");
}

#[test]
fn terminal_command_head_strips_catalog_source_prefix() {
    assert_eq!(
        terminal_command_head("claude", Some("llm:abc-123"), Some("deepseek-v4.1-flash")).unwrap(),
        "__TB_CLAUDE_REF__:abc-123:deepseek-v4.1-flash"
    );
    assert_eq!(
        terminal_command_head("codex", Some("codex:abc-123"), Some("gpt-5-codex")).unwrap(),
        "__TB_CODEX_REF__:abc-123:gpt-5-codex"
    );
    assert_eq!(
        terminal_command_head("claude", Some("claude:abc-123"), Some("opus")).unwrap(),
        "__TB_CLAUDE_PROVIDER_REF__:abc-123:opus"
    );
    // Claude 订阅供应商允许空模型（目录里存在「服务端默认模型」）。
    assert_eq!(
        terminal_command_head("claude", Some("claude:abc-123"), None).unwrap(),
        "__TB_CLAUDE_PROVIDER_REF__:abc-123"
    );
    assert_eq!(terminal_command_head("claude", Some("default:claude"), None).unwrap(), "claude");
    assert_eq!(terminal_command_head("codex", Some("default:codex"), None).unwrap(), "codex");
    assert_eq!(terminal_command_head("claude", None, None).unwrap(), "claude");
    // 供应商与 Agent 不匹配、llm/codex 缺模型都必须明确报错。
    assert!(terminal_command_head("codex", Some("llm:abc"), Some("m")).is_err());
    assert!(terminal_command_head("claude", Some("llm:abc"), None).is_err());
    assert!(terminal_command_head("claude", Some("codex:abc"), Some("m")).is_err());
}

#[test]
fn antigravity_command_uses_configured_base_or_default() {
    assert_eq!(resolve_antigravity_command(""), DEFAULT_ANTIGRAVITY_COMMAND);
    assert_eq!(resolve_antigravity_command("   "), DEFAULT_ANTIGRAVITY_COMMAND);
    assert_eq!(
        resolve_antigravity_command("agy --model gemini-3.1-pro-high"),
        "agy --model gemini-3.1-pro-high"
    );
}

#[test]
fn shell_quote_handles_both_shell_families() {
    assert_eq!(shell_quote("a b", "powershell").unwrap(), "'a b'");
    assert_eq!(shell_quote("it's", "pwsh").unwrap(), "'it''s'");
    assert_eq!(shell_quote("it's", "bash").unwrap(), "'it'\\''s'");
    assert!(shell_quote("x", "cmd").is_err());
}

#[test]
fn task_prompt_allows_slash_and_rejects_control_chars() {
    assert_eq!(normalize_task_prompt("/git-commit-helper").unwrap(), "/git-commit-helper");
    assert_eq!(normalize_task_prompt("!echo hi").unwrap(), "!echo hi");
    assert_eq!(normalize_task_prompt("a\r\nb\rc").unwrap(), "a\nb\nc");
    assert_eq!(normalize_task_prompt(&"x".repeat(8_000)).unwrap().len(), 8_000);
    assert!(normalize_task_prompt("  ").is_err());
    assert!(normalize_task_prompt("a\u{3}b").is_err());
    assert!(normalize_task_prompt("a\tb").is_err());
}

#[test]
fn terminal_classifier_handles_completion_interruption_and_stop() {
    // stop 优先于一切。
    assert_eq!(
        classify_terminal_snapshot(&mut true, &mut 0, Some("claude"), "running", None, 0, true),
        TerminalRunAction::Stopped { message: "已手动停止".into() }
    );
    // 待决策 / attention 两种信号都算等待确认。
    assert_eq!(
        classify_terminal_snapshot(&mut true, &mut 0, Some("claude"), "running", None, 1, false),
        TerminalRunAction::WaitingApproval
    );
    assert_eq!(
        classify_terminal_snapshot(&mut true, &mut 0, Some("claude"), "attention", None, 0, false),
        TerminalRunAction::WaitingApproval
    );
    // running 记住「已开始」，unknown 不应误判完成。
    let mut saw_running = false;
    let mut idle_streak = 0;
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "running", None, 0, false),
        TerminalRunAction::Continue
    );
    assert!(saw_running);
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "unknown", None, 0, false),
        TerminalRunAction::Continue
    );
    // completed：正常完成；带 interrupted 标记视为失败。
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "completed", None, 0, false),
        TerminalRunAction::Completed { message: None }
    );
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "completed", Some("interrupted"), 0, false),
        TerminalRunAction::Failed { message: "Agent 回合已被中断".into() }
    );
    // ended：完成回合后进程退出算完成；从没 running 过才算失败。
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "ended", None, 0, false),
        TerminalRunAction::Completed { message: None }
    );
    assert_eq!(
        classify_terminal_snapshot(&mut false, &mut 0, Some("claude"), "ended", None, 0, false),
        TerminalRunAction::Failed { message: "Agent 会话已结束，未报告完成".into() }
    );
    // idle：启动期 idle 继续等；Claude 连续两轮才算完成。
    let mut not_started = false;
    let mut idle_zero = 0;
    assert_eq!(
        classify_terminal_snapshot(&mut not_started, &mut idle_zero, Some("claude"), "idle", None, 0, false),
        TerminalRunAction::Continue
    );
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "idle", None, 0, false),
        TerminalRunAction::Continue
    );
    assert_eq!(
        classify_terminal_snapshot(&mut saw_running, &mut idle_streak, Some("claude"), "idle", None, 0, false),
        TerminalRunAction::Completed { message: None }
    );
    // Codex 正常完成写 completed；idle 是回合中止。
    let mut codex_running = true;
    let mut codex_idle = 0;
    assert_eq!(
        classify_terminal_snapshot(&mut codex_running, &mut codex_idle, Some("codex"), "idle", None, 0, false),
        TerminalRunAction::Continue
    );
    assert_eq!(
        classify_terminal_snapshot(&mut codex_running, &mut codex_idle, Some("codex"), "idle", None, 0, false),
        TerminalRunAction::Stopped { message: "Agent 回合已中止".into() }
    );
    // Claude 中断后落在 idle：不算成功。
    assert_eq!(
        classify_terminal_snapshot(&mut true, &mut 1, Some("claude"), "idle", Some("interrupted"), 0, false),
        TerminalRunAction::Failed { message: "Agent 回合已被中断".into() }
    );
}

#[test]
fn repeated_enable_request_keeps_the_unconsumed_schedule_anchor() {
    let dir = test_data_dir("enable-idempotency");
    let mut task = fixed_task(TaskSchedule::Cron { expression: "* * * * *".into() });
    task.last_scheduled_at = Some(1_000);
    save_defs(&[task.clone()]).unwrap();
    let saved = persist_enabled(&task.id, true, 200_000).unwrap();
    cleanup(&dir);
    assert_eq!(saved.last_scheduled_at, Some(1_000), "retrying enable must not skip due occurrences");
}

#[test]
fn enabling_an_expired_once_task_is_rejected_without_writing_an_unschedulable_task() {
    let dir = test_data_dir("enable-expired-once");
    let mut task = fixed_task(TaskSchedule::Once { run_at: "2026-11-20T17:00".into() });
    task.enabled = false;
    save_defs(&[task.clone()]).unwrap();
    let now = utc(2026, 11, 20, 9, 5);
    let result = persist_enabled(&task.id, true, now.timestamp_millis());
    let stored = load_defs().unwrap();
    cleanup(&dir);
    assert!(result.is_err(), "an expired once task otherwise stays enabled forever without a next run");
    assert!(!stored[0].enabled);
}

#[test]
fn enabling_a_future_once_task_keeps_it_schedulable() {
    let dir = test_data_dir("enable-future-once");
    let mut task = fixed_task(TaskSchedule::Once { run_at: "2026-11-20T17:10".into() });
    task.enabled = false;
    save_defs(&[task.clone()]).unwrap();
    let now = utc(2026, 11, 20, 9, 5);
    let saved = persist_enabled(&task.id, true, now.timestamp_millis()).unwrap();
    cleanup(&dir);
    assert!(saved.enabled);
    assert_eq!(next_run_at(&saved, now), Some(utc(2026, 11, 20, 9, 10).timestamp_millis()));
}

#[test]
fn enabling_a_recent_once_task_does_not_orphan_its_unconsumed_occurrence() {
    let dir = test_data_dir("enable-recent-once");
    let mut task = fixed_task(TaskSchedule::Once { run_at: "2026-11-20T17:00:00".into() });
    task.enabled = false;
    save_defs(&[task.clone()]).unwrap();
    let at = utc(2026, 11, 20, 9, 0);
    let now = at + Duration::seconds(30);
    let saved = persist_enabled(&task.id, true, now.timestamp_millis()).unwrap();
    cleanup(&dir);
    assert_eq!(saved.last_scheduled_at, Some(at.timestamp_millis() - 1));
    assert_eq!(due_occurrence(&saved, now), Some((at, true)));
}

#[test]
fn reenabling_a_consumed_once_run_does_not_replay_it_within_the_grace_window() {
    let dir = test_data_dir("enable-consumed-once");
    let at = utc(2026, 11, 20, 9, 0);
    let mut task = fixed_task(TaskSchedule::Once { run_at: "2026-11-20T17:00:00".into() });
    task.enabled = false;
    task.last_scheduled_at = Some(at.timestamp_millis());
    save_defs(&[task.clone()]).unwrap();
    let result = persist_enabled(&task.id, true, (at + Duration::seconds(30)).timestamp_millis());
    let stored = load_defs().unwrap();
    cleanup(&dir);
    assert!(result.is_err());
    assert!(!stored[0].enabled);
    assert_eq!(stored[0].last_scheduled_at, task.last_scheduled_at);
}
