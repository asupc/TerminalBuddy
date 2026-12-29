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
    assert!(prompt.contains("tb_session_read"));
    assert!(prompt.contains("child-big") && prompt.contains("task-big"));
    assert!(!prompt.contains("tb_task_status"), "完整结果应交由新子代理按需读取，不引导主控查询全文");
    assert!(!prompt.contains(big_tail));

    // 清理父会话 worker 句柄，避免测试结束后悬挂 mpsc
    *pcell.control.lock().unwrap() = None;
    drop(parent_rx);
}

#[test]
fn child_progress_updates_do_not_wake_or_feed_waiting_messages_to_parent() {
    use crate::services::ai_orchestrator_mcp::{execute_tool, McpSessionGrant};
    let (env, owner) = delegation_test_env("progress-no-wake");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&parent);
    let child_id = make_child(&owner, &env.dir, &parent_id, "progress-task", "claude", "async", false);
    let child = load(&child_id, &owner).unwrap();
    let grant = McpSessionGrant {
        token: String::new(), session_id: parent_id, owner: owner.clone(),
        project_path: env.dir.to_string_lossy().into_owned(), depth: 0,
    };
    for (index, status) in ["running", "background", "approval", "running"].iter().enumerate() {
        {
            let mut data = child.data.lock().unwrap();
            data.status = (*status).into();
            data.approvals.clear();
            if *status == "approval" {
                data.approvals.push(AiApproval { id: "tool-approval".into(), method: "canUseTool".into(), details: json!({}) });
            }
            data.messages.push(AiMessage {
                id: format!("progress-{index}"), role: "tool".into(), text: format!("实施进度 {index}"),
                tool_running: true, created_at: index as i64, skill_name: None, subagent: None,
                subagent_key: None, model_switch: None, images: Vec::new(), todo: false,
                system_notice: None, agent_provider: Some("claude".into()),
            });
            touch(&mut data);
            persist_data(&child, &data).unwrap();
        }
        emit_update(&child);
        on_delegated_session_event(&child);
        assert!(parent_rx.try_recv().is_err(), "子任务 {status} 的进度不得投递主控消息");
        assert_eq!(parent.data.lock().unwrap().status, "idle");
        assert!(!child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
        let (payload, is_err) = execute_tool(&grant, "tb_task_status", &json!({"taskId":"progress-task"}));
        assert!(!is_err, "{payload}");
        let next = payload["next"].as_str().unwrap();
        assert!(next.contains("final 通道"), "{payload}");
        assert!(next.contains("不能用 commentary"), "{payload}");
        assert!(parent_rx.try_recv().is_err(), "读取运行中状态也不得唤醒主控");
    }
    assert!(!parent.data.lock().unwrap().messages.iter().any(|m|
        m.system_notice.as_ref().is_some_and(|n| n.kind == "delegationWake")
    ));
    {
        let mut data = child.data.lock().unwrap();
        data.status = "idle".into();
        for message in &mut data.messages { message.tool_running = false; }
        touch(&mut data);
        persist_data(&child, &data).unwrap();
    }
    emit_update(&child);
    on_delegated_session_event(&child);
    assert!(matches!(parent_rx.try_recv(), Ok(Control::Message { .. })), "终态才投递结果");
    assert!(parent_rx.try_recv().is_err(), "完成结果只投递一次");
    assert!(child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
    *parent.control.lock().unwrap() = None;
}

#[test]
fn reading_inflight_child_with_out_of_range_offset_yields_without_waking_parent() {
    use crate::services::ai_orchestrator_mcp::{execute_tool, McpSessionGrant};
    let (env, owner) = delegation_test_env("read-no-poll");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&parent);
    let child_id = make_child(&owner, &env.dir, &parent_id, "read-task", "claude", "async", false);
    let child = load(&child_id, &owner).unwrap();
    {
        let mut data = child.data.lock().unwrap();
        for index in 0..6 {
            data.messages.push(AiMessage {
                id: format!("tool-{index}"), role: "tool".into(), text: "进度\"\\\n".repeat(4_000),
                tool_running: true, created_at: index, skill_name: None, subagent: None,
                subagent_key: None, model_switch: None, images: Vec::new(), todo: false,
                system_notice: None, agent_provider: Some("claude".into()),
            });
        }
        persist_data(&child, &data).unwrap();
    }
    let grant = McpSessionGrant {
        token: String::new(), session_id: parent_id, owner: owner.clone(),
        project_path: env.dir.to_string_lossy().into_owned(), depth: 0,
    };
    // 复现现场：同一主控用 offset:9999/limit:1 只看 total，再不断播报等待。
    for (offset, limit) in [(9_999, 1), (9_999, 1), (0, 100)] {
        let (payload, is_err) = execute_tool(&grant, "tb_session_read", &json!({
            "sessionId": child_id, "offset": offset, "limit": limit,
        }));
        assert!(!is_err, "{payload}");
        assert_eq!(payload["total"], 6);
        let next = payload["next"].as_str().expect("读取自己运行中的异步子任务必须提示交还回合");
        for rule in ["final 通道", "不能用 commentary", "tb_session_read", "消息总数", "offset", "delegation_result"] {
            assert!(next.contains(rule), "缺少防轮询提示：{rule}");
        }
        assert!(serde_json::to_vec(&payload).unwrap().len() < 8_000, "next 必须计入整体字节上限");
        if offset == 9_999 {
            assert!(payload["messages"].as_array().unwrap().is_empty());
        } else {
            assert!(!payload["messages"].as_array().unwrap().is_empty(), "保留按需读取正文的能力");
        }
        assert!(parent_rx.try_recv().is_err());
        assert!(!child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
    }
    for status in ["idle", "error", "interrupted", "forceStopped"] {
        child.data.lock().unwrap().status = status.into();
        let (payload, is_err) = execute_tool(&grant, "tb_session_read", &json!({"sessionId": child_id, "limit": 1}));
        assert!(!is_err, "{payload}");
        assert!(payload.get("next").is_none(), "已结束的 {status} 报告不应再指示等待结果");
        assert!(!payload["messages"].as_array().unwrap().is_empty());
    }
    {
        let mut data = child.data.lock().unwrap();
        data.status = "running".into();
        data.delegated_from.as_mut().unwrap().wake_mode = "wait".into();
    }
    let (payload, is_err) = execute_tool(&grant, "tb_session_read", &json!({"sessionId": child_id}));
    assert!(!is_err, "{payload}");
    assert!(payload.get("next").is_none(), "尚未升级 async 的 wait 任务不能承诺自动唤醒");
    assert_eq!(parent.data.lock().unwrap().status, "idle");
    assert!(parent_rx.try_recv().is_err());
    *parent.control.lock().unwrap() = None;
}

#[test]
fn codex_goal_wait_retires_main_before_automatic_continuation_without_stopping_child() {
    for native_background in [false, true] {
        let (env, owner) = delegation_test_env("goal-wait-retire");
        let parent_id = create_idle_session(&owner, &env.dir, "codex");
        let parent = load(&parent_id, &owner).unwrap();
        let _parent_rx = attach_fake_worker(&parent);
        let child_id = make_child(&owner, &env.dir, &parent_id, "goal-worker", "claude", "async", false);
        let child = load(&child_id, &owner).unwrap();
        let child_rx = attach_fake_worker(&child);
        let prompt = PendingInput { text: "/goal 派发实现并独立验证".into(), request_id: "goal-input".into(), images: Vec::new() };
        {
            let mut data = parent.data.lock().unwrap();
            accept_input(&mut data, &prompt.request_id, &prompt.text, &[]);
            data.status = "running".into();
            persist_data(&parent, &data).unwrap();
        }
        let (output_tx, output) = mpsc::channel();
        output_tx.send(Ok(json!({"id":1,"result":{}}))).unwrap();
        struct ScriptInput { bytes: Vec<u8>, output: mpsc::Sender<Result<Value>>, methods: Vec<String>, native_background: bool }
        impl Write for ScriptInput {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> { self.bytes.extend_from_slice(bytes); Ok(bytes.len()) }
            fn flush(&mut self) -> std::io::Result<()> {
                let request: Value = serde_json::from_slice(&self.bytes).unwrap();
                self.bytes.clear();
                let method = request["method"].as_str().unwrap_or("");
                self.methods.push(method.to_string());
                let result = match method {
                    "initialized" => return Ok(()),
                    "skills/list" => json!({"skills":[]}),
                    "config/read" => json!({"config":{}}),
                    "thread/start" => json!({"thread":{"id":"goal-native-thread"}}),
                    "turn/start" => {
                        self.output.send(Ok(json!({"id":request["id"],"result":{"turn":{"id":"first-turn"}}}))).unwrap();
                        let mut events = vec![json!({"method":"turn/started","params":{"threadId":"goal-native-thread","turn":{"id":"first-turn"}}})];
                        if self.native_background {
                            events.push(json!({"method":"item/started","params":{"threadId":"goal-native-thread","turnId":"first-turn","item":{"type":"commandExecution","id":"native-command","command":"isolated fixture","status":"inProgress"}}}));
                        }
                        events.push(json!({"method":"turn/completed","params":{"threadId":"goal-native-thread","turn":{"id":"first-turn","status":"completed","items":[{"type":"agentMessage","id":"yield","text":"已派发，结果回流后继续。","phase":"final_answer"}]}}}));
                        if self.native_background {
                            events.push(json!({"method":"item/completed","params":{"threadId":"goal-native-thread","turnId":"first-turn","item":{"type":"commandExecution","id":"native-command","status":"completed","aggregatedOutput":"原生后台任务已完整结束"}}}));
                        }
                        // 复现原生 /goal 在最终答复后立即调度下一轮，不依赖前端或重复唤醒。
                        events.extend([
                            json!({"method":"turn/started","params":{"threadId":"goal-native-thread","turn":{"id":"goal-auto-turn"}}}),
                            json!({"method":"item/agentMessage/delta","params":{"threadId":"goal-native-thread","turnId":"goal-auto-turn","itemId":"loop","delta":"不应继续刷出的等待提示"}}),
                        ]);
                        for value in events { self.output.send(Ok(value)).unwrap(); }
                        self.output.send(Err("不应消费原生目标自动续跑".into())).unwrap();
                        return Ok(());
                    }
                    _ => panic!("不应发送请求：{request}"),
                };
                self.output.send(Ok(json!({"id":request["id"],"result":result}))).unwrap();
                Ok(())
            }
        }
        let session = parent.data.lock().unwrap().clone();
        let signal = WorkerSignal::default();
        let (_controls_tx, controls) = mpsc::channel();
        let mut stdin = ScriptInput { bytes: Vec::new(), output: output_tx, methods: Vec::new(), native_background };
        let result = run_codex(&parent, &session, Some(&prompt), &super::super::ai_permission_service::NativePermissions::default(),
            &mut stdin, controls, output, Arc::new(Mutex::new(String::new())), 777, &signal);
        assert!(matches!(result, Ok(WorkerExit::Retired)), "主控必须在原生目标自动续跑前回收");
        assert!(!stdin.methods.iter().any(|method| method.starts_with("thread/goal/")), "不暂停、清空或改写原生目标");
        assert!(!signal.stopped.load(Ordering::Acquire), "回收不是用户中断");
        assert!(parent.control.lock().unwrap().is_none());
        let data = parent.data.lock().unwrap();
        assert_eq!(data.status, "idle");
        assert_eq!(data.thread_id.as_deref(), Some("goal-native-thread"));
        assert!(!data.messages.iter().any(|message| message.text.contains("不应继续刷出")));
        if native_background {
            assert!(data.messages.iter().any(|message| message.text.contains("原生后台任务已完整结束")), "后台命令尚未结束不能回收主控进程");
        }
        assert!(data.agents.iter().any(|agent| agent.task_id == "goal-worker" && agent.status == "running"));
        drop(data);
        assert_eq!(child.data.lock().unwrap().status, "running");
        assert!(!child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
        assert!(child_rx.try_recv().is_err(), "不得停止子任务");
        // 模拟结果到达时安装的下一代接收通道，确认原线程及正常回流契约仍保留。
        let parent_rx = attach_fake_worker(&parent);
        child.data.lock().unwrap().status = "idle".into();
        on_delegated_session_event(&child);
        assert!(matches!(parent_rx.try_recv(), Ok(Control::Message { .. })));
        assert_eq!(parent.data.lock().unwrap().thread_id.as_deref(), Some("goal-native-thread"));
        *parent.control.lock().unwrap() = None;
        *child.control.lock().unwrap() = None;
    }
}

#[test]
fn delegation_wait_retirement_preserves_new_inputs_queued_results_and_inline_tasks() {
    let (env, owner) = delegation_test_env("goal-retire-race");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&parent);
    let child_id = make_child(&owner, &env.dir, &parent_id, "waiting-child", "claude", "async", false);
    let child = load(&child_id, &owner).unwrap();
    let signal = WorkerSignal::default();
    {
        let mut data = parent.data.lock().unwrap();
        accept_input(&mut data, "original", "/goal 原始请求", &[]);
        data.status = "running".into();
        accept_input(&mut data, "new-input", "新接纳的用户消息或回流结果", &[]);
    }
    assert!(!retire_codex_for_delegation_wait(&parent, 777, Some("original"), &signal).unwrap());
    {
        let mut data = parent.data.lock().unwrap();
        data.pending_inputs.push(PendingInput { text: "排队的结果回流".into(), request_id: "queued".into(), images: Vec::new() });
    }
    assert!(!retire_codex_for_delegation_wait(&parent, 777, Some("new-input"), &signal).unwrap());
    parent.data.lock().unwrap().pending_inputs.clear();
    for status in ["approval", "stopping", "forceStopped", "background"] {
        parent.data.lock().unwrap().status = status.into();
        assert!(!retire_codex_for_delegation_wait(&parent, 777, Some("new-input"), &signal).unwrap());
    }
    parent.data.lock().unwrap().status = "running".into();
    child.data.lock().unwrap().delegated_from.as_mut().unwrap().wake_mode = "wait".into();
    assert!(!retire_codex_for_delegation_wait(&parent, 777, Some("new-input"), &signal).unwrap());
    {
        let mut data = child.data.lock().unwrap();
        let origin = data.delegated_from.as_mut().unwrap();
        origin.wake_mode = "async".into();
        origin.result_acked = true;
    }
    assert!(!retire_codex_for_delegation_wait(&parent, 777, Some("new-input"), &signal).unwrap());
    assert!(parent.control.lock().unwrap().is_some());
    assert!(parent_rx.try_recv().is_err());
    assert!(!signal.stopped.load(Ordering::Acquire));
    *parent.control.lock().unwrap() = None;
}

#[test]
fn wake_prompts_report_status_and_task_specific_next_step() {
    let origin = AiDelegationOrigin {
        parent_session_id: "parent".into(), parent_session_title: None, task_id: "previous-task".into(),
        role: "implementation".into(), wake_mode: "async".into(), result_acked: false, client_request_id: None,
    };
    let report = "登录接口已修改。\n下一步：验证过期令牌能否触发重新登录。";
    for (status, label, action) in [
        ("completed", "已完成", "验证过期令牌能否触发重新登录。"),
        ("failed", "执行失败", "确认重试条件"),
        ("stopped", "已中断", "确认是否恢复"),
    ] {
        let (prompt, preview) = build_wake_prompt("previous-child", &origin, "登录修复", status, report);
        assert!(preview.contains("登录接口已修改"));
        assert!(prompt.contains(&format!("status=\"{status}\"")));
        let (result, progress) = prompt.split_once("</delegation_result>").unwrap();
        for expected in ["登录接口已修改", "previous-task", "previous-child"] {
            assert!(result.contains(expected), "{prompt}");
        }
        assert!(progress.contains(&format!("当前状态：实施任务「登录修复」{label}")));
        assert!(progress.contains(action));
        assert_eq!(prompt.matches("验证过期令牌").count(), 1);
        assert_eq!(progress.contains("验证过期令牌"), status == "completed");
        for rule in ["只派发的主控", "tb_capabilities", "tb_delegate_task", "final 通道", "requestedTargets"] {
            assert!(!prompt.contains(rule), "回流不应重复调度规则：{rule}");
        }
    }
    assert!(wake_next_step("review", "completed", "报告正文").1.contains("审核"));
    assert!(wake_next_step("test", "completed", "报告正文").1.contains("测试"));
    assert!(wake_next_step("implementation", "completed", "报告正文\n下一步： ").1.contains("验证"));
}

#[test]
fn session_send_rejects_finished_children_without_rearming() {
    let (env, owner) = delegation_test_env("finished-followup");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let guard = crate::services::ai_orchestrator_mcp::register_session_grant(&parent_id, &owner, &env.dir.to_string_lossy(), 0);
    let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
    for status in ["idle", "error", "interrupted", "forceStopped"] {
        let child_id = make_child(&owner, &env.dir, &parent_id, &format!("finished-{status}"), "claude", "async", true);
        let child = load(&child_id, &owner).unwrap();
        let child_rx = attach_fake_worker(&child);
        {
            let mut data = child.data.lock().unwrap();
            data.status = status.into();
            persist_data(&child, &data).unwrap();
        }
        let before = child.data.lock().unwrap().clone();
        let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_session_send", &json!({
            "sessionId": child_id, "text": "继续处理后续工作",
        }));
        assert!(is_err, "{payload}");
        assert_eq!(payload["error"], "child_task_finished", "{payload}");
        assert!(payload["message"].as_str().unwrap_or("").contains("tb_delegate_task"), "{payload}");
        let after = child.data.lock().unwrap();
        assert_eq!(after.revision, before.revision);
        assert_eq!(after.messages.len(), before.messages.len());
        assert_eq!(after.pending_inputs.len(), before.pending_inputs.len());
        assert!(after.delegated_from.as_ref().unwrap().result_acked);
        drop(after);
        assert!(child_rx.try_recv().is_err(), "已结束的常驻 worker 不得收到新阶段消息");
        *child.control.lock().unwrap() = None;
    }
}

#[test]
fn session_send_allows_inflight_context_but_not_approval_bypass() {
    let (env, owner) = delegation_test_env("inflight-context");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let child_id = make_child(&owner, &env.dir, &parent_id, "inflight", "claude", "wait", true);
    let child = load(&child_id, &owner).unwrap();
    let child_rx = attach_fake_worker(&child);
    let guard = crate::services::ai_orchestrator_mcp::register_session_grant(&parent_id, &owner, &env.dir.to_string_lossy(), 0);
    let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
    let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_session_send", &json!({
        "sessionId": child_id, "text": "补充当前任务的验收条件",
    }));
    assert!(!is_err, "{payload}");
    assert!(payload["next"].as_str().unwrap().contains("final 通道"), "{payload}");
    match child_rx.try_recv().expect("运行中任务应收到补充信息") {
        Control::Message { text, .. } => assert_eq!(text, "补充当前任务的验收条件"),
        _ => panic!("应投递消息而不是控制信号"),
    }
    {
        let mut data = child.data.lock().unwrap();
        let origin = data.delegated_from.as_ref().unwrap();
        assert!(!origin.result_acked);
        assert_eq!(origin.wake_mode, "async");
        data.status = "approval".into();
        persist_data(&child, &data).unwrap();
    }
    let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_session_send", &json!({
        "sessionId": child_id, "text": "绕过审批继续",
    }));
    assert!(is_err);
    assert_eq!(payload["error"], "child_waiting_approval", "{payload}");
    assert!(child_rx.try_recv().is_err());
    *child.control.lock().unwrap() = None;
}

#[test]
fn session_send_preserves_parent_boundary_and_does_not_restart_stopping_child() {
    let (env, owner) = delegation_test_env("context-boundary");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let child_id = make_child(&owner, &env.dir, &parent_id, "stopping-child", "claude", "async", true);
    let child = load(&child_id, &owner).unwrap();
    let child_rx = attach_fake_worker(&child);
    {
        let mut data = child.data.lock().unwrap();
        data.status = "stopping".into();
        persist_data(&child, &data).unwrap();
    }
    for (caller, expected) in [(&parent_id[..], "child_not_running"), ("another-parent", "session_forbidden")] {
        let guard = crate::services::ai_orchestrator_mcp::register_session_grant(caller, &owner, &env.dir.to_string_lossy(), 0);
        let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
        let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_session_send", &json!({
            "sessionId": child_id, "text": "不允许的补充消息",
        }));
        assert!(is_err);
        assert_eq!(payload["error"], expected, "{payload}");
    }
    assert!(child_rx.try_recv().is_err());
    assert!(child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
    *child.control.lock().unwrap() = None;
}

#[test]
fn session_send_rolls_back_context_and_wake_state_when_worker_closed() {
    let (env, owner) = delegation_test_env("context-rollback");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let child_id = make_child(&owner, &env.dir, &parent_id, "closed-worker", "claude", "wait", true);
    let child = load(&child_id, &owner).unwrap();
    drop(attach_fake_worker(&child));
    let before = child.data.lock().unwrap().clone();
    let guard = crate::services::ai_orchestrator_mcp::register_session_grant(&parent_id, &owner, &env.dir.to_string_lossy(), 0);
    let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
    let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_session_send", &json!({
        "sessionId": child_id, "text": "投递失败的信息",
    }));
    assert!(is_err);
    assert_eq!(payload["error"], "send_failed", "{payload}");
    {
        let after = child.data.lock().unwrap();
        assert_eq!(after.revision, before.revision);
        assert_eq!(after.messages.len(), before.messages.len());
        assert_eq!(after.request_ids, before.request_ids);
        assert!(after.delegated_from.as_ref().unwrap().result_acked);
        assert_eq!(after.delegated_from.as_ref().unwrap().wake_mode, "wait");
    }
    *child.control.lock().unwrap() = None;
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
fn queued_child_result_wakes_disconnected_parent_once_with_original_context() {
    let (env, owner) = delegation_test_env("provider-wake");
    for provider in ["claude", "codex", "antigravity"] {
        let id = create_idle_session(&owner, &env.dir, provider);
        let parent = load(&id, &owner).unwrap();
        let _old_worker = attach_fake_worker(&parent);
        let context = handoff_test_context(provider, "original");
        {
            let mut data = parent.data.lock().unwrap();
            accept_input(&mut data, "original", "只执行一次的原任务", &[]);
            data.thread_id = Some("same-thread".into());
            persist_data(&parent, &data).unwrap();
        }
        let child_id = make_child(&owner, &env.dir, &id, "outage-task", "claude", "async", false);
        let child = load(&child_id, &owner).unwrap();
        {
            let mut data = child.data.lock().unwrap();
            data.delegation_contexts.insert("outage-task".into(), context.clone());
            data.status = "idle".into();
            persist_data(&child, &data).unwrap();
        }
        on_delegated_session_event(&child);
        let queued = parent.data.lock().unwrap().pending_inputs.clone();
        assert_eq!(queued.len(), 1);
        assert!(child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
        let mut launched = Vec::new();
        finish_with_starter(&parent, 777, Err("unexpected status 503 Service Unavailable".into()), |_, input, control| {
            assert!(control.is_none());
            launched.push(input);
            Ok(())
        });
        assert_eq!(launched.len(), 1);
        assert_eq!(launched[0].request_id, queued[0].request_id);
        assert!(launched[0].text.contains(&child_id));
        on_delegated_session_event(&child);
        let data = parent.data.lock().unwrap();
        assert_eq!(data.status, "running");
        assert!(data.error.is_none() && !data.queue_paused && data.pending_inputs.is_empty());
        assert_eq!(data.thread_id.as_deref(), Some("same-thread"));
        assert_eq!(data.messages.iter().filter(|m| m.id == "original").count(), 1);
        assert_eq!(data.messages.iter().filter(|m| m.id == queued[0].request_id).count(), 1);
        let active = active_request_id(&data).unwrap();
        assert_eq!(active, queued[0].request_id);
        assert_eq!(data.delegation_contexts[active].main_target, context.main_target);
        assert_eq!(data.delegation_contexts[active].predecessor_session_ids, vec![child_id]);
        drop(data);
        // 已经消费的回流若再次失败，不允许无限重试或重放原任务。
        let _worker = attach_fake_worker(&parent);
        finish(&parent, 777, Err("HTTP 503".into()));
        assert_eq!(parent.data.lock().unwrap().status, "error");
        assert!(parent.control.lock().unwrap().is_none());
    }
}

#[test]
fn failed_parent_recovery_preserves_user_queue_cancellation_and_start_failure() {
    let (env, owner) = delegation_test_env("provider-wake-guards");
    for (case, status, error) in [
        ("mixed", "running", "HTTP 503"), ("forged", "running", "503"),
        ("stopped", "stopping", "HTTP 503"), ("interrupted", "running", "已中断"),
        ("auth", "running", "HTTP 401 Unauthorized"), ("invalid", "running", "无效模型"),
        ("approval", "approval", "HTTP 503"), ("rollback", "background", "stream disconnected before completion"),
    ] {
        let id = create_idle_session(&owner, &env.dir, "codex");
        let parent = load(&id, &owner).unwrap();
        let _old_worker = attach_fake_worker(&parent);
        parent.data.lock().unwrap().status = status.into();
        let mut context = handoff_test_context("codex", "goal");
        context.predecessor_session_ids.push("worker".into());
        let callback = SendAiMessage {
            text: "<delegation_result>结果</delegation_result>".into(), request_id: Uuid::new_v4().to_string(),
            steer: false, images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
        };
        if case == "forged" { send(&id, &owner, callback).unwrap(); }
        else { send_delegation_result(&id, &owner, callback, Some(context.clone())).unwrap(); }
        if case == "mixed" {
            send(&id, &owner, SendAiMessage {
                text: "待用户再次确认的指令".into(), request_id: Uuid::new_v4().to_string(),
                steer: false, images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
            }).unwrap();
        }
        let before = parent.data.lock().unwrap().clone();
        let mut calls = 0;
        finish_with_starter(&parent, 777, Err(error.into()), |_, _, _| {
            calls += 1;
            Err("模拟新进程启动失败".into())
        });
        assert_eq!(calls, usize::from(case == "rollback"), "{case}");
        let data = parent.data.lock().unwrap();
        assert_eq!(serde_json::to_value(&data.pending_inputs).unwrap(), serde_json::to_value(&before.pending_inputs).unwrap(), "{case}");
        assert!(data.queue_paused);
        assert_eq!(data.messages.len(), before.messages.len());
        assert_eq!(data.status, if case == "interrupted" { "interrupted" } else { "error" });
        drop(data);
        if case == "mixed" {
            send_delegation_result(&id, &owner, SendAiMessage {
                text: "另一条回流".into(), request_id: Uuid::new_v4().to_string(), steer: false,
                images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
            }, Some(context)).unwrap();
            let data = parent.data.lock().unwrap();
            assert!(data.queue_paused && data.pending_inputs.len() == 3);
            assert_eq!(data.status, "error");
        }
    }
}

#[test]
fn provider_outage_after_dispatch_upgrades_late_inline_completion_to_a_callback() {
    for msg in ["API Error: 503", "502 Bad Gateway", "HTTP 504", "429 Too Many Requests", "upstream connect error", "ECONNRESET", "请求超时"] {
        assert!(is_delegation_provider_outage(msg), "{msg}");
    }
    for msg in ["已中断", "HTTP 403 Forbidden", "503: invalid api key", "unknown model", "task 50301", "启动 AI 执行失败"] {
        assert!(!is_delegation_provider_outage(msg), "{msg}");
    }
    let (env, owner) = delegation_test_env("provider-wait");
    let id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&id, &owner).unwrap();
    let context = handoff_test_context("codex", "goal");
    let child_id = make_child(&owner, &env.dir, &id, "task-late", "claude", "wait", false);
    let child = load(&child_id, &owner).unwrap();
    {
        let mut data = parent.data.lock().unwrap();
        accept_input(&mut data, "goal", "原始目标", &[]);
        data.delegation_contexts.insert("goal".into(), context.clone());
    }
    let _rx = attach_fake_worker(&parent);
    finish(&parent, 777, Err("HTTP 503".into()));
    {
        let mut data = child.data.lock().unwrap();
        data.delegation_contexts.insert("task-late".into(), context);
        data.status = "idle".into();
        persist_data(&child, &data).unwrap();
    }
    assert!(!adopt_inline_delegation_result(&child_id, &id, &owner).unwrap());
    assert!(!child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
    assert!(parent.data.lock().unwrap().delegation_contexts["goal"].predecessor_session_ids.is_empty());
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

fn handoff_test_context(agent: &str, goal_id: &str) -> AiDelegationContext {
    AiDelegationContext {
        main_target: AgentSelection { agent: agent.into(), provider_id: Some(format!("frozen-{agent}")), model: Some("original-model".into()), reasoning_effort: Some("high".into()) },
        original_request: Some(PendingInput { text: "实现原始需求，保持权限和兼容性约束".into(), request_id: goal_id.into(), images: vec![AiImage { path: "D:/test/original.png".into(), media_type: "image/png".into(), name: "需求图.png".into() }] }),
        requested_targets: Vec::new(),
        predecessor_session_ids: Vec::new(),
        predecessor_worktrees: HashMap::new(),
    }
}

#[test]
fn followup_wake_freezes_initial_main_target_even_after_main_switch_and_provider_removal() {
    let (env, owner) = delegation_test_env("frozen-main");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&parent);
    let context = handoff_test_context("codex", "original-goal");
    let child_id = make_child(&owner, &env.dir, &parent_id, "worker-task", "claude", "async", false);
    let child = load(&child_id, &owner).unwrap();
    {
        let mut data = child.data.lock().unwrap();
        data.delegation_contexts.insert("worker-task".into(), context.clone());
        data.status = "idle".into();
        persist_data(&child, &data).unwrap();
    }
    {
        let mut data = parent.data.lock().unwrap();
        data.provider = "antigravity".into();
        data.provider_id = Some("different-provider".into());
        data.model = Some("different-model".into());
        data.status = "idle".into();
        persist_data(&parent, &data).unwrap();
    }
    emit_update(&child);
    match parent_rx.try_recv().expect("即使原供应商目录失效，也不能丢弃完成通知") {
        Control::Message { text, .. } => {
            assert!(text.contains("当前状态："));
            assert!(!text.contains("requestedTargets") && !text.contains("固定执行配置"));
        }
        _ => panic!("期望完成通知"),
    }
    assert_eq!(requested_agent_selections(&parent_id, &owner).unwrap(), vec![context.main_target.clone()]);
    let guard = crate::services::ai_orchestrator_mcp::register_session_grant(&parent_id, &owner, &env.dir.to_string_lossy(), 0);
    let grant = crate::services::ai_orchestrator_mcp::lookup_session_grant(guard.token()).unwrap();
    for target in [json!({"agent":"claude"}), json!({"agent":"codex", "model":"replacement-model"}), json!({"agent":"codex", "reasoningEffort":"low"})] {
        let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_delegate_task", &json!({"task":"审核前序修改", "target":target}));
        assert!(is_err);
        assert_eq!(payload["error"], "target_selection_mismatch", "{payload}");
    }
    let (payload, is_err) = crate::services::ai_orchestrator_mcp::execute_tool(&grant, "tb_delegate_task", &json!({"task":"审核前序修改", "target":{"agent":"codex"}}));
    assert!(is_err, "失效配置应报错，不得换成默认供应商");
    assert!(matches!(payload["error"].as_str(), Some("target_unavailable" | "delegate_create_failed")), "{payload}");
    {
        let data = parent.data.lock().unwrap();
        let active = active_request_id(&data).unwrap();
        assert_eq!(data.delegation_contexts[active].predecessor_session_ids, vec![child_id]);
        assert_eq!(data.delegation_contexts[active].original_request.as_ref().unwrap().request_id, "original-goal");
    }
    *parent.control.lock().unwrap() = None;
}

#[test]
fn followup_task_handoff_contains_complete_goal_attachments_status_and_acceptance_guidance() {
    let (env, owner) = delegation_test_env("complete-handoff");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let mut data = parent.data.lock().unwrap().clone();
    let mut context = handoff_test_context("codex", "goal");
    let full_goal = format!("{}不得删除用户已有修改", "原始需求内容\n".repeat(1_000));
    context.original_request.as_mut().unwrap().text = full_goal.clone();
    assert_eq!(followup_task_prompt("第一阶段任务", &context, &data), "第一阶段任务", "首次显式派发保持原任务书");
    context.predecessor_session_ids = vec!["previous-worker".into(), "previous-reviewer".into()];
    context.predecessor_worktrees.insert("previous-worker".into(), AiWorktreeInfo { branch: "feature-isolated".into(), path: "D:/test/worktree".into(), origin_repo: "D:/test/main".into(), base_branch: Some("main".into()) });
    let prompt = followup_task_prompt("核对修改，补充边界测试；不更改公共接口", &context, &data);
    for expected in [full_goal.as_str(), "D:/test/original.png", "previous-worker", "previous-reviewer", "feature-isolated", "D:/test/worktree", "核对修改，补充边界测试；不更改公共接口", "original-model", "tb_session_read", "工作区/隔离分支", "验收条件", "已验证、未验证", "测试命令和结果", "前置报告仅作为证据"] {
        assert!(prompt.contains(expected), "交接缺少：{expected}");
    }
    data.provider = "claude".into();
    data.model = Some("new-model".into());
    assert!(followup_task_prompt("后续任务", &context, &data).contains("original-model"));
}

#[test]
fn delegation_context_survives_private_persistence_without_entering_client_payloads() {
    let (env, owner) = delegation_test_env("private-context");
    let id = create_idle_session(&owner, &env.dir, "codex");
    let cell = load(&id, &owner).unwrap();
    let context = handoff_test_context("codex", "goal");
    {
        let mut data = cell.data.lock().unwrap();
        data.delegation_contexts.insert("request".into(), context.clone());
        persist_data(&cell, &data).unwrap();
        assert!(serde_json::to_value(&*data).unwrap().get("delegationContexts").is_none());
        assert!(data.metadata().delegation_contexts.is_empty());
    }
    let restored: AiSession = serde_json::from_slice(&fs::read(&cell.path).unwrap()).unwrap();
    assert_eq!(restored.delegation_contexts["request"].main_target, context.main_target);
    assert_eq!(restored.delegation_contexts["request"].original_request.as_ref().unwrap().text, context.original_request.as_ref().unwrap().text);
    let mut legacy = serde_json::from_slice::<Value>(&fs::read(&cell.path).unwrap()).unwrap();
    legacy.as_object_mut().unwrap().remove("delegationContexts");
    assert!(serde_json::from_value::<AiSession>(legacy).unwrap().delegation_contexts.is_empty());
}

#[test]
fn queued_followup_contexts_do_not_mix_and_merge_preserves_all_predecessors() {
    let (env, owner) = delegation_test_env("queued-context");
    let id = create_idle_session(&owner, &env.dir, "claude");
    let cell = load(&id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&cell);
    cell.data.lock().unwrap().status = "running".into();
    let mut context = handoff_test_context("codex", "same-goal");
    let mut ids = Vec::new();
    for predecessor in ["worker-a", "worker-b"] {
        context.predecessor_session_ids = vec![predecessor.into()];
        let request_id = Uuid::new_v4().to_string();
        send_delegation_result(&id, &owner, SendAiMessage {
            text: format!("完成：{predecessor}"), request_id: request_id.clone(), steer: false, images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
        }, Some(context.clone())).unwrap();
        ids.push(request_id);
    }
    {
        let data = cell.data.lock().unwrap();
        assert_eq!(data.pending_inputs.len(), 2);
        assert_eq!(data.delegation_contexts[&ids[0]].predecessor_session_ids, vec!["worker-a"]);
        assert_eq!(data.delegation_contexts[&ids[1]].predecessor_session_ids, vec!["worker-b"]);
    }
    assert!(parent_rx.try_recv().is_err());
    flush_all(&id, &owner).unwrap();
    assert!(matches!(parent_rx.try_recv().unwrap(), Control::Message { .. }));
    assert_eq!(requested_agent_selections(&id, &owner).unwrap(), vec![context.main_target]);
    {
        let data = cell.data.lock().unwrap();
        let active = active_request_id(&data).unwrap();
        assert_eq!(data.delegation_contexts[active].predecessor_session_ids, vec!["worker-a", "worker-b"]);
        assert!(data.pending_inputs.is_empty());
    }
    *cell.control.lock().unwrap() = None;
}

#[test]
fn merging_unrelated_followup_goals_is_rejected_without_changing_queue() {
    let (env, owner) = delegation_test_env("merge-context-boundary");
    let id = create_idle_session(&owner, &env.dir, "claude");
    let cell = load(&id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&cell);
    cell.data.lock().unwrap().status = "running".into();
    for goal in ["goal-a", "goal-b"] {
        let mut context = handoff_test_context("codex", goal);
        context.predecessor_session_ids.push(format!("worker-{goal}"));
        send_delegation_result(&id, &owner, SendAiMessage {
            text: goal.into(), request_id: Uuid::new_v4().to_string(), steer: false, images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
        }, Some(context)).unwrap();
    }
    let revision = cell.data.lock().unwrap().revision;
    assert!(flush_all(&id, &owner).err().unwrap().contains("不同编排任务"));
    assert_eq!(cell.data.lock().unwrap().revision, revision);
    assert_eq!(cell.data.lock().unwrap().pending_inputs.len(), 2);
    assert!(parent_rx.try_recv().is_err());
    *cell.control.lock().unwrap() = None;
}

#[test]
fn initial_dispatch_context_captures_main_but_keeps_explicit_worker_selection() {
    let (env, owner) = delegation_test_env("initial-main-context");
    let id = create_idle_session(&owner, &env.dir, "codex");
    let cell = load(&id, &owner).unwrap();
    let request_id = Uuid::new_v4().to_string();
    let worker_target = AgentSelection { agent: "claude".into(), provider_id: Some("explicit-worker".into()), model: Some("worker-model".into()), reasoning_effort: None };
    let frozen;
    {
        let mut data = cell.data.lock().unwrap();
        data.model = Some("original-main-model".into());
        accept_input(&mut data, &request_id, "完整的用户目标与约束", &[]);
        frozen = initial_delegation_context(&data);
        assert_eq!(frozen.main_target.agent, "codex");
        assert_eq!(frozen.main_target.model.as_deref(), Some("original-main-model"));
        assert_eq!(frozen.original_request.as_ref().unwrap().text, "完整的用户目标与约束");
        data.delegation_contexts.insert(request_id.clone(), frozen.clone());
        data.agent_selection_requests.insert(request_id.clone(), vec![worker_target.clone()]);
        data.model = Some("changed-main-model".into());
        persist_data(&cell, &data).unwrap();
    }
    assert_eq!(requested_agent_selections(&id, &owner).unwrap(), vec![worker_target]);
    assert_eq!(cell.data.lock().unwrap().delegation_contexts[&request_id].main_target, frozen.main_target);
}

#[test]
fn failed_followup_delivery_rolls_back_private_context_and_reopens_child_result() {
    let (env, owner) = delegation_test_env("wake-context-rollback");
    let parent_id = create_idle_session(&owner, &env.dir, "claude");
    let parent = load(&parent_id, &owner).unwrap();
    drop(attach_fake_worker(&parent));
    let context = handoff_test_context("codex", "original-goal");
    let child_id = make_child(&owner, &env.dir, &parent_id, "rollback-result", "claude", "async", false);
    let child = load(&child_id, &owner).unwrap();
    let origin;
    {
        let mut data = child.data.lock().unwrap();
        data.delegation_contexts.insert("rollback-result".into(), context);
        data.status = "idle".into();
        origin = data.delegated_from.clone().unwrap();
        persist_data(&child, &data).unwrap();
    }
    assert!(wake_parent_once(&child, &owner, &origin).is_err());
    {
        let data = parent.data.lock().unwrap();
        assert!(data.delegation_contexts.is_empty());
        assert!(data.pending_inputs.is_empty());
        assert!(data.request_ids.is_empty());
        assert!(!data.messages.iter().any(|m| m.text.contains("<delegation_result")));
    }
    let disk: AiSession = serde_json::from_slice(&fs::read(&parent.path).unwrap()).unwrap();
    assert!(disk.delegation_contexts.is_empty());
    assert!(!child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
    *parent.control.lock().unwrap() = None;
}

#[test]
fn merging_followup_with_conflicting_explicit_user_target_is_rejected() {
    let (env, owner) = delegation_test_env("merge-explicit-context");
    let id = create_idle_session(&owner, &env.dir, "claude");
    let cell = load(&id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&cell);
    cell.data.lock().unwrap().status = "running".into();
    let mut context = handoff_test_context("codex", "original-goal");
    context.predecessor_session_ids.push("previous-worker".into());
    send_delegation_result(&id, &owner, SendAiMessage {
        text: "目录失效后以无公开选择的消息回流".into(), request_id: Uuid::new_v4().to_string(), steer: false, images: Vec::new(), target_handoff: None, agent_selections: Vec::new(),
    }, Some(context)).unwrap();
    {
        let mut data = cell.data.lock().unwrap();
        let request_id = Uuid::new_v4().to_string();
        data.agent_selection_requests.insert(request_id.clone(), vec![AgentSelection { agent: "claude".into(), provider_id: Some("explicit-worker".into()), model: Some("user-selected-model".into()), reasoning_effort: None }]);
        data.pending_inputs.push(PendingInput { text: "另一个显式指定代理的用户要求".into(), request_id, images: Vec::new() });
        persist_data(&cell, &data).unwrap();
    }
    assert!(flush_all(&id, &owner).err().unwrap().contains("显式代理配置"));
    assert_eq!(cell.data.lock().unwrap().pending_inputs.len(), 2);
    assert!(parent_rx.try_recv().is_err());
    *cell.control.lock().unwrap() = None;
}

#[test]
fn wait_inline_result_adopts_frozen_main_for_followup_without_another_message() {
    let (env, owner) = delegation_test_env("inline-main-context");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let mut context = handoff_test_context("codex", "original-goal");
    let request_id = Uuid::new_v4().to_string();
    context.original_request.as_mut().unwrap().request_id = request_id.clone();
    {
        let mut data = parent.data.lock().unwrap();
        accept_input(&mut data, &request_id, "原始需求", &[]);
        data.delegation_contexts.insert(request_id.clone(), context.clone());
        data.agent_selection_requests.insert(request_id, vec![AgentSelection { agent: "claude".into(), provider_id: Some("original-worker".into()), model: None, reasoning_effort: None }]);
        persist_data(&parent, &data).unwrap();
    }
    let child_id = make_child(&owner, &env.dir, &parent_id, "inline-task", "claude", "wait", false);
    let child = load(&child_id, &owner).unwrap();
    {
        let mut data = child.data.lock().unwrap();
        data.delegation_contexts.insert("inline-task".into(), context.clone());
        data.status = "idle".into();
        persist_data(&child, &data).unwrap();
    }
    assert_eq!(requested_agent_selections(&parent_id, &owner).unwrap()[0].agent, "claude");
    let message_count = parent.data.lock().unwrap().messages.len();
    assert!(adopt_inline_delegation_result(&child_id, &parent_id, &owner).unwrap());
    assert_eq!(requested_agent_selections(&parent_id, &owner).unwrap(), vec![context.main_target]);
    let data = parent.data.lock().unwrap();
    assert_eq!(data.messages.len(), message_count);
    assert_eq!(data.delegation_contexts[active_request_id(&data).unwrap()].predecessor_session_ids, vec![child_id]);
}

#[test]
fn wait_inline_result_cannot_overwrite_a_new_user_request_context() {
    let (env, owner) = delegation_test_env("inline-new-request");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let context = handoff_test_context("codex", "old-goal");
    let child_id = make_child(&owner, &env.dir, &parent_id, "old-inline-task", "claude", "wait", false);
    let child = load(&child_id, &owner).unwrap();
    {
        let mut data = child.data.lock().unwrap();
        data.delegation_contexts.insert("old-inline-task".into(), context);
        data.status = "idle".into();
        persist_data(&child, &data).unwrap();
    }
    let new_request = Uuid::new_v4().to_string();
    {
        let mut data = parent.data.lock().unwrap();
        accept_input(&mut data, &new_request, "用户新的独立要求", &[]);
        persist_data(&parent, &data).unwrap();
    }
    assert!(!adopt_inline_delegation_result(&child_id, &parent_id, &owner).unwrap());
    assert!(!parent.data.lock().unwrap().delegation_contexts.contains_key(&new_request));
    assert!(requested_agent_selections(&parent_id, &owner).unwrap().is_empty());
}

#[test]
fn mcp_reads_ancestors_siblings_and_normalized_worktrees_but_not_other_owners() {
    use crate::services::ai_orchestrator_mcp::{execute_tool, McpSessionGrant};
    let (env, owner) = delegation_test_env("read-lineage");
    let parent = create_idle_session(&owner, &env.dir, "codex");
    let child = make_child(&owner, &env.dir, &parent, "worker", "codex", "wait", false);
    let sibling = make_child(&owner, &env.dir, &parent, "reviewer", "claude", "wait", false);
    for (id, repo) in [(&parent, "root-only"), (&child, "worker-only"), (&sibling, "review-only")] {
        let cell = load(id, &owner).unwrap();
        let mut data = cell.data.lock().unwrap();
        data.project_path = env.dir.join(repo).to_string_lossy().into_owned();
        persist_data(&cell, &data).unwrap();
    }
    let grant = McpSessionGrant { token: String::new(), session_id: child.clone(), owner: owner.clone(), project_path: "worker-only".into(), depth: 1 };
    for id in [&parent, &sibling, &child] {
        let (value, error) = execute_tool(&grant, "tb_session_read", &json!({"sessionId": id}));
        assert!(!error, "{value}");
        assert!(value.get("next").is_none(), "执行子代理读取祖先、同级或自身不能被要求结束执行");
    }
    let unrelated = create_idle_session(&owner, &env.dir, "codex");
    assert!(execute_tool(&grant, "tb_session_read", &json!({"sessionId": unrelated})).1);
    // 没有谱系关联的工作副本按 originRepo 归一化，但不能跨 owner。
    for id in [&child, &unrelated] {
        let cell = load(id, &owner).unwrap();
        let mut data = cell.data.lock().unwrap();
        data.worktree = Some(AiWorktreeInfo { branch: "isolated".into(), path: data.project_path.clone(), origin_repo: env.dir.to_string_lossy().into_owned(), base_branch: None });
        persist_data(&cell, &data).unwrap();
    }
    assert!(!execute_tool(&grant, "tb_session_read", &json!({"sessionId": unrelated})).1);
    let wrong_owner = McpSessionGrant { owner: "another-owner".into(), ..grant };
    assert!(execute_tool(&wrong_owner, "tb_session_read", &json!({"sessionId": parent})).1);
}

#[test]
fn terminal_task_status_adopts_context_before_acknowledging_result() {
    use crate::services::ai_orchestrator_mcp::{execute_tool, McpSessionGrant};
    let (env, owner) = delegation_test_env("status-adopt");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let context = handoff_test_context("codex", "original");
    {
        let mut data = parent.data.lock().unwrap();
        accept_input(&mut data, "original", "用户目标", &[]);
        data.delegation_contexts.insert("original".into(), context.clone());
        persist_data(&parent, &data).unwrap();
    }
    let child_id = make_child(&owner, &env.dir, &parent_id, "status-task", "claude", "wait", false);
    let child = load(&child_id, &owner).unwrap();
    {
        let mut data = child.data.lock().unwrap();
        data.delegation_contexts.insert("status-task".into(), context.clone());
        data.status = "idle".into();
        persist_data(&child, &data).unwrap();
    }
    let grant = McpSessionGrant { token: String::new(), session_id: parent_id, owner: owner.clone(), project_path: env.dir.to_string_lossy().into_owned(), depth: 0 };
    let (value, error) = execute_tool(&grant, "tb_task_status", &json!({"taskId":"status-task"}));
    assert!(!error, "{value}");
    assert_eq!(parent.data.lock().unwrap().delegation_contexts["original"].predecessor_session_ids, vec![child_id]);
    assert!(child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
}

#[test]
fn explicit_multi_engine_selection_survives_inline_and_async_followups() {
    let (env, owner) = delegation_test_env("explicit-followup");
    let id = create_idle_session(&owner, &env.dir, "claude");
    let parent = load(&id, &owner).unwrap();
    let targets: Vec<_> = ["antigravity", "codex"].iter().map(|agent| AgentSelection {
        agent: (*agent).into(), provider_id: Some(format!("default:{agent}")), model: None, reasoning_effort: None,
    }).collect();
    let mut context = {
        let mut data = parent.data.lock().unwrap();
        accept_input(&mut data, "original", "先实施，后审核", &[]);
        data.agent_selection_requests.insert("original".into(), targets.clone());
        initial_delegation_context(&data)
    };
    assert_eq!(context.requested_targets, targets);
    context.predecessor_session_ids.push("previous".into());
    {
        let mut data = parent.data.lock().unwrap();
        data.delegation_contexts.insert("original".into(), context.clone());
        persist_data(&parent, &data).unwrap();
    }
    assert_eq!(requested_agent_selections(&id, &owner).unwrap(), targets);
    for target in &targets {
        assert!(enforce_agent_selection(&delegation_targets(&context), &target.agent, "", "", None).is_ok());
    }
    assert!(enforce_agent_selection(&delegation_targets(&context), "claude", "", "", None).is_err());
    let child = make_child(&owner, &env.dir, &id, "explicit-task", "antigravity", "async", false);
    parent.data.lock().unwrap().status = "idle".into();
    let rx = attach_fake_worker(&parent);
    let cell = load(&child, &owner).unwrap();
    {
        let mut data = cell.data.lock().unwrap();
        data.delegation_contexts.insert("explicit-task".into(), context);
        data.status = "idle".into();
    }
    on_delegated_session_event(&cell);
    assert!(rx.try_recv().is_ok());
    assert_eq!(requested_agent_selections(&id, &owner).unwrap(), targets);
}

#[test]
fn wake_reports_close_truncated_backtick_and_tilde_fences() {
    assert_eq!(close_report_fence("```inline```"), "```inline```");
    assert_eq!(close_report_fence("```rs\nvalue"), "```rs\nvalue\n```");
    assert_eq!(close_report_fence("~~~~rs\nvalue"), "~~~~rs\nvalue\n~~~~");
    assert_eq!(close_report_fence("```rs\nvalue\n```"), "```rs\nvalue\n```");
    let origin = AiDelegationOrigin { parent_session_id: "p".into(), parent_session_title: None, task_id: "t".into(), role: "implementation".into(), wake_mode: "async".into(), result_acked: false, client_request_id: None };
    let report = format!("```rs\n{}", "测".repeat(20_000));
    let (prompt, _) = build_wake_prompt("c", &origin, "测试", "completed", &report);
    assert!(prompt.contains("\n```\n\n（结果超过"));
    assert!(prompt.contains("</delegation_result>"));
}

#[test]
fn acp_supplement_waits_for_final_queued_turn_before_waking_parent() {
    let (env, owner) = delegation_test_env("acp-supplement");
    let parent_id = create_idle_session(&owner, &env.dir, "codex");
    let parent = load(&parent_id, &owner).unwrap();
    let parent_rx = attach_fake_worker(&parent);
    let child_id = make_child(&owner, &env.dir, &parent_id, "acp-task", "antigravity", "async", false);
    let child = load(&child_id, &owner).unwrap();
    let controls = attach_fake_worker(&child);
    let prompt = PendingInput { text: "原始任务".into(), request_id: "first".into(), images: Vec::new() };
    {
        let mut data = child.data.lock().unwrap();
        data.model = Some("chosen".into());
        data.reasoning_effort = Some("deep".into());
        accept_input(&mut data, &prompt.request_id, &prompt.text, &[]);
        persist_data(&child, &data).unwrap();
    }
    let session = child.data.lock().unwrap().clone();
    let tx = child.control.lock().unwrap().as_ref().unwrap().tx.clone();
    let (out_tx, output) = mpsc::channel();
    struct ScriptInput {
        bytes: Vec<u8>, output: mpsc::Sender<Result<Value>>, controls: Arc<mpsc::Sender<Control>>,
        child: Arc<Cell>, parent: Arc<Cell>, owner: String, turns: usize,
    }
    impl Write for ScriptInput {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> { self.bytes.extend_from_slice(bytes); Ok(bytes.len()) }
        fn flush(&mut self) -> std::io::Result<()> {
            let line = self.bytes.split(|b| *b == b'\n').rfind(|l| !l.is_empty()).unwrap();
            let value: Value = serde_json::from_slice(line).unwrap();
            match value["method"].as_str() {
                Some("session/new") => { self.output.send(Ok(json!({"id": value["id"], "result": {"sessionId": "acp-session"}}))).unwrap(); }
                Some("session/set_config_option") => {
                    let value_id = value["id"].clone();
                    let (key, value) = (value["params"]["configId"].as_str().unwrap(), value["params"]["value"].as_str().unwrap());
                    assert_eq!(self.turns, 0);
                    let effort = match (key, value) {
                        ("model", "chosen") => "quick",
                        ("thinking-budget", "deep") => "deep",
                        _ => panic!("意外 ACP 配置 {key}={value}"),
                    };
                    self.output.send(Ok(json!({"id": value_id, "result": {"configOptions": [
                        {"id":"model", "category":"model", "currentValue":"chosen"},
                        {"id":"thinking-budget", "category":"thought_level", "currentValue":effort,
                         "options":[{"value":"quick"},{"value":"deep"}]}
                    ]}}))).unwrap();
                }
                Some("session/prompt") => {
                    let data = self.child.data.lock().unwrap();
                    assert_eq!(data.config_options[1].current_value, "deep", "必须先确认思考强度，再执行派发");
                    drop(data);
                    self.turns += 1;
                    assert!(!self.child.data.lock().unwrap().delegated_from.as_ref().unwrap().result_acked);
                    assert!(self.parent.data.lock().unwrap().messages.is_empty(), "首轮不得提前唤醒父会话");
                    if self.turns == 1 {
                        let id = self.child.data.lock().unwrap().id.clone();
                        let parent_id = self.parent.data.lock().unwrap().id.clone();
                        supplement_delegated_context(&id, &parent_id, &self.owner, "补充验收约束").unwrap();
                    }
                    let text = if self.turns == 1 { "首轮旧报告" } else { "补充后的最终报告" };
                    self.output.send(Ok(json!({"method":"session/update", "params":{"sessionId":"acp-session", "update":{"sessionUpdate":"agent_message_chunk", "content":{"type":"text", "text":text}}}}))).unwrap();
                    self.output.send(Ok(json!({"id": value["id"], "result":{"stopReason":"end_turn"}}))).unwrap();
                    if self.turns == 2 { self.output.send(Ok(json!({"id":"retire-probe", "method":"test/finished"}))).unwrap(); }
                }
                _ if value["id"] == "retire-probe" => { self.controls.send(Control::Retire).unwrap(); }
                _ => {}
            }
            Ok(())
        }
    }
    out_tx.send(Ok(json!({"id":1,"result":{"protocolVersion":1}}))).unwrap();
    let mut input = ScriptInput { bytes: Vec::new(), output: out_tx, controls: tx, child: child.clone(), parent, owner, turns: 0 };
    let mut permissions = super::super::ai_permission_service::NativePermissions::default();
    permissions.antigravity_bypass = true;
    let exit = run_acp(&child, &session, Some(&prompt), &permissions, &[], false, &mut input, controls, output, Arc::new(Mutex::new(String::new())), 777, &WorkerSignal::default()).unwrap();
    assert!(matches!(exit, WorkerExit::Retired));
    assert_eq!(input.turns, 2);
    match parent_rx.try_recv().unwrap() {
        Control::Message { text, .. } => { assert!(text.contains("补充后的最终报告")); assert!(!text.contains("首轮旧报告")); }
        _ => panic!("父会话应收到最终报告"),
    }
    assert!(parent_rx.try_recv().is_err(), "最终结果只回流一次");
}

#[test]
fn selecting_equivalent_default_provider_does_not_restart_or_add_divider() {
    let (env, owner) = delegation_test_env("default-noop");
    let id = create_idle_session(&owner, &env.dir, "codex");
    let cell = load(&id, &owner).unwrap();
    {
        let mut data = cell.data.lock().unwrap();
        data.provider_id = None;
        data.model = None;
        persist_data(&cell, &data).unwrap();
    }
    let rx = attach_fake_worker(&cell);
    let revision = cell.data.lock().unwrap().revision;
    let updated = switch_model(&id, &owner, "default:codex", "").unwrap();
    assert!(updated.provider_id.is_none());
    assert_eq!(updated.revision, revision);
    assert!(updated.messages.is_empty());
    assert!(rx.try_recv().is_err(), "等价默认项不应退休常驻进程");
}

#[test]
fn release_completed_delegated_process_retires_worker_without_deleting_history() {
    let (env, owner) = delegation_test_env("release-completed");
    let parent = create_idle_session(&owner, &env.dir, "codex");
    for agent in ["claude", "codex", "antigravity"] {
        let id = make_child(&owner, &env.dir, &parent, &format!("release-{agent}"), agent, "async", true);
        let cell = load(&id, &owner).unwrap();
        {
            let mut data = cell.data.lock().unwrap();
            data.status = "idle".into();
            data.thread_id = Some(format!("thread-{agent}"));
            persist_data(&cell, &data).unwrap();
        }
        let rx = attach_fake_worker(&cell);
        let saved = fs::read(&cell.path).unwrap();
        release_process(&id, &owner).unwrap();
        assert!(matches!(rx.try_recv().unwrap(), Control::Retire), "已完成的 {agent} 子任务应立即退出常驻循环");
        assert!(cell.control.lock().unwrap().is_none());
        assert_eq!(fs::read(&cell.path).unwrap(), saved, "回收进程不能删除或修改会话记录");
        let restored = get(&id, &owner).unwrap();
        assert_eq!(restored.status, "idle");
        assert_eq!(restored.thread_id.as_deref(), Some(format!("thread-{agent}").as_str()));
        release_process(&id, &owner).unwrap(); // 重复关闭/级联关闭的回收请求幂等。
    }
}

#[test]
fn release_delegated_process_preserves_running_approval_and_queued_tasks() {
    let (env, owner) = delegation_test_env("release-active");
    let parent = create_idle_session(&owner, &env.dir, "codex");
    for (index, (status, queued, approval)) in [
        ("running", false, false), ("background", false, false), ("stopping", false, false),
        ("approval", false, false), ("idle", true, false), ("idle", false, true),
    ].into_iter().enumerate() {
        let id = make_child(&owner, &env.dir, &parent, &format!("active-{index}"), "codex", "async", false);
        let cell = load(&id, &owner).unwrap();
        {
            let mut data = cell.data.lock().unwrap();
            data.status = status.into();
            if queued { data.pending_inputs.push(PendingInput { text: "待执行的请求".into(), request_id: "queued".into(), images: Vec::new() }); }
            if approval { data.approvals.push(AiApproval { id: "approval".into(), method: "permission".into(), details: json!({}) }); }
            persist_data(&cell, &data).unwrap();
        }
        let rx = attach_fake_worker(&cell);
        let saved = fs::read(&cell.path).unwrap();
        assert!(release_process(&id, "other-owner").is_err());
        release_process(&id, &owner).unwrap();
        assert!(cell.control.lock().unwrap().is_some());
        assert!(rx.try_recv().is_err(), "未完成或还有审批/队列的任务不能被回收");
        assert_eq!(fs::read(&cell.path).unwrap(), saved);
    }
}

#[test]
fn antigravity_dispatch_binds_model_and_effort_and_rejects_unsupported_levels() {
    let (_env, _owner) = delegation_test_env("agy-selection");
    let targets = normalize_agent_selections(vec![AgentSelection {
        agent: "antigravity".into(), provider_id: Some("default:antigravity".into()),
        model: Some("agy-pro".into()), reasoning_effort: Some("deep".into()),
    }]).unwrap();
    let (_, model, effort) = enforce_agent_selection(&targets, "antigravity", "", "", None).unwrap();
    assert_eq!(model, "agy-pro");
    assert_eq!(effort.as_deref(), Some("deep"));
    assert!(enforce_agent_selection(&targets, "antigravity", "", "", Some("quick")).is_err());
    let options = acp::parse_config_options(&json!({"configOptions":[
        {"id":"engine", "category":"model", "currentValue":"agy-pro"},
        {"id":"thought_level", "currentValue":"quick", "options":[{"value":"quick"}]}
    ]}));
    assert!(acp_startup_config(&options, Some(&model), effort.as_deref()).is_err());
    assert!(acp_startup_config(&[], None, effort.as_deref()).is_err());
    assert!(acp_startup_config(&options, Some(&model), None).unwrap().is_none());
    assert!(confirmed_acp_options(&json!({"error":{"message":"unsupported"}}), "thought_level", "deep").is_err());
    assert!(confirmed_acp_options(&json!({"result":{"configOptions":[
        {"id":"thought_level", "currentValue":"quick"}
    ]}}), "thought_level", "deep").is_err());
    assert!(confirmed_acp_options(&json!({"result":{"configOptions":[
        {"id":"engine", "category":"model", "currentValue":"agy-pro"}
    ]}}), "engine", "agy-pro").is_ok());
}
