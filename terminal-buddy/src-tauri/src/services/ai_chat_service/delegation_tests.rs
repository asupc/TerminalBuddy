use super::*;

struct TestDirGuard {
    dir: PathBuf,
    _lock: std::sync::MutexGuard<'static, ()>,
}

impl Drop for TestDirGuard {
    fn drop(&mut self) {
        crate::services::PathService::set_test_data_dir(None);
        if let Ok(reg) = registry().lock() {
            for cell in reg.values() {
                if cell.path.starts_with(&self.dir) { cell.deleted.store(true, Ordering::Release); }
            }
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn delegation_test_env(tag: &str) -> (TestDirGuard, String) {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let lock = LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|e| e.into_inner());
    let dir = std::env::temp_dir().join(format!("tb-delegation-{tag}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    crate::services::PathService::set_test_data_dir(Some(dir.clone()));
    let owner = format!("deleg-owner-{tag}");
    (TestDirGuard { dir, _lock: lock }, owner)
}

fn create_idle_session(owner: &str, dir: &Path, agent: &str) -> String {
    create(owner, CreateAiSession {
        provider: agent.into(), provider_id: Some(format!("default:{agent}")), project_path: dir.to_string_lossy().into_owned(),
        model: None, reasoning_effort: None, resume_session_id: None,
        plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: Some("default".into()),
    }).unwrap().id
}

fn attach_fake_worker(cell: &Cell) -> mpsc::Receiver<Control> {
    let (tx, rx) = mpsc::channel();
    *cell.control.lock().unwrap() = Some(WorkerHandle {
        id: 777,
        tx: Arc::new(tx),
        signal: Arc::new(WorkerSignal::default()),
    });
    rx
}

fn make_child(owner: &str, dir: &Path, parent_id: &str, task_id: &str, agent: &str, wake_mode: &str, acked: bool) -> String {
    let child_id = create_idle_session(owner, dir, agent);
    let cell = load(&child_id, owner).unwrap();
    {
        let mut data = cell.data.lock().unwrap();
        data.delegated_from = Some(AiDelegationOrigin {
            parent_session_id: parent_id.into(),
            parent_session_title: Some("父任务".into()),
            task_id: task_id.into(),
            role: "implementation".into(),
            wake_mode: wake_mode.into(),
            result_acked: acked,
            client_request_id: None,
        });
        data.hidden_in_list = true;
        data.status = "running".into();
        persist_data(&cell, &data).unwrap();
    }
    {
        let pcell = load(parent_id, owner).unwrap();
        let mut pd = pcell.data.lock().unwrap();
        pd.agents.retain(|a| a.task_id != task_id);
        pd.agents.push(AiAgent {
            task_id: task_id.into(), tool_use_id: None, name: format!("子任务-{task_id}"), model: None,
            description: None, status: "running".into(), task_type: Some("delegated_agent".into()),
            background: true, parent_task_id: None, depth: 1, started_at: chrono::Utc::now().timestamp_millis(),
            ended_at: None, summary: None, duration_ms: None, tool_uses: Some(0), prompt: None,
            current_action: None, last_activity_at: None,
            origin: Some("delegated".into()), provider: Some(agent.into()), child_session_id: Some(child_id.clone()),
            role: Some("implementation".into()), has_pending_approval: false, worktree_isolated: false,
        });
        touch(&mut pd);
        persist_data(&pcell, &pd).unwrap();
    }
    child_id
}

#[test]
fn delegate_task_enforces_max_depth() {
    let guard = crate::services::ai_orchestrator_mcp::register_session_grant("deep-child", "owner", "/tmp", 2);
    let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
    let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_delegate_task", &json!({
        "task": "递归派发", "target": { "agent": "claude" }
    }));
    assert!(is_err);
    assert_eq!(payload["error"], "delegation_depth_exceeded", "{payload}");
}

#[test]
fn child_settlement_wakes_parent_once_and_respects_inline_cap() {
    let (env, owner) = delegation_test_env("wake-once");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let pcell = load(&parent_id, &owner).unwrap();
    let mut parent_rx = attach_fake_worker(&pcell);
    {
        let mut pd = pcell.data.lock().unwrap();
        pd.status = "idle".into();
        persist_data(&pcell, &pd).unwrap();
    }
    // metadata() 内部已是紧凑快照，这里确认 delegated_from 与 hiddenInList 会下发客户端元数据
    {
        let task_id = "task-wake-1";
        let child_id = make_child(&owner, &env.dir, &parent_id, task_id, "antigravity", "async", false);
        let ccell = load(&child_id, &owner).unwrap();
        {
            let mut cd = ccell.data.lock().unwrap();
            cd.messages.push(AiMessage { tool_running: false, id: "a1".into(), role: "assistant".into(),
                text: "已完成登录模块实施，测试通过".into(), created_at: 1, skill_name: None, subagent: None,
                subagent_key: None, model_switch: None, images: Vec::new(), todo: false, system_notice: None,
                agent_provider: Some("antigravity".into()) });
            cd.status = "idle".into();
            touch(&mut cd);
            persist_data(&ccell, &cd).unwrap();
        }
        emit_update(&ccell);

        // 只唤醒一次：父时间线 1 条 delegationWake + 1 次投递，子 origin.result_acked = true
        let pd = pcell.data.lock().unwrap();
        let wake_msgs: Vec<_> = pd.messages.iter().filter(|m| m.system_notice.as_ref().is_some_and(|n| n.kind == "delegationWake")).collect();
        assert_eq!(wake_msgs.len(), 1, "父会话应只收到一次唤醒分隔条");
        assert!(wake_msgs[0].system_notice.as_ref().unwrap().detail.as_deref().unwrap_or("").contains("已完成登录模块实施"));
        assert_eq!(pd.agents.iter().find(|a| a.task_id == task_id).unwrap().status, "completed");
        drop(pd);

        let delivered = parent_rx.try_recv().expect("空闲父会话应收到唤醒投递");
        match delivered {
            Control::Message { text, .. } => {
                assert!(text.contains("已完成登录模块实施"), "{text}");
                assert!(text.contains(task_id));
            }
            other => panic!("期望 Control::Message，实际收到 {:?}", std::mem::discriminant(&other)),
        }
        assert!(load(&child_id, &owner).unwrap().data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);

        // 重复终态回调不再唤醒
        emit_update(&ccell);
        on_delegated_session_event(&ccell);
        assert_eq!(pcell.data.lock().unwrap().messages.iter().filter(|m| m.system_notice.as_ref().is_some_and(|n| n.kind == "delegationWake")).count(), 1);
        assert!(parent_rx.try_recv().is_err());
        let meta = metadata(&child_id, &owner).unwrap();
        assert_eq!(meta.delegated_from.as_ref().unwrap().task_id, task_id);
        assert!(meta.hidden_in_list);
        assert!(!serde_json::to_value(&meta).unwrap().get("providerThreads").is_some(), "provider_threads 绝不下发客户端");
    }

    // 纯函数级 16KB 上限：超长结果转指针而非全文内联
    let origin = AiDelegationOrigin {
        parent_session_id: parent_id.clone(), parent_session_title: None, task_id: "task-big".into(),
        role: "review".into(), wake_mode: "async".into(), result_acked: false, client_request_id: None,
    };
    let big_tail = "TAIL-SHOULD-NOT-BE-INLINED";
    let mut big = "前".repeat(6_000);
    big.push_str(big_tail);
    let (prompt, _) = build_wake_prompt("child-big", &origin, "大结果任务", "completed", &big);
    assert!(prompt.len() < 8_000, "截断后的唤醒 prompt 应明显小于 16KB：{}", prompt.len());
    assert!(prompt.contains("tb_task_status") && prompt.contains("tb_session_read"));
    assert!(!prompt.contains(big_tail));

    // 清理父会话 worker 句柄，避免测试结束后悬挂 mpsc
    *pcell.control.lock().unwrap() = None;
    drop(parent_rx);
}

#[test]
fn wait_mode_upgrades_to_async_on_timeout_or_approval() {
    let (env, owner) = delegation_test_env("wait-upgrade");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let pcell = load(&parent_id, &owner).unwrap();
    let mut parent_rx = attach_fake_worker(&pcell);
    {
        let mut pd = pcell.data.lock().unwrap();
        pd.status = "idle".into();
        persist_data(&pcell, &pd).unwrap();
    }
    let child_id = make_child(&owner, &env.dir, &parent_id, "task-wait-1", "claude", "wait", false);

    // 模拟 wait 遇到审批：升级为 async，且暂不立即唤醒父会话（子任务还在 approval 中）
    {
        let ccell = load(&child_id, &owner).unwrap();
        let mut cd = ccell.data.lock().unwrap();
        cd.status = "approval".into();
        cd.approvals.push(AiApproval { id: "ap-1".into(), method: "canUseTool".into(), details: json!({}) });
        persist_data(&ccell, &cd).unwrap();
        drop(cd);
        emit_update(&ccell);
        assert!(!parent_rx.try_recv().is_ok(), "审批中尚未终态，不应触发完成唤醒");
    }
    delegate_upgrade_wake_async(&child_id, &owner).unwrap();
    let snap = delegated_child_snapshot(&child_id, &owner).unwrap();
    assert_eq!(snap.wake_mode, "async");
    assert!(snap.has_pending_approval);
    assert!(!snap.result_acked);

    // 子会话审批通过后跑完进入终态 -> 自动唤醒一次父会话
    {
        let ccell = load(&child_id, &owner).unwrap();
        let mut cd = ccell.data.lock().unwrap();
        cd.approvals.clear();
        cd.status = "idle".into();
        cd.messages.push(AiMessage { tool_running: false, id: "done1".into(), role: "assistant".into(),
            text: "审批通过，实施已完成".into(), created_at: 2, skill_name: None, subagent: None,
            subagent_key: None, model_switch: None, images: Vec::new(), todo: false, system_notice: None,
            agent_provider: Some("claude".into()) });
        persist_data(&ccell, &cd).unwrap();
    }
    emit_update(&load(&child_id, &owner).unwrap());
    assert!(parent_rx.try_recv().is_ok(), "升级 async 后子任务完成应唤醒父会话");

    // 审批计数同步与待审批推送标记
    let pd = pcell.data.lock().unwrap();
    let agent = pd.agents.iter().find(|a| a.task_id == "task-wait-1").unwrap();
    assert_eq!(agent.status, "completed");
    assert!(!agent.has_pending_approval);
    *pcell.control.lock().unwrap() = None;
    drop(parent_rx);
}

#[test]
fn parent_stop_cascades_to_active_children() {
    let (env, owner) = delegation_test_env("cascade-stop");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let pcell = load(&parent_id, &owner).unwrap();
    let mut parent_rx = attach_fake_worker(&pcell);
    let child_id = make_child(&owner, &env.dir, &parent_id, "task-cascade-1", "claude", "async", false);
    pcell.data.lock().unwrap().status = "running".into();
    let ccell = load(&child_id, &owner).unwrap();
    ccell.data.lock().unwrap().status = "running".into();
    let child_rx = attach_fake_worker(&ccell);

    stop(&parent_id, &owner).unwrap();
    assert!(matches!(parent_rx.try_recv(), Ok(Control::Stop)), "父会话应收到 Stop");
    assert!(matches!(child_rx.try_recv(), Ok(Control::Stop)), "子会话应级联收到 Stop");
    assert_eq!(ccell.data.lock().unwrap().status, "stopping");
    assert!(ccell.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked, "用户停止父会话时应 ack 子结果，防止子中断回调把父会话重新唤醒");

    *pcell.control.lock().unwrap() = None;
    *ccell.control.lock().unwrap() = None;
    drop(parent_rx);
    drop(child_rx);
}

#[test]
fn tools_rpc_roundtrip_and_plan_errors_are_structured() {
    let guard = crate::services::ai_orchestrator_mcp::register_session_grant("s-rpc", "owner", "/tmp", 0);
    let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
    let init = crate::services::ai_orchestrator_mcp::handle_rpc_request(&grant, &json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}
    }), None).unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert!(crate::services::ai_orchestrator_mcp::handle_rpc_request(&grant, &json!({
        "jsonrpc": "2.0", "method": "notifications/initialized"
    }), None).is_none());
    let call = crate::services::ai_orchestrator_mcp::handle_rpc_request(&grant, &json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "tb_task_status", "arguments": { "taskId": "" } }
    }), None).unwrap();
    assert_eq!(call["result"]["isError"], true, "{call}");
    assert!(call["result"]["content"][0]["text"].as_str().unwrap().contains("invalid_argument"));
}

#[test]
fn business_question_summary_distinguishes_questions_from_permissions() {
    let perm = AiApproval { id: "p1".into(), method: "claude/canUseTool".into(), details: json!({ "toolName": "Bash", "command": "cargo test" }) };
    assert_eq!(business_question_summary(&[perm.clone()]), None);
    let exit_plan = AiApproval { id: "p2".into(), method: "claude/canUseTool".into(), details: json!({ "toolName": "ExitPlanMode", "questions": [{ "question": "开始执行？" }] }) };
    assert_eq!(business_question_summary(&[exit_plan]), None);
    let oauth = AiApproval { id: "p3".into(), method: "claude/elicitation".into(), details: json!({ "questions": [{ "question": "授权？" }], "input": { "url": "https://example.com/oauth" } }) };
    assert_eq!(business_question_summary(&[oauth]), None);
    let question = AiApproval { id: "p4".into(), method: "claude/preToolUse".into(), details: json!({ "questions": [{ "id": "q1", "question": "数据库用 SQLite 还是 PostgreSQL？" }] }) };
    let mixed = business_question_summary(&[perm, question]).expect("混合审批中也要能提取业务问题");
    assert!(mixed.contains("SQLite"), "{mixed}");
}

#[test]
fn rate_limit_detection_and_retry_budget_cap() {
    assert!(is_rate_limit_error("API Error: 429 Too Many Requests"));
    assert!(is_rate_limit_error("model is overloaded, please retry"));
    assert!(is_rate_limit_error("Rate limit exceeded for rpm"));
    assert!(!is_rate_limit_error("Syntax error in src/lib.rs at line 12"));
    let key = format!("nonexistent-{}", Uuid::new_v4());
    rate_retry_counts().lock().unwrap().insert(key.clone(), 2);
    assert!(!schedule_rate_limit_retry(&key, "owner"), "重试次数已达 2 次预算上限后不再自动重试");
    rate_retry_counts().lock().unwrap().remove(&key);
}

#[test]
fn worktree_isolation_diff_and_merge_roundtrip() {
    let (env, owner) = delegation_test_env("worktree-merge");
    let repo = env.dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let repo_str = PathService::normalize_child_process_path_str(&repo.to_string_lossy());
    let run_git = |args: &[&str]| -> std::process::Output {
        git_command().args(args).output().expect("执行 git 成功")
    };
    assert!(run_git(&["-C", &repo_str, "init", "-b", "master"]).status.success());
    assert!(run_git(&["-C", &repo_str, "config", "user.email", "test@example.com"]).status.success());
    assert!(run_git(&["-C", &repo_str, "config", "user.name", "Test"]).status.success());
    fs::write(repo.join("README.md"), "initial\n").unwrap();
    assert!(run_git(&["-C", &repo_str, "add", "README.md"]).status.success());
    assert!(run_git(&["-C", &repo_str, "-c", "commit.gpgsign=false", "commit", "-m", "init"]).status.success());

    let created = create(&owner, CreateAiSession {
        provider: "claude".into(), provider_id: Some("default:claude".into()), project_path: repo_str.clone(),
        model: None, reasoning_effort: None, resume_session_id: None,
        plan_mode: false, use_worktree: true, worktree_branch: None, permission_mode: None,
    }).unwrap();
    let id = created.id.clone();
    let wt = created.worktree.clone().expect("应创建 Worktree");
    assert_eq!(wt.base_branch.as_deref(), Some("master"));

    // 在 Worktree 内新增并提交文件
    let wt_path = PathBuf::from(&wt.path);
    fs::write(wt_path.join("feature.rs"), "pub fn hello() -> &'static str { \"hi\" }\n").unwrap();
    assert!(git_command().args(["-C", &wt.path, "add", "feature.rs"]).output().unwrap().status.success());
    assert!(git_command().args(["-C", &wt.path, "-c", "commit.gpgsign=false", "commit", "-m", "add feature"]).output().unwrap().status.success());

    let diff = worktree_diff_detail(&id, &owner).unwrap();
    assert!(diff["diff"].as_str().unwrap_or("").contains("pub fn hello()"), "{diff}");
    assert_eq!(diff["branch"], json!(wt.branch));

    let merged_msg = merge_worktree_into_origin(&id, &owner).unwrap();
    assert!(merged_msg.contains(&wt.branch), "{merged_msg}");
    assert!(repo.join("feature.rs").is_file(), "合并后主仓库应出现 feature.rs");
    assert!(get(&id, &owner).unwrap().worktree.is_none(), "合并完成后 worktree 元数据应清空");
    assert!(!wt_path.exists(), "合并后临时 worktree 目录应被移除");

    cleanup_delegation_test_files(&id, &owner, &env.dir);
}

fn cleanup_delegation_test_files(id: &str, owner: &str, dir: &Path) {
    let _ = load(id, owner).map(|cell| { cell.deleted.store(true, Ordering::Release); });
    let path = dir.join("AiSessions").join(format!("{id}.json"));
    registry().lock().unwrap().remove(&path);
    let _ = fs::remove_file(&path);
}
