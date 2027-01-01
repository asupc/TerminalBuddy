use super::*;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde_json::{json, Value};
use crate::models::ai_chat::{AiAgent, AiApproval, AiMessage, AnswerAiApproval, CreateAiSession};
use crate::services::ai_chat_service::{self as chat, DelegatedChildCreate};
use crate::services::ai_orchestrator_mcp::{execute_tool, McpSessionGrant};

struct Env {
    dir: PathBuf,
    repo: String,
    owner: String,
    parent_id: String,
    _lock: MutexGuard<'static, ()>,
}

impl Drop for Env {
    fn drop(&mut self) {
        super::attempts::reset_test_hooks();
        super::wake::test_reset_wake_hooks();
        chat::test_clear_worker(&self.parent_id, &self.owner);
        chat::test_reset_child_send_hook();
        chat::test_evict_session_registry();
        store::forget_for_tests();
        PathService::set_test_data_dir(None);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn test_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|e| e.into_inner())
}

fn git(repo: &str, args: &[&str]) -> std::process::Output {
    Command::new("git").args(["-C", repo]).args(args).output().expect("执行 git 成功")
}

fn git_ok(repo: &str, args: &[&str]) {
    let out = git(repo, args);
    assert!(out.status.success(), "git {:?} 失败：{}{}", args, String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

fn create_repo(root: &std::path::Path) -> String {
    let repo = root.join("repo");
    let _ = std::fs::remove_dir_all(&repo);
    std::fs::create_dir_all(&repo).unwrap();
    let repo_str = PathService::normalize_child_process_path_str(&repo.to_string_lossy());
    git_ok(&repo_str, &["init", "-b", "main"]);
    git_ok(&repo_str, &["config", "user.email", "test@example.com"]);
    git_ok(&repo_str, &["config", "user.name", "Test"]);
    std::fs::write(repo.join("README.md"), "initial\n").unwrap();
    git_ok(&repo_str, &["add", "README.md"]);
    git_ok(&repo_str, &["-c", "commit.gpgsign=false", "commit", "-m", "init"]);
    repo_str
}

impl Env {
    fn new(tag: &str) -> Self {
        let lock = test_lock();
        let dir = std::env::temp_dir().join(format!("tb-orch-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let repo = create_repo(&dir);
        PathService::set_test_data_dir(Some(dir.clone()));
        chat::test_reset_child_send_hook();
        chat::test_set_child_send_mode(Some("fake"));
        let owner = format!("orch-owner-{tag}");
        let parent = chat::create(&owner, CreateAiSession {
            provider: "codex".into(), provider_id: Some("default:codex".into()), project_path: repo.clone(),
            model: None, reasoning_effort: None, resume_session_id: None,
            plan_mode: false, use_worktree: false, worktree_branch: None, permission_mode: Some("default".into()),
        }).unwrap();
        chat::test_attach_worker_for(&parent.id, &owner).unwrap();
        Env { dir, repo, owner, parent_id: parent.id, _lock: lock }
    }

    fn parent_messages(&self) -> Vec<String> {
        let mut texts = chat::test_drain_worker_messages(&self.parent_id);
        let meta = chat::metadata(&self.parent_id, &self.owner).unwrap();
        for input in meta.pending_inputs {
            texts.push(input.text);
        }
        // 模拟主控完成回合：清空测试队列并回到空闲，避免后续唤醒被当作运行中排队。
        let _ = chat::test_update_child_session(&self.parent_id, &self.owner, |data| {
            data.pending_inputs.clear();
            if data.status == "running" {
                data.status = "idle".into();
            }
        });
        texts
    }

    fn snapshot(&self, plan_id: &str) -> Orchestration {
        store::snapshot(&self.owner, plan_id).unwrap()
    }
}

fn plan(e: &Env, args: Value) -> OrchResult<Orchestration> {
    let req: PlanTasksRequest = serde_json::from_value(args).unwrap();
    plan_tasks(&e.owner, &e.parent_id, req)
}

fn task<'a>(o: &'a Orchestration, key: &str) -> &'a LogicalTask {
    o.tasks.iter().find(|t| t.key == key).unwrap_or_else(|| panic!("未找到任务 {key}"))
}

fn dispatch(e: &Env, plan_id: &str, key: &str, crid: &str, isolation: &str) -> OrchResult<DispatchOutcome> {
    let snap = e.snapshot(plan_id);
    let t = task(&snap, key).clone();
    let spec = DelegatedChildCreate {
        task: String::new(),
        title: None,
        agent: t.target.agent.clone(),
        provider_id: t.target.provider_id.clone(),
        model: t.target.model.clone(),
        reasoning_effort: t.target.reasoning_effort.clone(),
        role: t.role.clone(),
        wake_mode: "async".into(),
        permission_mode: Some("default".into()),
        use_worktree: isolation == "worktree",
        client_request_id: Some(crid.to_string()),
        max_concurrency: None,
        orchestration: None,
        raw_prompt: false,
        reuse_worktree: None,
    };
    dispatch_attempt(&e.owner, &e.parent_id, plan_id, key, spec, DispatchOptions {
        isolation: Some(isolation.to_string()),
        ..Default::default()
    })
}

fn deliver(e: &Env, child_id: &str, crid: &str, summary: &str) -> OrchResult<TaskReportResult> {
    submit_report(&e.owner, child_id, TaskReportRequest {
        kind: "delivery".into(),
        client_request_id: Some(crid.to_string()),
        summary: Some(summary.to_string()),
        tests: vec![DeliveryTest { command: "cargo test --lib".into(), status: "passed".into(), excerpt: Some("ok".into()) }],
        known_issues: vec!["暂无".into()],
        delivery_id: None, decision: None, comments: None, change_digest: None,
    })
}

fn review(e: &Env, child_id: &str, crid: &str, delivery_id: &str, decision: &str, comments: &str, digest: Option<&str>) -> OrchResult<TaskReportResult> {
    submit_report(&e.owner, child_id, TaskReportRequest {
        kind: "review".into(),
        client_request_id: Some(crid.to_string()),
        summary: None, tests: Vec::new(), known_issues: Vec::new(),
        delivery_id: Some(delivery_id.to_string()),
        decision: Some(decision.to_string()),
        comments: Some(comments.to_string()),
        change_digest: digest.map(str::to_string),
    })
}

fn update_child(e: &Env, child_id: &str, status: &str, text: &str, error: Option<&str>) {
    chat::test_update_child_session(child_id, &e.owner, |data| {
        data.status = status.into();
        if let Some(err) = error {
            data.error = Some(err.into());
        }
        if !text.is_empty() {
            data.messages.push(AiMessage {
                tool_running: false,
                id: format!("msg-{}", Uuid::new_v4()),
                role: "assistant".into(),
                text: text.into(),
                created_at: now_ms(),
                skill_name: None, subagent: None, subagent_key: None, model_switch: None,
                images: Vec::new(), todo: false, system_notice: None, agent_provider: None,
            });
        }
    }).unwrap();
}

fn open_gate_of(o: &Orchestration, key: &str, phase: &str) -> (String, u64) {
    let t = task(o, key);
    let binding = t.gates.iter().find(|b| b.phase == phase).unwrap_or_else(|| panic!("任务 {key} 缺少 {phase} 门"));
    let gate = o.gates.iter().find(|g| g.id == binding.gate_id).unwrap();
    (gate.id.clone(), gate.revision)
}

fn grant(e: &Env) -> McpSessionGrant {
    McpSessionGrant {
        token: String::new(), session_id: e.parent_id.clone(), owner: e.owner.clone(),
        project_path: e.repo.clone(), depth: 0,
    }
}

fn two_task_plan(e: &Env) -> String {
    let o = plan(e, json!({
        "clientRequestId": "plan-1",
        "tasks": [
            { "key": "A", "brief": "调研 A 模块", "target": { "agent": "claude" } },
            { "key": "B", "brief": "调研 B 模块", "target": { "agent": "codex" } },
            { "key": "C", "brief": "汇总方案", "target": { "agent": "codex" }, "dependsOn": ["A", "B"] },
        ]
    })).unwrap();
    o.id
}

#[test]
fn graph_rejects_cycle_self_dependency_and_unknown_dep_without_mutation() {
    let e = Env::new("graph-validate");
    let plan_id = two_task_plan(&e);
    let before = e.snapshot(&plan_id);
    let before_bytes = std::fs::read(e.dir.join("Orchestrations").join(format!("{plan_id}.json"))).unwrap();

    let err = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": before.plan_revision, "clientRequestId": "rev-self",
        "tasks": [{ "key": "A", "brief": "自依赖", "target": { "agent": "claude" }, "dependsOn": ["A"] }]
    })).unwrap_err();
    assert_eq!(err.code, "dependency_cycle", "{err}");
    let err = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": before.plan_revision, "clientRequestId": "rev-cycle",
        "tasks": [
            { "key": "A", "brief": "A", "target": { "agent": "claude" }, "dependsOn": ["B"] },
            { "key": "B", "brief": "B", "target": { "agent": "codex" }, "dependsOn": ["A"] },
        ]
    })).unwrap_err();
    assert_eq!(err.code, "dependency_cycle", "{err}");
    let err = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": before.plan_revision, "clientRequestId": "rev-unknown",
        "tasks": [{ "key": "A", "brief": "A", "target": { "agent": "claude" }, "dependsOn": ["NOPE"] }]
    })).unwrap_err();
    assert_eq!(err.code, "unknown_dependency", "{err}");
    let err = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": before.plan_revision, "clientRequestId": "rev-dup",
        "tasks": [
            { "key": "A", "brief": "A1", "target": { "agent": "claude" } },
            { "key": "A", "brief": "A2", "target": { "agent": "claude" } },
        ]
    })).unwrap_err();
    assert_eq!(err.code, "duplicate_task_key", "{err}");
    let err = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": 999, "clientRequestId": "rev-stale-base",
        "tasks": [{ "key": "A", "brief": "A", "target": { "agent": "claude" } }]
    })).unwrap_err();
    assert_eq!(err.code, "plan_revision_conflict", "{err}");

    let after = e.snapshot(&plan_id);
    assert_eq!(after.revision, before.revision, "校验失败不得推进修订号");
    assert_eq!(after.plan_revision, before.plan_revision);
    let after_bytes = std::fs::read(e.dir.join("Orchestrations").join(format!("{plan_id}.json"))).unwrap();
    assert_eq!(after_bytes, before_bytes, "校验失败整次请求不落盘");
}

#[test]
fn parallel_join_waits_all_prerequisites_and_unblocks_successors() {
    let e = Env::new("parallel-join");
    let o = plan(&e, json!({
        "clientRequestId": "plan-join",
        "tasks": [
            { "key": "A", "brief": "调研 A", "role": "research", "target": { "agent": "claude" } },
            { "key": "B", "brief": "调研 B", "role": "research", "target": { "agent": "codex" } },
            { "key": "C", "brief": "汇总方案", "role": "design", "target": { "agent": "codex" }, "dependsOn": ["A", "B"] },
            { "key": "D", "brief": "实施", "role": "implementation", "target": { "agent": "claude" }, "dependsOn": ["C"], "gates": [{ "phase": "before_start", "kind": "plan_approval", "prompt": "确认方案后开始实施" }] },
            { "key": "F", "brief": "并行独立任务", "role": "research", "target": { "agent": "claude" } },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    assert_eq!(task(&o, "A").execution_status, "pending");
    assert_eq!(task_status_label(&o, task(&o, "A")), "ready");
    assert_eq!(task_status_label(&o, task(&o, "B")), "ready");
    assert_eq!(task_status_label(&o, task(&o, "C")), "pending");
    // 重复声明同 clientRequestId 幂等返回同图。
    let again = plan(&e, json!({ "planId": plan_id, "clientRequestId": "plan-join", "tasks": [] })).unwrap();
    assert_eq!(again.revision, o.revision);
    assert_eq!(again.plan_revision, o.plan_revision);

    let out_a = dispatch(&e, &plan_id, "A", "a-1", "shared").unwrap();
    let a_child = out_a.child_session_id().unwrap().to_string();
    let out_b = dispatch(&e, &plan_id, "B", "b-1", "shared").unwrap();
    let b_child = out_b.child_session_id().unwrap().to_string();
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "running");
    assert_eq!(task_status_label(&snap, task(&snap, "B")), "running");

    // A 先完成并交付：C 仍须等待 B。
    deliver(&e, &a_child, "a-deliv", "A 调研完成").unwrap();
    update_child(&e, &a_child, "idle", "A 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "completed");
    assert_eq!(task_status_label(&snap, task(&snap, "C")), "pending", "汇合任务必须等待全部并行前置");
    // 普通进度不唤醒主控。
    e.parent_messages(); // 清掉 A 终态一次性唤醒
    update_child(&e, &b_child, "running", "", None);
    chat::test_update_child_session(&b_child, &e.owner, |data| {
        data.messages.push(AiMessage {
            tool_running: true, id: "progress-1".into(), role: "tool".into(), text: "cargo test".into(),
            created_at: now_ms(), skill_name: None, subagent: None, subagent_key: None,
            model_switch: None, images: Vec::new(), todo: false, system_notice: None, agent_provider: None,
        });
    }).unwrap();
    assert!(e.parent_messages().is_empty(), "子任务进度不得唤醒主控");

    deliver(&e, &b_child, "b-deliv", "B 调研完成").unwrap();
    update_child(&e, &b_child, "idle", "B 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "C")), "ready", "A/B 全部完成后 C 就绪");
    // 并行独立任务在 C 之后仍可直接派发。
    let out_f = dispatch(&e, &plan_id, "F", "f-1", "shared").unwrap();
    assert!(!out_f.deduplicated);

    let out_c = dispatch(&e, &plan_id, "C", "c-1", "shared").unwrap();
    let c_child = out_c.child_session_id().unwrap().to_string();
    deliver(&e, &c_child, "c-deliv", "方案交付").unwrap();
    update_child(&e, &c_child, "idle", "C 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "C")), "completed");
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "waiting_decision");
    let (gate_id, _) = open_gate_of(&snap, "D", "before_start");
    let gate = snap.gates.iter().find(|g| g.id == gate_id).unwrap();
    assert_eq!(gate.status, "open");
    // B/C 终态各回流一次；决策门开启本身不额外唤醒主控；收件箱出现阶段门条目与深链。
    let c_wakes = e.parent_messages();
    assert_eq!(c_wakes.len(), 2, "B 与 C 完成各回流一次：{c_wakes:?}");
    let c_wake = c_wakes.iter().find(|w| w.contains("taskKey=\"C\"")).expect("应有 C 的完成回流");
    assert!(c_wake.contains("attempt_completed"));
    assert!(e.parent_messages().is_empty(), "决策门开启不唤醒主控");
    let inbox = inbox_snapshot(&e.owner, None, Some("open")).unwrap();
    let gate_item = inbox.items.iter().find(|i| i.kind == "stage_gate" && i.gate_id.as_deref() == Some(gate_id.as_str())).expect("收件箱应有阶段门条目");
    assert_eq!(gate_item.deep_link.focus.as_deref(), Some("gate"));
    assert_eq!(gate_item.deep_link.task_id.as_deref(), Some(task(&snap, "D").id.as_str()));
    // F 并行分支不受 D 的门阻塞。
    let f_snap = inbox.items.iter().filter(|i| i.kind == "stage_gate").count();
    assert_eq!(f_snap, 1);
}

#[test]
fn gate_decision_is_idempotent_and_rejects_stale_conflicting_revision() {
    let e = Env::new("gate-idempotent");
    let o = plan(&e, json!({
        "clientRequestId": "plan-gate",
        "tasks": [
            { "key": "D", "brief": "实施", "role": "implementation", "target": { "agent": "claude" }, "gates": [{ "phase": "before_start", "prompt": "确认开始" }] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_start");
    assert_eq!(gate_rev, 1);
    // 旧修订冲突。
    let err = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "req-stale".into(), expected_revision: Some(0), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("test".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(err.code, "gate_stale_revision", "{err}");
    // 首次批准成功并生成回执。
    let first = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "req-1".into(), expected_revision: Some(1), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("android".into()), device_label: Some("Pixel".into()),
    }).unwrap();
    assert_eq!(first.status, "approved");
    assert_eq!(first.task_status, "ready");
    assert!(!first.receipt_id.is_empty());
    // 同 requestId 同决策幂等返回同一回执。
    let replay = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "req-1".into(), expected_revision: Some(1), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("android".into()), device_label: Some("Pixel".into()),
    }).unwrap();
    assert_eq!(replay.receipt_id, first.receipt_id);
    assert_eq!(replay.status, "approved");
    // 不同请求覆盖已决门 → 冲突。
    let err = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "req-2".into(), expected_revision: Some(2), decision: "rejected".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(err.code, "gate_already_decided", "{err}");
    assert_eq!(answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "req-1".into(), expected_revision: Some(2), decision: "rejected".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap_err().code, "gate_already_decided");

    // 仅一次定向唤醒（批准影响步骤），重放不重复唤醒。
    let messages = e.parent_messages();
    assert_eq!(messages.len(), 1, "批准应定向唤醒一次：{messages:?}");
    assert!(messages[0].contains(&gate_id) && messages[0].contains(first.receipt_id.as_str()));
    let snap = e.snapshot(&plan_id);
    assert_eq!(snap.inbox_receipts.len(), 1);
    assert_eq!(snap.inbox_receipts[0].client, "android");
    assert_eq!(snap.inbox_receipts[0].resolved_by, e.owner);

    // 模拟服务重启：门状态与回执保留，不重复唤醒。
    chat::test_evict_session_registry();
    store::forget_for_tests();
    chat::test_attach_worker_for(&e.parent_id, &e.owner).unwrap();
    let reloaded = get_orchestration(&e.owner, &plan_id).unwrap();
    let gate = reloaded.gates.iter().find(|g| g.id == gate_id).unwrap();
    assert_eq!(gate.status, "approved");
    assert_eq!(gate.decision.as_ref().unwrap().receipt_id, first.receipt_id);
    assert_eq!(reloaded.inbox_receipts.len(), 1);
    assert!(e.parent_messages().is_empty(), "已送达唤醒不得在重启后重复投递");
}

#[test]
fn gate_reject_or_request_changes_keeps_downstream_blocked_and_supports_modified_path() {
    let e = Env::new("gate-reject");
    let o = plan(&e, json!({
        "clientRequestId": "plan-reject",
        "tasks": [
            { "key": "C", "brief": "方案", "role": "design", "target": { "agent": "codex" } },
            { "key": "D", "brief": "实施", "role": "implementation", "target": { "agent": "claude" }, "dependsOn": ["C"], "gates": [{ "phase": "before_start", "prompt": "确认方案" }] },
            { "key": "E", "brief": "收尾", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out_c = dispatch(&e, &plan_id, "C", "c-1", "shared").unwrap();
    let c_child = out_c.child_session_id().unwrap().to_string();
    deliver(&e, &c_child, "c-deliv", "方案完成").unwrap();
    update_child(&e, &c_child, "idle", "C 完成", None);
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_start");
    let res = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "req-reject".into(), expected_revision: Some(gate_rev), decision: "rejected".into(),
        feedback: Some("方案不可接受".into()), modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap();
    assert_eq!(res.task_status, "cancelled");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "cancelled");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "blocked");
    assert!(task(&snap, "E").block_reason.as_ref().unwrap().code == "upstream_cancelled");

    // 另一计划：要求修改路径产生新修订门与修改后的 brief，后继保持锁定，再批准放行。
    // 清掉前一阶段回流绑定到唤醒请求上的显式目标，让新计划只使用本条消息声明的目标。
    let _ = chat::test_update_child_session(&e.parent_id, &e.owner, |data| { data.agent_selection_requests.clear(); });
    let o2 = plan(&e, json!({
        "clientRequestId": "plan-changes",
        "tasks": [
            { "key": "D", "brief": "旧方案", "role": "implementation", "target": { "agent": "claude" }, "gates": [{ "phase": "before_start", "prompt": "确认方案" }] },
            { "key": "E", "brief": "收尾", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan2 = o2.id.clone();
    let snap2 = e.snapshot(&plan2);
    let (gate2, rev2) = open_gate_of(&snap2, "D", "before_start");
    let changed = answer_gate(&e.owner, &plan2, &gate2, GateAnswerRequest {
        request_id: "req-change".into(), expected_revision: Some(rev2), decision: "changes_requested".into(),
        feedback: Some("补充边界测试".into()), modified_brief: Some("新方案：补充边界测试".into()),
        client: Some("desktop".into()), device_label: None,
    }).unwrap();
    assert_eq!(changed.task_status, "waiting_decision", "要求修改后等待新修订门");
    let snap2 = e.snapshot(&plan2);
    let old_gate = snap2.gates.iter().find(|g| g.id == gate2).unwrap();
    assert_eq!(old_gate.status, "superseded");
    assert_eq!(old_gate.decision.as_ref().unwrap().decision, "changes_requested");
    assert_eq!(task(&snap2, "D").brief, "新方案：补充边界测试");
    assert_eq!(task_status_label(&snap2, task(&snap2, "E")), "pending", "修改路径后继保持锁定");
    let (new_gate, new_rev) = open_gate_of(&snap2, "D", "before_start");
    assert_ne!(new_gate, gate2);
    assert_eq!(new_rev, 1);
    // 旧门作答返回 gate_superseded / 已决定冲突。
    assert!(answer_gate(&e.owner, &plan2, &gate2, GateAnswerRequest {
        request_id: "req-old".into(), expected_revision: None, decision: "approved".into(),
        feedback: None, modified_brief: None, client: None, device_label: None,
    }).is_err());
    let approved = answer_gate(&e.owner, &plan2, &new_gate, GateAnswerRequest {
        request_id: "req-approve-new".into(), expected_revision: Some(new_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("desktop".into()), device_label: None,
    }).unwrap();
    assert_eq!(approved.task_status, "ready");
}

#[test]
fn stage_gate_is_separate_from_tool_permission_approvals_and_business_question_does_not_wake() {
    let e = Env::new("gate-vs-tool");
    let o = plan(&e, json!({
        "clientRequestId": "plan-tool",
        "tasks": [
            { "key": "D", "brief": "实施", "role": "implementation", "target": { "agent": "claude" }, "gates": [{ "phase": "before_start", "prompt": "方案门" }] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_start");
    answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "gate-ok".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("test".into()), device_label: None,
    }).unwrap();
    e.parent_messages();
    let out = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let child_id = out.child_session_id().unwrap().to_string();

    // 子会话业务提问：进入收件箱，不写入阶段门，不唤醒主控。
    chat::test_update_child_session(&child_id, &e.owner, |data| {
        data.status = "approval".into();
        data.approvals.push(AiApproval {
            id: "ask-1".into(), method: "canUseTool".into(),
            details: json!({ "toolName": "AskUserQuestion", "questions": [{ "id": "q1", "question": "选择哪个数据库？", "multiSelect": false }] }),
        });
    }).unwrap();
    assert!(e.parent_messages().is_empty(), "编排路径业务提问不得直接唤醒主控");
    let inbox = inbox_snapshot(&e.owner, None, Some("open")).unwrap();
    let q = inbox.items.iter().find(|i| i.kind == "business_question").expect("收件箱应有业务提问条目");
    assert_eq!(q.approval_id.as_deref(), Some("ask-1"));
    assert_eq!(q.deep_link.session_id, child_id);
    assert!(inbox.items.iter().all(|i| i.kind != "stage_gate" || i.status == "resolved"), "工具审批/提问不得混淆为阶段门");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "running");

    // 用户通过既有审批接口作答；编排侧只生成回执，不改变权限模式。
    chat::answer(&child_id, &e.owner, AnswerAiApproval {
        approval_id: "ask-1".into(), decision: "accept".into(), answers: json!({"q1": {"answers": ["SQLite"]}}),
        feedback: None, mode_override: None,
    }).unwrap();
    chat::test_update_child_session(&child_id, &e.owner, |data| {
        data.approvals.clear();
        data.status = "running".into();
    }).unwrap();
    let snap = e.snapshot(&plan_id);
    let receipt = snap.inbox_receipts.iter().find(|r| r.kind == "business_question").expect("应写入业务提问处理回执");
    assert_eq!(receipt.decision, "accept");
    assert_eq!(receipt.gate_id, None);
    assert_eq!(task(&snap, "D").execution_status, "running");
    assert_eq!(snap.gates.iter().find(|g| g.id == gate_id).unwrap().status, "approved");
}

#[test]
fn retry_creates_new_attempt_without_deleting_history_and_keeps_explicit_selection() {
    let e = Env::new("retry-history");
    let o = plan(&e, json!({
        "clientRequestId": "plan-retry",
        "tasks": [
            { "key": "D", "brief": "实现登录", "role": "implementation",
              "target": { "agent": "claude", "providerId": "default:claude", "reasoningEffort": "high" } },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out1 = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let child1 = out1.child_session_id().unwrap().to_string();
    let attempt1_id = out1.attempt.id.clone();
    assert_eq!(out1.attempt.attempt_no, 1);
    assert_eq!(out1.attempt.selection.provider_id.as_deref(), Some("default:claude"));
    assert_eq!(out1.attempt.selection.reasoning_effort.as_deref(), Some("high"));

    // 活动尝试重试被拒绝。
    let err = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "retry-active".into(), retry_of_attempt_id: Some(attempt1_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(err.code, "attempt_still_active", "{err}");

    update_child(&e, &child1, "error", "", Some("HTTP 429 rate limit exceeded"));
    let snap = e.snapshot(&plan_id);
    let t = task(&snap, "D");
    assert_eq!(task_status_label(&snap, t), "failed");
    assert_eq!(snap.attempts.len(), 1, "失败不自动重试");
    assert_eq!(snap.attempts[0].failure.as_ref().unwrap().code, "rate_limit_exhausted");
    let failure_message = snap.attempts[0].failure.as_ref().unwrap().message.clone();
    assert!(failure_message.contains("429"));
    e.parent_messages();

    // 显式重试沿用冻结选择并保留旧尝试/失败原因。
    let out2 = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "retry-1".into(), retry_of_attempt_id: Some(attempt1_id.clone()), client: Some("web".into()), ..Default::default()
    }).unwrap();
    let attempt2 = out2.attempt.clone();
    assert_eq!(attempt2.attempt_no, 2);
    assert_ne!(attempt2.id, attempt1_id);
    assert_eq!(attempt2.selection, out1.attempt.selection, "重试必须逐字段保持显式选择");
    assert_eq!(attempt2.permission_mode.as_deref(), Some("default"));
    let prompts = chat::test_take_child_prompts();
    assert!(prompts.iter().any(|p| p.contains("实现登录") && p.contains("429")), "新尝试任务书应携带上次失败原因：{prompts:?}");
    let snap = e.snapshot(&plan_id);
    assert_eq!(snap.attempts.len(), 2);
    let old = snap.attempts.iter().find(|a| a.id == attempt1_id).unwrap();
    assert_eq!(old.status, "failed");
    assert!(old.failure.is_some());
    assert_eq!(old.superseded_by.as_deref(), Some(attempt2.id.as_str()));
    assert_eq!(snap.attempts.iter().find(|a| a.id == attempt2.id).unwrap().status, "running");

    // 相同 requestId 重放幂等返回已有尝试，不新建。
    let replay = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "retry-1".into(), retry_of_attempt_id: Some(attempt1_id.clone()), ..Default::default()
    }).unwrap();
    assert!(replay.deduplicated);
    assert_eq!(replay.attempt.id, attempt2.id);
    assert_eq!(e.snapshot(&plan_id).attempts.len(), 2);

    // 显式目标锁定：不能通过重试请求覆盖。
    update_child(&e, &out2.child_session_id().unwrap().to_string(), "error", "", Some("boom"));
    let err = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "retry-override".into(), retry_of_attempt_id: Some(attempt2.id.clone()),
        target: Some(AgentSelection { agent: "codex".into(), provider_id: None, model: None, reasoning_effort: None }),
        ..Default::default()
    }).unwrap_err();
    assert_eq!(err.code, "target_selection_locked", "{err}");
    // retryOfAttemptId 不匹配旧尝试被拒绝。
    let err = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "retry-stale".into(), retry_of_attempt_id: Some(attempt1_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(err.code, "stale_attempt", "{err}");
}

#[test]
fn stale_attempt_result_cannot_unlock_successors_or_overwrite_current_agent() {
    let e = Env::new("stale-fence");
    let o = plan(&e, json!({
        "clientRequestId": "plan-stale",
        "tasks": [
            { "key": "D", "brief": "实现", "role": "implementation", "target": { "agent": "claude" } },
            { "key": "E", "brief": "后续", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out1 = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let child1 = out1.child_session_id().unwrap().to_string();
    let attempt1 = out1.attempt.id.clone();
    update_child(&e, &child1, "error", "", Some("进程退出"));
    e.parent_messages();
    let out2 = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "retry-stale".into(), retry_of_attempt_id: Some(attempt1.clone()), ..Default::default()
    }).unwrap();
    let attempt2 = out2.attempt.id.clone();
    e.parent_messages();

    // 旧尝试迟到终态/迟到交付：仅记审计，不解锁后继、不改当前任务、不唤醒主控。
    update_child(&e, &child1, "idle", "旧尝试迟到完成", None);
    let late_delivery = deliver(&e, &child1, "deliv-late", "旧交付");
    assert_eq!(late_delivery.unwrap_err().code, "stale_attempt");
    assert!(e.parent_messages().is_empty(), "迟到旧尝试不得再次唤醒主控");
    let snap = e.snapshot(&plan_id);
    let t = task(&snap, "D");
    assert_eq!(t.current_attempt_id.as_deref(), Some(attempt2.as_str()));
    assert_eq!(task_status_label(&snap, t), "running");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "pending", "旧尝试不得解锁后继");
    let old = snap.attempts.iter().find(|a| a.id == attempt1).unwrap();
    assert!(!old.late_events.is_empty(), "迟到事件应记入有界审计");
    assert!(snap.deliveries.is_empty(), "旧尝试交付不得落库");

    // 父会话卡片：旧尝试卡片停在终态，当前尝试卡片仍 running 且不被覆盖。
    let parent = chat::metadata(&e.parent_id, &e.owner).unwrap();
    let old_card = parent.agents.iter().find(|a| a.task_id == out1.attempt.agent_task_id.clone().unwrap()).unwrap();
    let new_card = parent.agents.iter().find(|a| a.task_id == out2.attempt.agent_task_id.clone().unwrap()).unwrap();
    assert_eq!(old_card.attempt_id.as_deref(), Some(attempt1.as_str()));
    assert_eq!(old_card.status, "completed");
    assert_eq!(new_card.status, "running");
    assert_eq!(new_card.summary, None, "旧尝试事件不得覆盖当前尝试卡片摘要");

    // 当前尝试重复终态只处理一次、只唤醒一次。
    let child2 = out2.child_session_id().unwrap().to_string();
    deliver(&e, &child2, "d2-deliv", "D2 交付").unwrap();
    update_child(&e, &child2, "idle", "D2 完成", None);
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "当前尝试终态只唤醒一次：{wakes:?}");
    // 直接重复触发同一事件不重复唤醒。
    on_child_session_event(ChildSessionEvent {
        child_session_id: child2.clone(), parent_session_id: e.parent_id.clone(), owner: e.owner.clone(),
        agent_task_id: out2.attempt.agent_task_id.clone().unwrap_or_default(),
        status: "idle".into(), error: None, summary: Some("D2 完成".into()),
        has_pending_approval: false, business_question: None, approval_count: 0,
        provider: "claude".into(), title: "D".into(),
    });
    assert!(e.parent_messages().is_empty(), "重复终态不得重复唤醒");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "completed");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "ready");
}

#[test]
fn retry_rejected_while_attempt_status_unknown_after_missing_child_reconcile() {
    let e = Env::new("reconcile-missing");
    let plan_id = two_task_plan(&e);
    let out = dispatch(&e, &plan_id, "A", "a-1", "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    let attempt_id = out.attempt.id.clone();
    // 模拟重启后无法读取子会话（文件丢失）：needs_reconciliation 不等于已停止。
    std::fs::remove_file(e.dir.join("AiSessions").join(format!("{child}.json"))).unwrap();
    chat::test_evict_session_registry();
    store::forget_for_tests();
    let snap = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = snap.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "needs_reconciliation");
    assert_eq!(task(&snap, "A").block_reason.as_ref().unwrap().code, "needs_reconciliation");
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "blocked");
    let err = retry_task(&e.owner, &plan_id, &out.task_id, TaskRetryRequest {
        request_id: "retry-unknown".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(err.code, "attempt_status_unknown", "{err}");
}

#[test]
fn disconnect_and_wait_timeout_do_not_stop_or_duplicate_attempt() {
    let e = Env::new("wait-timeout");
    let o = plan(&e, json!({
        "clientRequestId": "plan-wait",
        "tasks": [{ "key": "A", "brief": "长任务", "role": "research", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let g = grant(&e);
    let (payload, is_err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "长任务", "target": { "agent": "claude" }, "planId": plan_id, "taskKey": "A",
        "mode": "wait", "timeoutMs": 1, "clientRequestId": "wait-1",
    }));
    assert!(!is_err, "{payload}");
    assert_eq!(payload["attemptNo"], 1);
    let child_id = payload["childSessionId"].as_str().unwrap().to_string();
    let attempt_id = payload["attemptId"].as_str().unwrap().to_string();
    let snap = e.snapshot(&plan_id);
    let attempt = snap.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "running", "wait 超时不得停止尝试");
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "running");
    // 客户端重复查询状态/重连不产生新尝试、不把尝试标停止。
    let (status_payload, err) = execute_tool(&g, "tb_task_status", &json!({ "taskId": payload["taskId"] }));
    assert!(!err, "{status_payload}");
    assert_eq!(status_payload["orchestration"]["attemptStatus"], "running");
    let (status_payload2, _) = execute_tool(&g, "tb_task_status", &json!({ "taskId": payload["taskId"] }));
    assert_eq!(status_payload2["orchestration"]["attemptNo"], 1);
    assert_eq!(e.snapshot(&plan_id).attempts.len(), 1);
    // 旧升级接口不得把 orchestrated 尝试改成 async 唤醒。
    chat::delegate_upgrade_wake_async(&child_id, &e.owner).unwrap();
    let child = chat::metadata(&child_id, &e.owner).unwrap();
    assert_eq!(child.delegated_from.as_ref().unwrap().wake_mode, "orchestrated");
    // 相同 clientRequestId 重复派发幂等返回同一尝试。
    let (dedup, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "长任务", "target": { "agent": "claude" }, "planId": plan_id, "taskKey": "A",
        "clientRequestId": "wait-1",
    }));
    assert!(!err, "{dedup}");
    assert_eq!(dedup["deduplicated"], true);
    assert_eq!(dedup["attemptId"].as_str(), Some(attempt_id.as_str()));
    assert_eq!(e.snapshot(&plan_id).attempts.len(), 1);
}

#[test]
fn legacy_delegation_without_plan_keeps_original_wake_and_ack_behavior() {
    let e = Env::new("legacy-compat");
    let g = grant(&e);
    let (payload, is_err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "传统委托任务", "target": { "agent": "claude" }, "clientRequestId": "legacy-1",
    }));
    assert!(!is_err, "{payload}");
    let child_id = payload["childSessionId"].as_str().unwrap().to_string();
    let child = chat::metadata(&child_id, &e.owner).unwrap();
    let origin = child.delegated_from.as_ref().unwrap();
    assert_eq!(origin.orchestration_id, None);
    assert_eq!(origin.wake_mode, "async");
    assert!(!origin.result_acked);
    update_child(&e, &child_id, "idle", "传统委托完成报告", None);
    let messages = e.parent_messages();
    assert_eq!(messages.len(), 1, "旧委托仍按原逻辑唤醒一次：{messages:?}");
    assert!(messages[0].contains("<delegation_result") && messages[0].contains("传统委托完成报告"));
    assert!(chat::metadata(&child_id, &e.owner).unwrap().delegated_from.as_ref().unwrap().result_acked);
    // 未产生任何编排文件/条目。
    let orch_dir = e.dir.join("Orchestrations");
    let count = std::fs::read_dir(&orch_dir).map(|d| d.count()).unwrap_or(0);
    assert_eq!(count, 0, "旧委托路径不得创建编排聚合文件");
}

#[test]
fn delivery_requires_current_attempt_and_computes_baseline_change_digest() {
    let e = Env::new("delivery-digest");
    let plan_id = two_task_plan(&e);
    let out = dispatch(&e, &plan_id, "A", "a-1", "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    let head = String::from_utf8_lossy(&git(&e.repo, &["rev-parse", "HEAD"]).stdout).trim().to_string();
    // 缺 summary / 非法测试状态 → 结构化错误，尝试仍可修正后提交。
    let bad = submit_report(&e.owner, &child, TaskReportRequest { kind: "delivery".into(), summary: None, ..Default::default() }).unwrap_err();
    assert_eq!(bad.code, "delivery_invalid");
    let bad = submit_report(&e.owner, &child, TaskReportRequest {
        kind: "delivery".into(), summary: Some("完成".into()),
        tests: vec![DeliveryTest { command: "cargo test".into(), status: "maybe".into(), excerpt: None }], ..Default::default()
    }).unwrap_err();
    assert_eq!(bad.code, "delivery_invalid");
    // 在共享工作区修改已跟踪文件：服务端计算真实差异摘要。
    std::fs::write(std::path::Path::new(&e.repo).join("README.md"), "initial\nfeature line\n").unwrap();
    let first = deliver(&e, &child, "deliv-key-1", "A 交付").unwrap();
    assert!(!first.duplicate);
    let snap = e.snapshot(&plan_id);
    let delivery = snap.deliveries.iter().find(|d| d.id == first.delivery_id.clone().unwrap()).unwrap();
    assert_eq!(delivery.baseline.base_commit, head);
    assert_eq!(delivery.baseline.isolation, "shared");
    assert!(delivery.change_ref.dirty, "未提交改动应计入 changeRef");
    assert!(delivery.change_ref.stat.contains("README.md"), "{:?}", delivery.change_ref.stat);
    let recomputed = worktrees::compute_change_digest(&delivery.baseline.base_commit, &delivery.change_ref.head_commit, &delivery.change_ref.diff_digest);
    assert_eq!(delivery.change_digest, recomputed, "changeDigest 必须由服务端计算且可复核");
    // 同 clientRequestId 幂等。
    let dup = deliver(&e, &child, "deliv-key-1", "A 交付").unwrap();
    assert!(dup.duplicate);
    assert_eq!(dup.delivery_id, first.delivery_id);
    assert_eq!(e.snapshot(&plan_id).deliveries.len(), 1);
    // 新提交生成新轮次并引用旧交付。
    let second = deliver(&e, &child, "deliv-key-2", "A 二次交付").unwrap();
    let snap = e.snapshot(&plan_id);
    let d2 = snap.deliveries.iter().find(|d| d.id == second.delivery_id.clone().unwrap()).unwrap();
    assert_eq!(d2.round, 2);
    assert_eq!(d2.previous_delivery_id.as_deref(), first.delivery_id.as_deref());
    // 执行结束且有效交付存在 → awaiting_review（reviewRequired=true）。
    update_child(&e, &child, "idle", "A 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "completed"); // two_task_plan 中 A reviewRequired=false
    assert_eq!(task(&snap, "A").accepted_delivery_id.as_deref(), second.delivery_id.as_deref());
}

#[test]
fn execution_completion_without_delivery_blocks_task_and_late_delivery_unblocks() {
    let e = Env::new("delivery-missing");
    let o = plan(&e, json!({
        "clientRequestId": "plan-missing",
        "tasks": [
            { "key": "A", "brief": "调研", "role": "research", "target": { "agent": "claude" } },
            { "key": "B", "brief": "依赖 A", "role": "test", "target": { "agent": "codex" }, "dependsOn": ["A"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out = dispatch(&e, &plan_id, "A", "a-1", "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    update_child(&e, &child, "idle", "已结束但未结构化交付", None);
    let snap = e.snapshot(&plan_id);
    let a = task(&snap, "A");
    assert_eq!(task_status_label(&snap, a), "blocked");
    assert_eq!(a.block_reason.as_ref().unwrap().code, "delivery_missing");
    assert_eq!(task_status_label(&snap, task(&snap, "B")), "pending", "缺交付不得推进后继");
    assert_eq!(task_status_label(&snap, task(&snap, "A")).is_empty(), false);
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "阻塞事实定向回流一次");
    assert!(wakes[0].contains("delivery_missing") && wakes[0].contains("tb_task_report"));
    // 补交结构化交付后解除阻断并接受。
    deliver(&e, &child, "late-deliv", "补交交付").unwrap();
    let snap = e.snapshot(&plan_id);
    let a = task(&snap, "A");
    assert_eq!(task_status_label(&snap, a), "completed");
    assert!(a.accepted_delivery_id.is_some());
    assert_eq!(task_status_label(&snap, task(&snap, "B")), "ready");
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "补交交付后解锁后继应定向通知一次");
}

#[test]
fn review_must_reference_same_change_digest_and_reject_stale_delivery() {
    let e = Env::new("review-closed-loop");
    let o = plan(&e, json!({
        "clientRequestId": "plan-review",
        "tasks": [
            { "key": "D", "brief": "实现功能", "role": "implementation", "reviewRequired": true, "target": { "agent": "claude" } },
            { "key": "E", "brief": "审阅实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "F", "brief": "收尾", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out_d = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let d_child = out_d.child_session_id().unwrap().to_string();
    let deliv = deliver(&e, &d_child, "d-deliv-1", "D 交付").unwrap();
    let delivery_id = deliv.delivery_id.clone().unwrap();
    let digest = deliv.change_digest.clone().unwrap();
    update_child(&e, &d_child, "idle", "D 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review", "执行完成不等于审核通过");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "ready", "审阅任务在目标有可审交付后就绪");
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "pending", "未审核通过前后继保持锁定");
    e.parent_messages();

    let out_e = dispatch(&e, &plan_id, "E", "e-1", "shared").unwrap();
    let e_child = out_e.child_session_id().unwrap().to_string();
    // 引用不一致的 changeDigest → delivery_stale。
    let err = review(&e, &e_child, "rev-bad-digest", &delivery_id, "approved", "通过", Some("cd-wrong")).unwrap_err();
    assert_eq!(err.code, "delivery_stale", "{err}");
    // 交付后工作区代码变化 → 服务端重算摘要不一致 → delivery_stale。
    let feature = std::path::Path::new(&e.repo).join("changed-after-delivery.txt");
    std::fs::write(&feature, "mutated\n").unwrap();
    let err = review(&e, &e_child, "rev-stale", &delivery_id, "approved", "通过", Some(&digest)).unwrap_err();
    assert_eq!(err.code, "delivery_stale", "{err}");
    std::fs::remove_file(&feature).unwrap();
    // 恢复正常后通过；重复同请求幂等。
    let approved = review(&e, &e_child, "rev-ok", &delivery_id, "approved", "审阅通过", Some(&digest)).unwrap();
    assert!(!approved.duplicate);
    let replay = review(&e, &e_child, "rev-ok", &delivery_id, "approved", "审阅通过", Some(&digest)).unwrap();
    assert!(replay.duplicate);
    assert_eq!(replay.review_id, approved.review_id);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task(&snap, "D").review_status, "approved");
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "completed");
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "ready", "审核通过才解锁后继");
    let review_rec = snap.reviews.iter().find(|r| r.id == approved.review_id.clone().unwrap()).unwrap();
    assert_eq!(review_rec.referenced_change_digest, digest);
    assert!(snap.inbox_receipts.iter().any(|r| r.kind == "delivery_review" && r.decision == "approved"));
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "审阅通过解锁后继定向唤醒一次：{wakes:?}");
    assert!(wakes[0].contains("review_approved") && wakes[0].contains("F"));
    // 审阅任务自身结构化报告已满足，子会话结束可正常完成。
    update_child(&e, &e_child, "idle", "审阅完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "completed");
}

#[test]
fn changes_requested_requires_new_delivery_and_preserves_old_history() {
    let e = Env::new("review-rework");
    let o = plan(&e, json!({
        "clientRequestId": "plan-rework",
        "tasks": [
            { "key": "D", "brief": "实现功能", "role": "implementation", "reviewRequired": true, "target": { "agent": "claude" } },
            { "key": "E", "brief": "审阅实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "F", "brief": "收尾", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out_d1 = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let d1_child = out_d1.child_session_id().unwrap().to_string();
    let d1_delivery = deliver(&e, &d1_child, "d-deliv-r1", "第一轮交付").unwrap();
    update_child(&e, &d1_child, "idle", "D1 完成", None);
    let out_e1 = dispatch(&e, &plan_id, "E", "e-1", "shared").unwrap();
    let e1_child = out_e1.child_session_id().unwrap().to_string();
    let returned = review(&e, &e1_child, "rev-r1", &d1_delivery.delivery_id.clone().unwrap(), "changes_requested", "缺少边界测试", None).unwrap();
    assert_eq!(returned.task_status, "changes_requested");
    update_child(&e, &e1_child, "idle", "E1 审阅完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "changes_requested");
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "pending", "退回不解锁后继");
    assert_eq!(task(&snap, "D").review_status, "changes_requested");
    assert!(snap.deliveries.iter().any(|d| d.id == d1_delivery.delivery_id.clone().unwrap()), "旧交付不可变保留");
    assert!(snap.reviews.iter().any(|r| r.id == returned.review_id.clone().unwrap()), "旧审阅保留");

    // 新尝试 D2 携带退回意见，再次交付新轮次。
    e.parent_messages();
    let out_d2 = retry_task(&e.owner, &plan_id, &out_d1.task_id, TaskRetryRequest {
        request_id: "retry-d2".into(), retry_of_attempt_id: Some(out_d1.attempt.id.clone()), ..Default::default()
    }).unwrap();
    let d2_child = out_d2.child_session_id().unwrap().to_string();
    let prompts = chat::test_take_child_prompts();
    assert!(prompts.iter().any(|p| p.contains("缺少边界测试")), "退回意见应进入新尝试任务书：{prompts:?}");
    let d2_delivery = deliver(&e, &d2_child, "d-deliv-r2", "第二轮交付").unwrap();
    assert_ne!(d2_delivery.delivery_id, d1_delivery.delivery_id);
    update_child(&e, &d2_child, "idle", "D2 完成", None);
    let snap = e.snapshot(&plan_id);
    let d2_rec = snap.deliveries.iter().find(|d| d.id == d2_delivery.delivery_id.clone().unwrap()).unwrap();
    assert_eq!(d2_rec.round, 2);
    assert_eq!(d2_rec.previous_delivery_id, d1_delivery.delivery_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review");

    // 以计划修订新增第二轮审阅任务 E2（不能复用已完成的 E1）。
    let rev = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": snap.plan_revision, "clientRequestId": "plan-rework-rev2",
        "tasks": [
            { "key": "D", "brief": "实现功能", "role": "implementation", "reviewRequired": true, "target": { "agent": "claude" } },
            { "key": "E", "brief": "审阅实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "E2", "brief": "第二轮审阅", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "F", "brief": "收尾", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    assert_eq!(task_status_label(&rev, task(&rev, "E2")), "ready", "新审阅任务在当前交付就绪后可派发");
    let out_e2 = dispatch(&e, &plan_id, "E2", "e-2", "shared").unwrap();
    let e2_child = out_e2.child_session_id().unwrap().to_string();
    // 用旧交付发起审阅 → delivery_stale（旧交付审阅不能批准新交付）。
    let err = review(&e, &e2_child, "rev-old-deliv", &d1_delivery.delivery_id.clone().unwrap(), "approved", "尝试批旧交付", None).unwrap_err();
    assert_eq!(err.code, "delivery_stale", "{err}");
    // 新交付审阅通过。
    let approved = review(&e, &e2_child, "rev-r2", &d2_delivery.delivery_id.clone().unwrap(), "approved", "通过", None).unwrap();
    assert_eq!(approved.task_status, "completed");
    update_child(&e, &e2_child, "idle", "E2 审阅完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "completed");
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "ready");
    assert_eq!(snap.reviews.len(), 2, "旧审阅与新审阅均保留");
}

#[test]
fn late_review_from_cancelled_attempt_is_fenced() {
    let e = Env::new("late-review");
    let o = plan(&e, json!({
        "clientRequestId": "plan-late-review",
        "tasks": [
            { "key": "D", "brief": "实现", "role": "implementation", "reviewRequired": true, "target": { "agent": "claude" } },
            { "key": "E", "brief": "审阅", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out_d = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let d_child = out_d.child_session_id().unwrap().to_string();
    let deliv = deliver(&e, &d_child, "d-deliv", "D 交付").unwrap();
    update_child(&e, &d_child, "idle", "D 完成", None);
    let out_e = dispatch(&e, &plan_id, "E", "e-1", "shared").unwrap();
    let e_child = out_e.child_session_id().unwrap().to_string();
    let cancelled = cancel_task(&e.owner, &plan_id, &out_e.task_id, TaskCancelRequest {
        request_id: Some("cancel-e".into()), reason: Some("改派".into()), client: Some("web".into()), device_label: None,
    }).unwrap();
    assert_eq!(task_status_label(&cancelled, task(&cancelled, "E")), "cancelled");
    let err = review(&e, &e_child, "rev-late", &deliv.delivery_id.clone().unwrap(), "approved", "迟到审阅", None).unwrap_err();
    assert_eq!(err.code, "stale_attempt", "{err}");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review", "迟到审阅不得批准交付");
    assert_eq!(task(&snap, "D").review_status, "pending");
    assert!(snap.attempts.iter().find(|a| a.id == out_e.attempt.id).unwrap().late_events.iter().any(|ev| ev.kind == "late_review"));
}

#[test]
fn restart_reconciles_active_attempts_without_auto_retry_or_duplicate_dispatch() {
    let e = Env::new("restart-reconcile");
    let o = plan(&e, json!({
        "clientRequestId": "plan-restart",
        "tasks": [
            { "key": "A", "brief": "实施", "role": "implementation", "target": { "agent": "claude" }, "gates": [{ "phase": "before_start", "prompt": "确认" }] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "A", "before_start");
    answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "approve".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("test".into()), device_label: None,
    }).unwrap();
    let out = dispatch(&e, &plan_id, "A", "a-1", "shared").unwrap();
    let attempt_id = out.attempt.id.clone();
    let child = out.child_session_id().unwrap().to_string();
    e.parent_messages();
    // 让子会话文件停在 running（未正常收尾），模拟服务进程重启。
    chat::test_evict_session_registry();
    store::forget_for_tests();
    chat::test_attach_worker_for(&e.parent_id, &e.owner).unwrap();
    let reloaded = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = reloaded.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "interrupted", "重启后活动尝试按 interrupted 对账");
    assert_eq!(attempt.failure.as_ref().unwrap().code, "restart_interrupted");
    assert_eq!(task_status_label(&reloaded, task(&reloaded, "A")), "interrupted");
    assert_eq!(reloaded.attempts.len(), 1, "重启不自动重试");
    assert_eq!(reloaded.gates.iter().find(|g| g.id == gate_id).unwrap().status, "approved", "已决门与回执保留");
    assert_eq!(reloaded.inbox_receipts.len(), 1);
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "重启对账只回流一次中断事实：{wakes:?}");
    // 再次读取不重复唤醒/重复派发。
    let again = get_orchestration(&e.owner, &plan_id).unwrap();
    assert_eq!(again.attempts.len(), 1);
    assert!(e.parent_messages().is_empty());
    let child_meta = chat::metadata(&child, &e.owner).unwrap();
    assert_eq!(child_meta.status, "interrupted");
    // 需显式重试恢复。
    let resumed = retry_task(&e.owner, &plan_id, &out.task_id, TaskRetryRequest {
        request_id: "retry-after-restart".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap();
    assert_eq!(resumed.attempt.attempt_no, 2);
    assert_eq!(resumed.attempt.status, "running");
}

#[test]
fn worktree_records_explicit_base_commit_and_cleanup_protection() {
    let e = Env::new("worktree-guard");
    // 主工作区先产生未提交改动：只记录边界，绝不能被 stash/搬运/清理。
    std::fs::write(std::path::Path::new(&e.repo).join("local-wip.txt"), "user wip\n").unwrap();
    let head = String::from_utf8_lossy(&git(&e.repo, &["rev-parse", "HEAD"]).stdout).trim().to_string();
    let o = plan(&e, json!({
        "clientRequestId": "plan-wt",
        "tasks": [{ "key": "D", "brief": "隔离实现", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let out = dispatch(&e, &plan_id, "D", "d-1", "worktree").unwrap();
    let attempt = out.attempt.clone();
    let child = out.child_session_id().unwrap().to_string();
    let wt_id = attempt.worktree_id.clone().expect("尝试应绑定 Worktree 记录");
    let snap = e.snapshot(&plan_id);
    let record = snap.worktrees.iter().find(|w| w.id == wt_id).unwrap();
    assert_eq!(record.base_commit, head, "必须记录显式起始提交");
    assert!(record.source_dirty, "必须记录主工作区未提交改动边界");
    assert!(record.source_status_summary.as_deref().unwrap_or("").contains("local-wip.txt"));
    assert_eq!(record.stage, "active");
    assert_eq!(record.session_id.as_deref(), Some(child.as_str()));
    assert!(!record.branch.is_empty() && !record.path.is_empty());
    assert!(std::path::Path::new(&record.path).is_dir());
    assert!(std::path::Path::new(&e.repo).join("local-wip.txt").is_file(), "主工作区未提交改动必须原样保留");
    let child_meta = chat::metadata(&child, &e.owner).unwrap();
    let wt_info = child_meta.worktree.as_ref().expect("子会话应携带 Worktree 信息");
    assert_eq!(wt_info.base_commit.as_deref(), Some(head.as_str()));
    let agent_card = chat_meta_agent(&e, &attempt.agent_task_id.clone().unwrap());
    assert_eq!(agent_card.worktree_base_commit.as_deref(), Some(head.as_str()));

    // 子会话结束（避免清理被活跃会话拦截）后，在 Worktree 内提交一个新提交制造未合并状态。
    update_child(&e, &child, "idle", "D 完成但未交付", None);
    deliver(&e, &child, "wt-deliv-0", "补交交付").unwrap();
    std::fs::write(std::path::Path::new(&record.path).join("feature.rs"), "pub fn f() {}\n").unwrap();
    git_ok(&record.path, &["add", "feature.rs"]);
    git_ok(&record.path, &["-c", "commit.gpgsign=false", "commit", "-m", "worktree change"]);
    let blocked = cleanup_worktree(&e.owner, &plan_id, &wt_id).unwrap();
    assert!(!blocked.removed);
    assert_eq!(blocked.reason.as_ref().unwrap().code, "worktree_unmerged", "{blocked:?}");
    assert_eq!(blocked.stage, "cleanup_blocked");
    assert!(std::path::Path::new(&record.path).is_dir(), "未合并时工作副本必须保留");
    assert!(git(&e.repo, &["rev-parse", "--verify", &format!("refs/heads/{}", record.branch)]).status.success(), "未合并时分支必须保留");
    let snap = e.snapshot(&plan_id);
    let record_now = snap.worktrees.iter().find(|w| w.id == wt_id).unwrap();
    assert_eq!(record_now.cleanup_reason.as_ref().unwrap().code, "worktree_unmerged");
    assert_eq!(record_now.last_checked_unmerged, Some(true));

    // 再制造未提交改动：脏工作区优先拦截。
    std::fs::write(std::path::Path::new(&record.path).join("dirty.txt"), "dirty\n").unwrap();
    let dirty = cleanup_worktree(&e.owner, &plan_id, &wt_id).unwrap();
    assert_eq!(dirty.reason.as_ref().unwrap().code, "worktree_dirty", "{dirty:?}");
    assert!(std::path::Path::new(&record.path).join("dirty.txt").is_file(), "脏文件不得被 --force 删除");
    std::fs::remove_file(std::path::Path::new(&record.path).join("dirty.txt")).unwrap();

    // 活动会话引用同一 Worktree 时清理拒绝（模拟子会话重新进入运行态）。
    let _ = e.snapshot(&plan_id);
    chat::test_update_child_session(&child, &e.owner, |data| data.status = "running".into()).unwrap();
    let active_cleanup = cleanup_worktree(&e.owner, &plan_id, &wt_id).unwrap();
    assert_eq!(active_cleanup.reason.as_ref().unwrap().code, "worktree_active", "{active_cleanup:?}");
    chat::test_update_child_session(&child, &e.owner, |data| data.status = "idle".into()).unwrap();

    // 合并分支到主仓库后清理成功且保留分支。
    git_ok(&e.repo, &["merge", "--no-ff", "-m", "merge wt", &record.branch]);
    let cleaned = cleanup_worktree(&e.owner, &plan_id, &wt_id).unwrap();
    assert!(cleaned.removed, "{cleaned:?}");
    assert_eq!(cleaned.stage, "cleaned");
    assert!(cleaned.reason.is_none());
    assert!(!std::path::Path::new(&record.path).exists(), "清理后工作副本移除");
    assert!(git(&e.repo, &["rev-parse", "--verify", &format!("refs/heads/{}", record.branch)]).status.success(), "默认保留本地分支以便追溯");
    assert!(std::path::Path::new(&e.repo).join("local-wip.txt").is_file(), "整个清理过程不触碰主工作区未提交改动");
    // 重复清理幂等返回现状。
    let again = cleanup_worktree(&e.owner, &plan_id, &wt_id).unwrap();
    assert!(!again.removed);
    assert_eq!(again.stage, "cleaned");
}

fn chat_meta_agent(e: &Env, agent_task_id: &str) -> AiAgent {
    chat::metadata(&e.parent_id, &e.owner).unwrap().agents.into_iter().find(|a| a.task_id == agent_task_id).expect("父会话应有尝试卡片")
}

#[test]
fn worktree_stage_failures_are_visible_and_failures_roll_back_clean_checkout() {
    let e = Env::new("worktree-stage-fail");
    let o = plan(&e, json!({
        "clientRequestId": "plan-wt-fail",
        "tasks": [
            { "key": "D", "brief": "隔离实现", "role": "implementation", "target": { "agent": "claude" } },
            { "key": "A", "brief": "共享实现", "role": "implementation", "target": { "agent": "claude" } },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    // 模拟子会话启动失败（send 失败）：Worktree 已创建后回滚清理，并区分阶段 agent_starting/spawn_failed。
    chat::test_set_child_send_mode(Some("fail"));
    let err = dispatch(&e, &plan_id, "D", "d-fail", "worktree").unwrap_err();
    assert_eq!(err.code, "spawn_failed", "{err}");
    let snap = e.snapshot(&plan_id);
    let task_d = snap.attempts.iter().find(|a| a.task_id == task(&snap, "D").id).unwrap();
    assert_eq!(task_d.status, "failed");
    assert!(task_d.worktree_id.is_some());
    let wt = snap.worktrees.iter().find(|w| w.id == task_d.worktree_id.clone().unwrap()).unwrap();
    assert_eq!(wt.stage, "failed");
    let stage_error = wt.stage_error.as_ref().unwrap();
    assert_eq!(stage_error.stage, "agent_starting");
    assert_eq!(stage_error.code, "spawn_failed");
    assert!(!std::path::Path::new(&wt.path).exists(), "失败回滚应移除干净且未启动的副本");
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "failed");
    let err = dispatch(&e, &plan_id, "A", "a-fail", "shared").unwrap_err();
    assert_eq!(err.code, "spawn_failed", "{err}");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task(&snap, "A").execution_status, "failed");
    assert_eq!(snap.attempts.iter().filter(|a| a.status == "failed").count(), 2);
    // 恢复发送后显式重试可成功。
    chat::test_set_child_send_mode(Some("fake"));
    let out = retry_task(&e.owner, &plan_id, &task(&snap, "D").id, TaskRetryRequest {
        request_id: "retry-d".into(), retry_of_attempt_id: Some(task_d.id.clone()), ..Default::default()
    }).unwrap();
    assert_eq!(out.attempt.attempt_no, 2);
    assert_eq!(out.attempt.status, "running");
    assert_eq!(out.attempt.isolation, "worktree");
}

#[test]
fn inbox_receipts_are_persisted_idempotent_and_survive_restart() {
    let e = Env::new("inbox-receipts");
    let o = plan(&e, json!({
        "clientRequestId": "plan-inbox",
        "tasks": [
            { "key": "D", "brief": "实施", "role": "implementation", "reviewRequired": true, "target": { "agent": "claude" }, "gates": [{ "phase": "before_start", "prompt": "确认开始" }] },
            { "key": "B", "brief": "失败任务", "role": "research", "target": { "agent": "codex" } },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_start");
    // 失败任务产生 task_blocked 条目。
    let out_b = dispatch(&e, &plan_id, "B", "b-1", "shared").unwrap();
    let b_child = out_b.child_session_id().unwrap().to_string();
    update_child(&e, &b_child, "error", "", Some("CLI 崩溃"));
    e.parent_messages();
    // D 批准门 → 派发 → 交付 → 完成 → awaiting_review 条目。
    answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "gate-inbox".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap();
    let out_d = dispatch(&e, &plan_id, "D", "d-1", "shared").unwrap();
    let d_child = out_d.child_session_id().unwrap().to_string();
    deliver(&e, &d_child, "d-deliv", "交付完成").unwrap();
    update_child(&e, &d_child, "idle", "D 完成", None);
    e.parent_messages();

    let inbox = inbox_snapshot(&e.owner, None, Some("open")).unwrap();
    assert!(inbox.items.iter().any(|i| i.kind == "task_blocked" && i.summary.contains("CLI 崩溃")), "应包含任务阻塞条目");
    let review_item = inbox.items.iter().find(|i| i.kind == "delivery_review").expect("应包含交付待审条目");
    assert_eq!(review_item.status, "open");
    assert_eq!(review_item.deep_link.focus.as_deref(), Some("delivery"));
    assert!(review_item.deep_link.task_id.is_some());
    assert!(inbox.items.iter().all(|i| i.kind != "stage_gate" || i.status == "resolved"), "已决阶段门转 resolved");
    let gate_receipt = inbox.receipts.iter().find(|r| r.gate_id.as_deref() == Some(gate_id.as_str())).expect("阶段门回执持久化");
    assert_eq!(gate_receipt.decision, "approved");

    // 重启后回执与收件箱快照仍从持久文件重建。
    chat::test_evict_session_registry();
    store::forget_for_tests();
    let after = inbox_snapshot(&e.owner, None, None).unwrap();
    assert!(after.receipts.iter().any(|r| r.receipt_id == gate_receipt.receipt_id));
    assert!(after.items.iter().any(|i| i.kind == "delivery_review" && i.status == "open"));
    assert!(after.items.iter().any(|i| i.kind == "task_blocked" && i.status == "open"));
    // 项目过滤与状态过滤生效。
    let filtered = inbox_snapshot(&e.owner, Some(&e.repo), Some("resolved")).unwrap();
    assert!(filtered.items.iter().all(|i| i.status == "resolved"));
    assert!(inbox_snapshot(&e.owner, Some("D:/other-project"), None).unwrap().items.is_empty());
}

#[test]
fn ordinary_progress_never_creates_inbox_item_or_wakes_coordinator() {
    let e = Env::new("progress-no-inbox");
    let plan_id = two_task_plan(&e);
    let out = dispatch(&e, &plan_id, "A", "a-1", "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    let baseline = inbox_snapshot(&e.owner, None, None).unwrap().items.len();
    for index in 0..3 {
        chat::test_update_child_session(&child, &e.owner, |data| {
            data.status = if index == 1 { "approval".into() } else { "running".into() };
            if index == 1 {
                data.approvals.push(AiApproval { id: "tool-1".into(), method: "canUseTool".into(), details: json!({ "toolName": "Bash", "input": { "command": "cargo test" } }) });
            } else {
                data.approvals.clear();
            }
            data.messages.push(AiMessage {
                tool_running: index != 2, id: format!("progress-{index}"), role: "tool".into(),
                text: format!("执行命令 {index}"), created_at: now_ms(), skill_name: None,
                subagent: None, subagent_key: None, model_switch: None, images: Vec::new(),
                todo: false, system_notice: None, agent_provider: None,
            });
        }).unwrap();
    }
    assert!(e.parent_messages().is_empty(), "普通进度/审批等待不得唤醒主控");
    // 审批与提问条目来自会话投影而不是普通进度：除去 1 条工具审批外不新增条目。
    let after = inbox_snapshot(&e.owner, None, None).unwrap();
    let added = after.items.len().saturating_sub(baseline);
    assert!(added <= 1, "进度事件不得产生条目：新增 {added}");
    let snap = e.snapshot(&plan_id);
    assert_eq!(snap.inbox_receipts.len(), 0);
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "running");
}

#[test]
fn mcp_plan_report_and_status_share_validation_and_payload_limits() {
    let e = Env::new("mcp-tools");
    let g = grant(&e);
    let (planned, err) = execute_tool(&g, "tb_plan_tasks", &json!({
        "clientRequestId": "mcp-plan",
        "tasks": [
            { "key": "A", "brief": "调研", "role": "research", "target": { "agent": "claude" } },
            { "key": "B", "brief": "汇总", "role": "design", "target": { "agent": "codex" }, "dependsOn": ["A"] },
        ]
    }));
    assert!(!err, "{planned}");
    let plan_id = planned["planId"].as_str().unwrap().to_string();
    assert_eq!(planned["tasks"].as_array().unwrap().len(), 2);
    assert!(serde_json::to_vec(&planned).unwrap().len() < 7_800, "tb_plan_tasks 返回应受限");
    // DAG 校验错误码透传。
    let (bad, is_err) = execute_tool(&g, "tb_plan_tasks", &json!({
        "planId": plan_id, "basePlanRevision": 1, "clientRequestId": "mcp-bad",
        "tasks": [{ "key": "A", "brief": "循环", "target": { "agent": "claude" }, "dependsOn": ["A"] }]
    }));
    assert!(is_err);
    assert_eq!(bad["error"], "dependency_cycle", "{bad}");
    let (delegated, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "调研", "target": { "agent": "claude" }, "planId": plan_id, "taskKey": "A", "clientRequestId": "mcp-a1",
    }));
    assert!(!err, "{delegated}");
    let child = delegated["childSessionId"].as_str().unwrap().to_string();
    let child_grant = McpSessionGrant {
        token: String::new(), session_id: child.clone(), owner: e.owner.clone(),
        project_path: e.repo.clone(), depth: 1,
    };
    let (report, err) = execute_tool(&child_grant, "tb_task_report", &json!({
        "kind": "delivery", "clientRequestId": "mcp-deliv", "summary": "调研交付",
        "tests": [{ "command": "cargo test", "status": "passed" }], "knownIssues": ["无"],
    }));
    assert!(!err, "{report}");
    assert!(report["changeDigest"].as_str().unwrap().starts_with("cd-"));
    // 非当前尝试/非子会话提交被拒绝。
    let (forbidden, is_err) = execute_tool(&g, "tb_task_report", &json!({ "kind": "delivery", "summary": "冒充" }));
    assert!(is_err);
    assert_eq!(forbidden["error"], "attempt_not_found", "{forbidden}");
    update_child(&e, &child, "idle", "A 完成", None);
    let (status, err) = execute_tool(&g, "tb_task_status", &json!({ "taskId": delegated["taskId"] }));
    assert!(!err, "{status}");
    assert!(serde_json::to_vec(&status).unwrap().len() < 8_000);
    assert_eq!(status["orchestration"]["taskStatus"], "completed");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "B")), "ready");
    // 工具 schema 体积与数量硬约束。
    let tools = crate::services::ai_orchestrator_mcp::tools_list_value();
    assert!(serde_json::to_vec(&tools).unwrap().len() < 5_000, "tools/list 必须 <5KB");
    assert_eq!(tools["tools"].as_array().unwrap().len(), 8);
}

/// 贯穿验收场景：调研 A/B 并行汇合 → 方案人工确认 → 实现失败后重试 → 审阅退回 → 再次交付通过，
/// 叠加并行不中断、重启、取消、迟到结果与脏/未合并 Worktree 保护。
#[test]
fn scenario_parallel_join_gate_retry_review_rework_and_worktree_guard() {
    let e = Env::new("scenario-e2e");
    let o = plan(&e, json!({
        "clientRequestId": "scenario-plan",
        "tasks": [
            { "key": "A", "brief": "调研 A 模块", "role": "research", "target": { "agent": "claude" } },
            { "key": "B", "brief": "调研 B 模块", "role": "research", "target": { "agent": "codex" } },
            { "key": "C", "brief": "汇总方案", "role": "design", "target": { "agent": "codex" }, "dependsOn": ["A", "B"] },
            { "key": "D", "brief": "实施功能", "role": "implementation", "reviewRequired": true,
              "target": { "agent": "claude", "providerId": "default:claude", "reasoningEffort": "high" },
              "dependsOn": ["C"], "gates": [{ "phase": "before_start", "kind": "plan_approval", "prompt": "确认方案后实施" }] },
            { "key": "E", "brief": "审阅实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "F", "brief": "并行独立调研", "role": "research", "target": { "agent": "claude" } },
            { "key": "G", "brief": "稍后取消的并行任务", "role": "research", "target": { "agent": "claude" } },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    assert_eq!(task(&o, "F").target.agent, "claude");

    // 1. A/B 并行派发。
    let out_a = dispatch(&e, &plan_id, "A", "sc-a", "shared").unwrap();
    let out_b = dispatch(&e, &plan_id, "B", "sc-b", "shared").unwrap();
    assert_eq!(e.snapshot(&plan_id).attempts.len(), 2);
    let a_child = out_a.child_session_id().unwrap().to_string();
    let b_child = out_b.child_session_id().unwrap().to_string();

    // A 先完成，C 仍等待 B。
    deliver(&e, &a_child, "sc-a-deliv", "A 调研").unwrap();
    update_child(&e, &a_child, "idle", "A 完成", None);
    assert_eq!(task_status_label(&e.snapshot(&plan_id), task(&e.snapshot(&plan_id), "C")), "pending");
    // B 完成 → C 就绪。
    deliver(&e, &b_child, "sc-b-deliv", "B 调研").unwrap();
    update_child(&e, &b_child, "idle", "B 完成", None);
    assert_eq!(task_status_label(&e.snapshot(&plan_id), task(&e.snapshot(&plan_id), "C")), "ready");
    // 方案 C 完成 → D 的 before_start 门开启等待人工确认。
    let out_c = dispatch(&e, &plan_id, "C", "sc-c", "shared").unwrap();
    let c_child = out_c.child_session_id().unwrap().to_string();
    deliver(&e, &c_child, "sc-c-deliv", "方案").unwrap();
    update_child(&e, &c_child, "idle", "C 完成", None);
    e.parent_messages();
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "waiting_decision");
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_start");
    let inbox = inbox_snapshot(&e.owner, None, Some("open")).unwrap();
    assert!(inbox.items.iter().any(|i| i.kind == "stage_gate" && i.gate_id.as_deref() == Some(gate_id.as_str())));

    // 2. 重启模拟：门仍 open，收件箱快照重建，不自动派发、不重复唤醒。
    chat::test_evict_session_registry();
    store::forget_for_tests();
    chat::test_attach_worker_for(&e.parent_id, &e.owner).unwrap();
    let reloaded = get_orchestration(&e.owner, &plan_id).unwrap();
    let reloaded_gate = reloaded.gates.iter().find(|g| g.id == gate_id).unwrap();
    assert_eq!(reloaded_gate.status, "open");
    assert_eq!(task_status_label(&reloaded, task(&reloaded, "D")), "waiting_decision");
    assert!(e.parent_messages().is_empty(), "重启对账不重复唤醒");
    let inbox_after = inbox_snapshot(&e.owner, None, Some("open")).unwrap();
    assert!(inbox_after.items.iter().any(|i| i.kind == "stage_gate" && i.gate_id.as_deref() == Some(gate_id.as_str())));
    // 门等待期间并行派发 F/G：门只阻塞受影响步骤与其后继。
    let out_f = dispatch(&e, &plan_id, "F", "sc-f", "shared").unwrap();
    let out_g = dispatch(&e, &plan_id, "G", "sc-g", "shared").unwrap();
    let f_child = out_f.child_session_id().unwrap().to_string();
    let g_child = out_g.child_session_id().unwrap().to_string();

    // 3. 跨端决策（Android）：批准 → D 就绪并定向唤醒一次主控；并行分支保持运行。
    let decided = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "sc-gate".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("android".into()), device_label: Some("Pixel".into()),
    }).unwrap();
    assert_eq!(decided.task_status, "ready");
    let gate_wakes = e.parent_messages();
    assert_eq!(gate_wakes.len(), 1, "门批准定向唤醒一次：{gate_wakes:?}");
    assert!(gate_wakes[0].contains(&gate_id));
    assert_eq!(task_status_label(&e.snapshot(&plan_id), task(&e.snapshot(&plan_id), "F")), "running", "并行分支不受门决策影响");

    // 4. 取消并行任务 G（活动尝试停止、后继无、回执记录）。
    let cancelled = cancel_task(&e.owner, &plan_id, &out_g.task_id, TaskCancelRequest {
        request_id: Some("sc-cancel-g".into()), reason: Some("不再需要".into()), client: Some("web".into()), device_label: None,
    }).unwrap();
    assert_eq!(task_status_label(&cancelled, task(&cancelled, "G")), "cancelled");
    let g_attempt = cancelled.attempts.iter().find(|a| a.id == out_g.attempt.id).unwrap();
    assert_eq!(g_attempt.status, "cancelled");
    assert!(cancelled.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "cancelled"));
    // 取消后的迟到终态只记审计。
    update_child(&e, &g_child, "idle", "G 迟到完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "G")), "cancelled");
    assert!(!snap.attempts.iter().find(|a| a.id == out_g.attempt.id).unwrap().late_events.is_empty());
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "running");

    // 5. 实施 D1（Worktree 隔离）失败 → 显式重试 D2 保留显式配置与 Worktree 关系。
    let out_d1 = dispatch(&e, &plan_id, "D", "sc-d1", "worktree").unwrap();
    let d1_attempt = out_d1.attempt.clone();
    let d1_child = out_d1.child_session_id().unwrap().to_string();
    let d1_wt_id = d1_attempt.worktree_id.clone().unwrap();
    assert_eq!(d1_attempt.selection.reasoning_effort.as_deref(), Some("high"));
    update_child(&e, &d1_child, "error", "", Some("CLI 进程异常退出"));
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "failed");
    assert_eq!(snap.attempts.len(), 6);
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "pending");
    e.parent_messages();
    let out_d2 = retry_task(&e.owner, &plan_id, &out_d1.task_id, TaskRetryRequest {
        request_id: "sc-d2".into(), retry_of_attempt_id: Some(d1_attempt.id.clone()),
        worktree_choice: Some(format!("reuseAttempt:{}", d1_attempt.id)), ..Default::default()
    }).unwrap();
    assert_eq!(out_d2.attempt.attempt_no, 2);
    assert_eq!(out_d2.attempt.selection, d1_attempt.selection, "重试保持显式引擎/供应商/模型/档位");
    assert_eq!(out_d2.attempt.worktree_id, Some(d1_wt_id.clone()), "显式复用干净且同基线的旧 Worktree");
    let d2_child = out_d2.child_session_id().unwrap().to_string();
    let d1_wt_path = e.snapshot(&plan_id).worktrees.iter().find(|w| w.id == d1_wt_id).unwrap().path.clone();
    assert_eq!(chat::metadata(&d2_child, &e.owner).unwrap().worktree.as_ref().unwrap().path, d1_wt_path);
    // 旧尝试迟到结果只审计，不解锁 E、不覆盖 D2。
    update_child(&e, &d1_child, "idle", "D1 迟到完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "running");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "pending");

    // 6. D2 在复用 Worktree 内交付（未提交改动）→ awaiting_review；脏 Worktree 不可复用/清理。
    std::fs::write(std::path::Path::new(&d1_wt_path).join("impl.rs"), "pub fn done() {}\n").unwrap();
    let d2_delivery = deliver(&e, &d2_child, "sc-d2-deliv", "D2 实现").unwrap();
    update_child(&e, &d2_child, "idle", "D2 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "ready");
    // 脏 Worktree 清理被拒绝且内容保留。
    let dirty_cleanup = cleanup_worktree(&e.owner, &plan_id, &d1_wt_id).unwrap();
    assert_eq!(dirty_cleanup.reason.as_ref().unwrap().code, "worktree_dirty");
    assert!(std::path::Path::new(&d1_wt_path).join("impl.rs").is_file());

    // 7. 审阅 E1 退回 → D changes_requested，后继仍锁定；旧交付/审阅保留。
    e.parent_messages();
    let out_e1 = dispatch(&e, &plan_id, "E", "sc-e1", "shared").unwrap();
    let e1_child = out_e1.child_session_id().unwrap().to_string();
    review(&e, &e1_child, "sc-e1-rev", &d2_delivery.delivery_id.clone().unwrap(), "changes_requested", "需要补充错误处理", None).unwrap();
    update_child(&e, &e1_child, "idle", "E1 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "changes_requested");
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "running", "审阅退回不打断其他并行任务");

    // 8. D3 显式重试（旧 Worktree 脏 → 复用被拒，改新建 Worktree）；提交新交付与 E2 新审阅通过。
    let reuse_rejected = retry_task(&e.owner, &plan_id, &out_d1.task_id, TaskRetryRequest {
        request_id: "sc-d3-reuse".into(), retry_of_attempt_id: Some(out_d2.attempt.id.clone()),
        worktree_choice: Some(format!("reuseAttempt:{}", d1_attempt.id)), ..Default::default()
    }).unwrap_err();
    assert_eq!(reuse_rejected.code, "worktree_reuse_rejected", "{reuse_rejected}");
    let out_d3 = retry_task(&e.owner, &plan_id, &out_d1.task_id, TaskRetryRequest {
        request_id: "sc-d3".into(), retry_of_attempt_id: Some(out_d2.attempt.id.clone()), ..Default::default()
    }).unwrap();
    assert_eq!(out_d3.attempt.attempt_no, 3);
    assert_ne!(out_d3.attempt.worktree_id.as_deref(), Some(d1_wt_id.as_str()), "默认新建干净 Worktree");
    let d3_child = out_d3.child_session_id().unwrap().to_string();
    let d3_wt = out_d3.attempt.worktree_id.clone().unwrap();
    let d3_wt_path = e.snapshot(&plan_id).worktrees.iter().find(|w| w.id == d3_wt).unwrap().path.clone();
    std::fs::write(std::path::Path::new(&d3_wt_path).join("impl.rs"), "pub fn done() { /* errors handled */ }\n").unwrap();
    let prompts = chat::test_take_child_prompts();
    assert!(prompts.iter().any(|p| p.contains("需要补充错误处理")), "退回意见进入新尝试任务书：{prompts:?}");
    let d3_delivery = deliver(&e, &d3_child, "sc-d3-deliv", "D3 重新交付").unwrap();
    update_child(&e, &d3_child, "idle", "D3 完成", None);
    let snap = e.snapshot(&plan_id);
    let d3_rec = snap.deliveries.iter().find(|d| d.id == d3_delivery.delivery_id.clone().unwrap()).unwrap();
    assert_eq!(d3_rec.round, 2, "D1 失败未交付，D2 为第 1 轮，D3 为第 2 轮");
    assert_eq!(d3_rec.previous_delivery_id, d2_delivery.delivery_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review");
    // 通过计划修订新增第二轮审阅任务 E2，且旧交付不能被新审阅通过。
    let rev = plan(&e, json!({
        "planId": plan_id, "basePlanRevision": snap.plan_revision, "clientRequestId": "scenario-rev2",
        "tasks": [
            { "key": "A", "brief": "调研 A 模块", "role": "research", "target": { "agent": "claude" } },
            { "key": "B", "brief": "调研 B 模块", "role": "research", "target": { "agent": "codex" } },
            { "key": "C", "brief": "汇总方案", "role": "design", "target": { "agent": "codex" }, "dependsOn": ["A", "B"] },
            { "key": "D", "brief": "实施功能", "role": "implementation", "reviewRequired": true,
              "target": { "agent": "claude", "providerId": "default:claude", "reasoningEffort": "high" },
              "dependsOn": ["C"], "gates": [{ "phase": "before_start", "kind": "plan_approval", "prompt": "确认方案后实施" }] },
            { "key": "E", "brief": "审阅实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "E2", "brief": "复审议", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "F", "brief": "并行独立调研", "role": "research", "target": { "agent": "claude" } },
            { "key": "G", "brief": "稍后取消的并行任务", "role": "research", "target": { "agent": "claude" } },
        ]
    })).unwrap();
    assert_eq!(task_status_label(&rev, task(&rev, "E2")), "ready");
    let out_e2 = dispatch(&e, &plan_id, "E2", "sc-e2", "shared").unwrap();
    let e2_child = out_e2.child_session_id().unwrap().to_string();
    let stale_old = review(&e, &e2_child, "sc-e2-old", &d2_delivery.delivery_id.clone().unwrap(), "approved", "尝试通过旧交付", None).unwrap_err();
    assert_eq!(stale_old.code, "delivery_stale");
    let approved = review(&e, &e2_child, "sc-e2-ok", &d3_delivery.delivery_id.clone().unwrap(), "approved", "通过", None).unwrap();
    assert_eq!(approved.task_status, "completed");
    update_child(&e, &e2_child, "idle", "E2 审阅完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "completed");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "completed", "上一轮审阅任务已完成并保留");
    assert_eq!(task_status_label(&snap, task(&snap, "F")), "running", "全程并行任务未被打断");

    // 9. 收尾：F 正常完成；D3 Worktree 已提交未合并 → 清理拦截；合并后清理；D1 旧 Worktree 仍脏保留。
    deliver(&e, &f_child, "sc-f-deliv", "F 调研").unwrap();
    update_child(&e, &f_child, "idle", "F 完成", None);
    git_ok(&d3_wt_path, &["add", "impl.rs"]);
    git_ok(&d3_wt_path, &["-c", "commit.gpgsign=false", "commit", "-m", "impl"]);
    let unmerged = cleanup_worktree(&e.owner, &plan_id, &d3_wt).unwrap();
    assert_eq!(unmerged.reason.as_ref().unwrap().code, "worktree_unmerged", "{unmerged:?}");
    let d3_branch = e.snapshot(&plan_id).worktrees.iter().find(|w| w.id == d3_wt).unwrap().branch.clone();
    git_ok(&e.repo, &["merge", "--no-ff", "-m", "merge d3", &d3_branch]);
    let cleaned = cleanup_worktree(&e.owner, &plan_id, &d3_wt).unwrap();
    assert!(cleaned.removed, "{cleaned:?}");
    assert_eq!(cleaned.stage, "cleaned");
    let d1_cleanup = cleanup_worktree(&e.owner, &plan_id, &d1_wt_id).unwrap();
    assert_eq!(d1_cleanup.reason.as_ref().unwrap().code, "worktree_dirty", "历史脏 Worktree 不会被自动清理");
    assert!(std::path::Path::new(&d1_wt_path).join("impl.rs").is_file());
    // 最终状态可追溯：尝试历史 1..3、旧交付/旧审阅保留、回执持久化，收件箱仅剩已解决/并行完成项。
    let final_snap = e.snapshot(&plan_id);
    let d_task = task(&final_snap, "D");
    assert_eq!(d_task.attempt_ids.len(), 3);
    assert!(final_snap.deliveries.iter().filter(|d| d.task_id == d_task.id).count() >= 2);
    assert!(final_snap.reviews.iter().any(|r| r.decision == "changes_requested"));
    assert!(final_snap.receipts_ok());
    let inbox_final = inbox_snapshot(&e.owner, None, None).unwrap();
    assert!(!inbox_final.receipts.is_empty());
}


fn restart_env(e: &Env) {
    chat::test_evict_session_registry();
    store::forget_for_tests();
    chat::test_attach_worker_for(&e.parent_id, &e.owner).unwrap();
}

fn child_grant(e: &Env, child_id: &str, depth: u32) -> McpSessionGrant {
    McpSessionGrant {
        token: String::new(), session_id: child_id.to_string(), owner: e.owner.clone(),
        project_path: e.repo.clone(), depth,
    }
}

#[test]
fn mcp_orchestrated_flow_delivers_trusted_delivery_worktree_and_scope_into_first_prompt() {
    let e = Env::new("mcp-flow");
    let g = grant(&e);
    let (planned, err) = execute_tool(&g, "tb_plan_tasks", &json!({
        "clientRequestId": "flow-plan",
        "tasks": [
            { "key": "D", "brief": "实现错误处理", "role": "implementation", "reviewRequired": true,
              "target": { "agent": "codex" },
              "gates": [{ "phase": "before_accept", "kind": "review_approval", "prompt": "确认验收错误处理" }] },
            { "key": "E", "brief": "审阅错误处理实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
        ]
    }));
    assert!(!err, "{planned}");
    let plan_id = planned["planId"].as_str().unwrap().to_string();
    // 首次建图重放（相同 clientRequestId、不带 planId）只保留一份。
    let (replayed, err) = execute_tool(&g, "tb_plan_tasks", &json!({
        "clientRequestId": "flow-plan",
        "tasks": [{ "key": "D", "brief": "实现错误处理", "target": { "agent": "claude" } }]
    }));
    assert!(!err, "{replayed}");
    assert_eq!(replayed["planId"].as_str(), Some(plan_id.as_str()));
    assert_eq!(e.snapshot(&plan_id).tasks.len(), 2, "重放不得覆盖/新建计划");

    // 1. 派发 D（Worktree 隔离）：派发补充与任务书一起进入子会话首条消息。
    let (out_d, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "派发补充：优先检查错误分支并补充边界测试",
        "target": { "agent": "codex" }, "role": "implementation",
        "planId": plan_id, "taskKey": "D", "isolation": "worktree", "clientRequestId": "flow-d1",
    }));
    assert!(!err, "{out_d}");
    let child_d = out_d["childSessionId"].as_str().unwrap().to_string();
    let attempt_d = out_d["attemptId"].as_str().unwrap().to_string();
    let prompts = chat::test_take_child_prompts();
    let prompt_d = prompts.last().expect("D 首条消息应被捕获");
    assert!(prompt_d.contains("实现错误处理"), "brief 进入首条消息：{prompt_d}");
    assert!(prompt_d.contains("派发补充：优先检查错误分支并补充边界测试"), "派发补充进入首条消息：{prompt_d}");
    assert!(prompt_d.contains("结构化交付要求") && prompt_d.contains("tb_task_report(kind=\"delivery\""), "{prompt_d}");
    assert!(prompt_d.contains("新建独立 Worktree"), "工作区引用进入首条消息：{prompt_d}");
    assert!(prompt_d.contains("确认验收错误处理"), "验收条件进入首条消息：{prompt_d}");
    assert!(prompt_d.contains(&format!("planId=\"{plan_id}\"")), "{prompt_d}");
    let snap = e.snapshot(&plan_id);
    let wt_record = snap.worktrees.iter().find(|w| w.id == out_d_worktree_id(&snap, "D")).expect("Worktree 记录").clone();
    std::fs::write(std::path::Path::new(&wt_record.path).join("handle.rs"), "pub fn handle() {}\n").unwrap();

    // 2. D 调用 tb_task_report 提交交付。
    let d_grant = child_grant(&e, &child_d, 1);
    let (report, err) = execute_tool(&d_grant, "tb_task_report", &json!({
        "kind": "delivery", "clientRequestId": "flow-d1-deliv", "summary": "实现错误处理",
        "tests": [{ "command": "cargo test", "status": "passed", "excerpt": "ok" }], "knownIssues": ["暂无"],
    }));
    assert!(!err, "{report}");
    let delivery_id_1 = report["deliveryId"].as_str().unwrap().to_string();
    let digest_1 = report["changeDigest"].as_str().unwrap().to_string();
    update_child(&e, &child_d, "idle", "D 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "ready");

    // 3. 派发审阅 E：首条消息必须携带真实 deliveryId、changeDigest、Worktree 路径与验收范围。
    let (out_e, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "请重点审查错误分支覆盖",
        "target": { "agent": "codex" }, "role": "review",
        "planId": plan_id, "taskKey": "E", "clientRequestId": "flow-e1",
    }));
    assert!(!err, "{out_e}");
    let child_e = out_e["childSessionId"].as_str().unwrap().to_string();
    let prompts = chat::test_take_child_prompts();
    let prompt_e = prompts.last().expect("E 首条消息应被捕获");
    assert!(prompt_e.contains("审阅任务要求") && prompt_e.contains("验收范围"), "{prompt_e}");
    assert!(prompt_e.contains(&delivery_id_1) && prompt_e.contains(&digest_1), "审阅首条消息携带交付 ID 与摘要：{prompt_e}");
    assert!(prompt_e.contains(&wt_record.path), "审阅首条消息携带前置 Worktree 路径：{prompt_e}");
    assert!(prompt_e.contains("请重点审查错误分支覆盖"), "{prompt_e}");
    assert!(prompt_e.contains("tb_task_report(kind=\"review\""), "{prompt_e}");
    let prompt_delivery_id = prompt_e.split("deliveryId=\"").nth(1).and_then(|rest| rest.split('"').next()).unwrap_or("");
    assert_eq!(prompt_delivery_id, delivery_id_1, "审阅子代理可直接复用首条消息中的 deliveryId");

    // 4. E 退回 → D changes_requested。
    let e_grant = child_grant(&e, &child_e, 1);
    let (returned, err) = execute_tool(&e_grant, "tb_task_report", &json!({
        "kind": "review", "clientRequestId": "flow-e1-rev", "deliveryId": prompt_delivery_id,
        "decision": "changes_requested", "comments": "缺少边界测试",
    }));
    assert!(!err, "{returned}");
    assert_eq!(returned["taskStatus"], "changes_requested");
    update_child(&e, &child_e, "idle", "E 审阅完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "completed");

    // 5. D 显式重试（MCP 参数），新尝试首条消息携带退回意见；重新交付。
    let (retried, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "针对退回意见补充边界测试",
        "target": { "agent": "codex" }, "role": "implementation",
        "planId": plan_id, "taskKey": "D", "retryOfAttemptId": attempt_d, "clientRequestId": "flow-d2",
    }));
    assert!(!err, "{retried}");
    let child_d2 = retried["childSessionId"].as_str().unwrap().to_string();
    let prompts = chat::test_take_child_prompts();
    let prompt_d2 = prompts.last().expect("D2 首条消息");
    assert!(prompt_d2.contains("缺少边界测试") && prompt_d2.contains("针对退回意见补充边界测试"), "{prompt_d2}");
    let snap = e.snapshot(&plan_id);
    let wt2 = snap.worktrees.iter().find(|w| w.id == out_d_worktree_id(&snap, "D")).expect("D2 Worktree").clone();
    std::fs::write(std::path::Path::new(&wt2.path).join("handle.rs"), "pub fn handle() { /* bounds covered */ }\n").unwrap();
    let d2_grant = child_grant(&e, &child_d2, 1);
    let (report2, err) = execute_tool(&d2_grant, "tb_task_report", &json!({
        "kind": "delivery", "clientRequestId": "flow-d2-deliv", "summary": "补充边界测试",
        "tests": [{ "command": "cargo test", "status": "passed" }], "knownIssues": [],
    }));
    assert!(!err, "{report2}");
    let delivery_id_2 = report2["deliveryId"].as_str().unwrap().to_string();
    let digest_2 = report2["changeDigest"].as_str().unwrap().to_string();
    assert_ne!(delivery_id_2, delivery_id_1);
    update_child(&e, &child_d2, "idle", "D2 完成", None);

    // 6. 计划修订新增复审 E2；派发复审并提取首条消息中的新 deliveryId 通过审阅。
    let snap = e.snapshot(&plan_id);
    let (revised, err) = execute_tool(&g, "tb_plan_tasks", &json!({
        "planId": plan_id, "basePlanRevision": snap.plan_revision, "clientRequestId": "flow-plan-rev2",
        "tasks": [
            { "key": "D", "brief": "实现错误处理", "role": "implementation", "reviewRequired": true,
              "target": { "agent": "codex" },
              "gates": [{ "phase": "before_accept", "kind": "review_approval", "prompt": "确认验收错误处理" }] },
            { "key": "E", "brief": "审阅错误处理实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
            { "key": "E2", "brief": "复审错误处理实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
        ]
    }));
    assert!(!err, "{revised}");
    let (out_e2, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "复审新交付", "target": { "agent": "codex" }, "role": "review",
        "planId": plan_id, "taskKey": "E2", "clientRequestId": "flow-e2",
    }));
    assert!(!err, "{out_e2}");
    let child_e2 = out_e2["childSessionId"].as_str().unwrap().to_string();
    let prompts = chat::test_take_child_prompts();
    let prompt_e2 = prompts.last().expect("E2 首条消息");
    assert!(prompt_e2.contains(&delivery_id_2) && prompt_e2.contains(&digest_2), "{prompt_e2}");
    let e2_delivery = prompt_e2.split("deliveryId=\"").nth(1).and_then(|rest| rest.split('"').next()).unwrap_or("").to_string();
    assert_eq!(e2_delivery, delivery_id_2);
    let e2_grant = child_grant(&e, &child_e2, 1);
    let (approved, err) = execute_tool(&e2_grant, "tb_task_report", &json!({
        "kind": "review", "clientRequestId": "flow-e2-rev", "deliveryId": e2_delivery,
        "decision": "approved", "comments": "通过",
    }));
    assert!(!err, "{approved}");
    assert_eq!(approved["taskStatus"], "waiting_decision");
    update_child(&e, &child_e2, "idle", "E2 审阅完成", None);
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_accept");
    let decided = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "flow-accept".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap();
    assert_eq!(decided.task_status, "completed");

    // 7. 旧直接委托：首条消息不含结构化报告要求，仍按旧路径回流。
    e.parent_messages();
    let (legacy, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "旧直接委托任务", "target": { "agent": "codex" }, "clientRequestId": "flow-legacy",
    }));
    assert!(!err, "{legacy}");
    let legacy_child = legacy["childSessionId"].as_str().unwrap().to_string();
    let prompts = chat::test_take_child_prompts();
    let legacy_prompt = prompts.last().expect("旧委托首条消息");
    assert_eq!(legacy_prompt.trim(), "旧直接委托任务", "旧委托任务书不得注入编排/结构化报告要求");
    assert!(!legacy_prompt.contains("tb_task_report") && !legacy_prompt.contains("结构化交付要求"));
    update_child(&e, &legacy_child, "idle", "旧委托完成报告", None);
    let wakes = e.parent_messages();
    assert!(wakes.iter().any(|w| w.contains("<delegation_result") && w.contains("旧委托完成报告")), "{wakes:?}");
}

fn out_d_worktree_id(o: &Orchestration, key: &str) -> String {
    let task = task(o, key);
    let attempt = task.current_attempt_id.as_deref().and_then(|id| attempt_by_id(o, id)).expect("当前尝试");
    attempt.worktree_id.clone().expect("尝试绑定 Worktree")
}

#[test]
fn restart_reconciliation_repeats_each_run_and_inbox_preload_does_not_skip_it() {
    let e = Env::new("restart-twice");
    let o = plan(&e, json!({
        "clientRequestId": "restart-twice-plan",
        "tasks": [{ "key": "A", "brief": "长任务", "role": "research", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let out1 = dispatch(&e, &plan_id, "A", "rt-a1", "shared").unwrap();
    let child1 = out1.child_session_id().unwrap().to_string();
    e.parent_messages();

    // 第一次重启：对账把活动尝试收敛为 interrupted，仅回流一次、不自动重派。
    restart_env(&e);
    let first = get_orchestration(&e.owner, &plan_id).unwrap();
    assert_eq!(first.attempts.iter().find(|a| a.id == out1.attempt.id).unwrap().status, "interrupted");
    assert_eq!(first.attempts.len(), 1, "重启不自动重试");
    assert!(first.reconciled_at.is_some());
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "首次重启回流一次：{wakes:?}");
    let _ = chat::metadata(&child1, &e.owner).unwrap();

    // 显式重试产生第二个活动尝试；随后运行中再次重启（reconciled_at 已持久化）。
    let out2 = retry_task(&e.owner, &plan_id, &out1.task_id, TaskRetryRequest {
        request_id: "rt-retry".into(), retry_of_attempt_id: Some(out1.attempt.id.clone()), ..Default::default()
    }).unwrap();
    let child2 = out2.child_session_id().unwrap().to_string();
    e.parent_messages();
    let before_second = e.snapshot(&plan_id);
    assert!(before_second.reconciled_at.is_some(), "reconciled_at 已经持久化");
    restart_env(&e);
    let second = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt2 = second.attempts.iter().find(|a| a.id == out2.attempt.id).unwrap();
    assert_eq!(attempt2.status, "interrupted", "第二次重启必须重新对账，不能被持久时间戳跳过");
    assert_eq!(second.attempts.len(), 2, "不自动重派第二/第三次尝试");
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "第二次重启只回流一次：{wakes:?}");
    let again = get_orchestration(&e.owner, &plan_id).unwrap();
    assert_eq!(again.attempts.len(), 2);
    assert!(e.parent_messages().is_empty(), "同一次运行内不重复对账/唤醒");
    let _ = chat::metadata(&child2, &e.owner).unwrap();
}

#[test]
fn inbox_preload_triggers_reconciliation_and_outbox_recovers_without_spin() {
    let e = Env::new("inbox-reconcile");
    let o = plan(&e, json!({
        "clientRequestId": "inbox-reconcile-plan",
        "tasks": [{ "key": "A", "brief": "长任务", "role": "research", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let out = dispatch(&e, &plan_id, "A", "ir-a1", "shared").unwrap();
    e.parent_messages();
    restart_env(&e);
    // 先读全局收件箱（会预加载并登记编排），不得因此跳过对账。
    let inbox = inbox_snapshot(&e.owner, None, None).unwrap();
    assert!(inbox.items.iter().any(|i| i.orchestration_id.as_deref() == Some(plan_id.as_str())));
    let after_inbox = get_orchestration(&e.owner, &plan_id).unwrap();
    assert_eq!(after_inbox.attempts.iter().find(|a| a.id == out.attempt.id).unwrap().status, "interrupted", "收件箱先读也必须完成对账");
    assert_eq!(after_inbox.attempts.len(), 1, "对账不自动重派");
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "收件箱先读与随后读取合计只回流一次：{wakes:?}");
    assert!(e.parent_messages().is_empty());
}

#[test]
fn outbox_failed_delivery_recovers_once_without_unbounded_retry() {
    let e = Env::new("outbox-recover");
    let o = plan(&e, json!({
        "clientRequestId": "outbox-plan",
        "tasks": [{ "key": "A", "brief": "短任务", "role": "research", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let out = dispatch(&e, &plan_id, "A", "ob-a1", "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    deliver(&e, &child, "ob-deliv", "A 交付").unwrap();
    e.parent_messages();
    // 父会话暂不可投递两次：第一次由终态事件触发，第二次由显式对账恢复触发。
    wake::test_fail_next_wake_sends(2);
    update_child(&e, &child, "idle", "A 完成", None);
    assert!(e.parent_messages().is_empty(), "前两次投递失败不应送达");
    let snap = e.snapshot(&plan_id);
    let item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).expect("outbox 唤醒意图保留");
    assert_eq!(item.attempts, 1);
    assert!(item.delivered_at.is_none());
    assert!(item.next_attempt_at.is_some(), "失败后应安排退避重试");

    let _ = reconcile_orchestration(&e.owner, &plan_id).unwrap();
    assert!(e.parent_messages().is_empty());
    let snap = e.snapshot(&plan_id);
    let item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap();
    assert_eq!(item.attempts, 2);
    assert!(item.delivered_at.is_none());
    let due = item.next_attempt_at.unwrap();
    assert!(due > now_ms() - 5_000, "退避时间应持久化且有界");
    // 退避未到期时普通 flush 不空转重试。
    wake::flush_outbox(&e.owner, &plan_id, false);
    assert!(e.parent_messages().is_empty());
    assert_eq!(e.snapshot(&plan_id).outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap().attempts, 2);

    // 父会话恢复可用：显式对账立即恢复投递一次，且不重复送达。
    let _ = reconcile_orchestration(&e.owner, &plan_id).unwrap();
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "恢复后只送达一次：{wakes:?}");
    assert!(wakes[0].contains("attempt_completed"));
    let delivered = wake::test_take_wake_delivered_keys();
    assert_eq!(delivered.len(), 1);
    let snap = e.snapshot(&plan_id);
    let item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap();
    assert!(item.delivered_at.is_some() && item.next_attempt_at.is_none());
    assert_eq!(item.attempts, 3);
    // 再次恢复/读取不重复投递，不自动重派。
    let _ = reconcile_orchestration(&e.owner, &plan_id).unwrap();
    assert!(e.parent_messages().is_empty());
    assert_eq!(e.snapshot(&plan_id).attempts.len(), 1);
    assert_eq!(task_status_label(&e.snapshot(&plan_id), task(&e.snapshot(&plan_id), "A")), "completed");
}

#[test]
fn cancel_during_child_creation_stops_started_child_and_keeps_task_cancelled() {
    let e = Env::new("cancel-create");
    let o = plan(&e, json!({
        "clientRequestId": "cancel-create-plan",
        "tasks": [{ "key": "A", "brief": "实现", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let task_id = task(&o, "A").id.clone();
    let owner = e.owner.clone();
    let plan_for_hook = plan_id.clone();
    let task_for_hook = task_id.clone();
    attempts::test_set_during_create_hook(Some(Box::new(move || {
        cancel_task(&owner, &plan_for_hook, &task_for_hook, TaskCancelRequest {
            request_id: Some("cancel-during-create".into()), reason: Some("创建中取消".into()),
            client: Some("web".into()), device_label: None,
        }).expect("创建中取消应成功记录取消意图");
    })));
    let outcome = dispatch(&e, &plan_id, "A", "cc-a1", "shared").expect("派发应返回可追踪结果");
    let child = outcome.attempt.child_session_id.clone().expect("绑定阶段仍须记录已启动子会话");
    assert_eq!(outcome.attempt.status, "cancelled", "绑定阶段不得把已取消尝试改回 running");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "cancelled", "取消意图不得被绑定阶段覆盖");
    assert_eq!(snap.attempts.len(), 1, "不重复派发");
    let child_meta = chat::metadata(&child, &e.owner).unwrap();
    assert!(matches!(child_meta.status.as_str(), "forceStopped" | "stopped"), "仍在运行的子会话必须被停止：{}", child_meta.status);
    assert!(attempts::test_take_stop_calls().contains(&child));
}

#[test]
fn bind_persist_failure_stops_child_and_keeps_traceable_record() {
    let e = Env::new("bind-fail");
    let o = plan(&e, json!({
        "clientRequestId": "bind-fail-plan",
        "tasks": [{ "key": "A", "brief": "实现", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    // 跳过首阶段意图落盘，随后绑定阶段落盘失败一次；补偿落盘恢复正常。
    store::test_fail_persists_after(1, 1);
    let err = dispatch(&e, &plan_id, "A", "bf-a1", "shared").unwrap_err();
    assert_eq!(err.code, "bind_persist_failed", "{err}");
    store::test_reset_persist_faults();
    let snap = e.snapshot(&plan_id);
    assert_eq!(snap.attempts.len(), 1);
    let attempt = &snap.attempts[0];
    let child = attempt.child_session_id.clone().expect("补偿落盘必须保留可追踪子会话 ID");
    assert_eq!(attempt.status, "failed");
    assert_eq!(attempt.failure.as_ref().unwrap().code, "bind_persist_failed");
    assert_eq!(task(&snap, "A").execution_status, "failed");
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "failed");
    let child_meta = chat::metadata(&child, &e.owner).unwrap();
    assert!(matches!(child_meta.status.as_str(), "forceStopped" | "stopped"), "绑定失败后子会话不得继续运行：{}", child_meta.status);
    assert!(attempts::test_take_stop_calls().contains(&child));
    // 失败后可按逻辑任务显式重试（不丢失关联）。
    chat::test_set_child_send_mode(Some("fake"));
    let retried = retry_task(&e.owner, &plan_id, &attempt.task_id, TaskRetryRequest {
        request_id: "bf-retry".into(), retry_of_attempt_id: Some(attempt.id.clone()), ..Default::default()
    }).unwrap();
    assert_eq!(retried.attempt.attempt_no, 2);
    assert_eq!(retried.attempt.status, "running");
}

#[test]
fn stop_request_failure_marks_unknown_instead_of_stopped_and_allows_retry_of_cancel() {
    let e = Env::new("stop-fail");
    let o = plan(&e, json!({
        "clientRequestId": "stop-fail-plan",
        "tasks": [{ "key": "A", "brief": "实现", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let out = dispatch(&e, &plan_id, "A", "sf-a1", "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    e.parent_messages();
    attempts::test_set_force_stop_fail(true);
    let snap = cancel_task(&e.owner, &plan_id, &out.task_id, TaskCancelRequest {
        request_id: Some("sf-cancel-1".into()), reason: Some("取消".into()), client: Some("web".into()), device_label: None,
    }).unwrap();
    let attempt = snap.attempts.iter().find(|a| a.id == out.attempt.id).unwrap();
    assert_eq!(attempt.status, "needs_reconciliation", "停止失败不得显示为已停止/已取消");
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "interrupted");
    assert_eq!(task(&snap, "A").block_reason.as_ref().unwrap().code, "stop_unconfirmed");
    assert!(snap.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "stop_unconfirmed"));
    assert_eq!(chat::metadata(&child, &e.owner).unwrap().status, "running", "子会话实际仍在运行");
    let retry_err = retry_task(&e.owner, &plan_id, &out.task_id, TaskRetryRequest {
        request_id: "sf-retry".into(), retry_of_attempt_id: Some(out.attempt.id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(retry_err.code, "attempt_status_unknown", "{retry_err}");

    // 停止能力恢复后再次取消：确认停止后才转为 cancelled。
    attempts::test_set_force_stop_fail(false);
    let snap = cancel_task(&e.owner, &plan_id, &out.task_id, TaskCancelRequest {
        request_id: Some("sf-cancel-2".into()), reason: Some("再次取消".into()), client: Some("web".into()), device_label: None,
    }).unwrap();
    assert_eq!(task_status_label(&snap, task(&snap, "A")), "cancelled");
    assert_eq!(snap.attempts.iter().find(|a| a.id == out.attempt.id).unwrap().status, "cancelled");
    assert!(matches!(chat::metadata(&child, &e.owner).unwrap().status.as_str(), "forceStopped" | "stopped"));
    assert!(attempts::test_take_stop_calls().contains(&child));
}

#[test]
fn same_version_review_detects_untracked_and_binary_changes_and_accept_gate_revalidates() {
    let e = Env::new("same-version");
    // 基线提交一个受跟踪二进制文件，后续只改内容不改文件名/状态。
    let blob = std::path::Path::new(&e.repo).join("blob.bin");
    std::fs::write(&blob, [0u8, 1, 2, 255]).unwrap();
    git_ok(&e.repo, &["add", "blob.bin"]);
    git_ok(&e.repo, &["-c", "commit.gpgsign=false", "commit", "-m", "add blob"]);
    let o = plan(&e, json!({
        "clientRequestId": "same-version-plan",
        "tasks": [
            { "key": "D", "brief": "实现功能", "role": "implementation", "reviewRequired": true,
              "target": { "agent": "claude" },
              "gates": [{ "phase": "before_accept", "kind": "review_approval", "prompt": "确认验收" }] },
            { "key": "E", "brief": "审阅实现", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out_d = dispatch(&e, &plan_id, "D", "sv-d", "shared").unwrap();
    let d_child = out_d.child_session_id().unwrap().to_string();
    // 交付时新增未跟踪文件 + 修改受跟踪二进制文件内容。
    let notes = std::path::Path::new(&e.repo).join("notes.md");
    std::fs::write(&notes, "one\n").unwrap();
    std::fs::write(&blob, [0u8, 1, 2, 254]).unwrap();
    let deliv = deliver(&e, &d_child, "sv-deliv-1", "第一轮交付").unwrap();
    let delivery_id = deliv.delivery_id.clone().unwrap();
    let digest = deliv.change_digest.clone().unwrap();
    update_child(&e, &d_child, "idle", "D 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "D")), "awaiting_review");
    assert_eq!(task_status_label(&snap, task(&snap, "E")), "ready");

    let out_e = dispatch(&e, &plan_id, "E", "sv-e", "shared").unwrap();
    let e_child = out_e.child_session_id().unwrap().to_string();
    // 只改未跟踪文件内容（路径与 status 行不变）→ 旧交付必须 stale。
    std::fs::write(&notes, "two\n").unwrap();
    let stale_untracked = review(&e, &e_child, "sv-rev-stale-untracked", &delivery_id, "approved", "通过", Some(&digest)).unwrap_err();
    assert_eq!(stale_untracked.code, "delivery_stale", "仅未跟踪文件内容变化也必须 stale：{stale_untracked}");
    // 恢复未跟踪文件后，只改受跟踪二进制内容 → 也必须 stale。
    std::fs::write(&notes, "one\n").unwrap();
    std::fs::write(&blob, [0u8, 1, 2, 253]).unwrap();
    let stale_binary = review(&e, &e_child, "sv-rev-stale-binary", &delivery_id, "approved", "通过", Some(&digest)).unwrap_err();
    assert_eq!(stale_binary.code, "delivery_stale", "二进制内容变化也必须 stale：{stale_binary}");
    // 全部恢复同版本 → 审阅通过。
    std::fs::write(&blob, [0u8, 1, 2, 254]).unwrap();
    let approved = review(&e, &e_child, "sv-rev-ok", &delivery_id, "approved", "通过", Some(&digest)).unwrap();
    assert_eq!(approved.task_status, "waiting_decision", "审阅通过后等待人工验收门");
    update_child(&e, &e_child, "idle", "E 完成", None);
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_accept");

    // 审阅通过后、人工验收前改未跟踪文件/二进制内容：旧交付不得通过验收门。
    std::fs::write(&notes, "three\n").unwrap();
    let gate_untracked = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "sv-gate-stale-1".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(gate_untracked.code, "delivery_stale", "人工验收必须重新校验未跟踪文件：{gate_untracked}");
    std::fs::write(&notes, "one\n").unwrap();
    std::fs::write(&blob, [0u8, 1, 2, 252]).unwrap();
    let gate_binary = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "sv-gate-stale-2".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(gate_binary.code, "delivery_stale", "人工验收必须重新校验二进制内容：{gate_binary}");
    assert_eq!(task_status_label(&e.snapshot(&plan_id), task(&e.snapshot(&plan_id), "D")), "waiting_decision", "失败的验收不得改变任务状态");
    std::fs::write(&blob, [0u8, 1, 2, 254]).unwrap();
    let accepted = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "sv-gate-ok".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("web".into()), device_label: None,
    }).unwrap();
    assert_eq!(accepted.task_status, "completed");
}

#[test]
fn only_designated_review_role_dependent_on_target_can_change_review_conclusion() {
    let e = Env::new("review-role");
    let o = plan(&e, json!({
        "clientRequestId": "review-role-plan",
        "tasks": [
            { "key": "X", "brief": "实现", "role": "implementation", "target": { "agent": "claude" } },
            { "key": "Y", "brief": "未依赖目标的审阅", "role": "review", "target": { "agent": "codex" } },
            { "key": "Z", "brief": "依赖目标的测试", "role": "test", "target": { "agent": "claude" }, "dependsOn": ["X"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let out_x = dispatch(&e, &plan_id, "X", "rr-x", "shared").unwrap();
    let x_child = out_x.child_session_id().unwrap().to_string();
    std::fs::write(std::path::Path::new(&e.repo).join("feature.rs"), "pub fn x() {}\n").unwrap();
    let deliv = deliver(&e, &x_child, "rr-x-deliv", "X 交付").unwrap();
    let delivery_id = deliv.delivery_id.clone().unwrap();
    update_child(&e, &x_child, "idle", "X 完成", None);
    let snap = e.snapshot(&plan_id);
    assert_eq!(task_status_label(&snap, task(&snap, "Y")), "ready");

    // 审阅角色但未依赖被审阅任务 → 拒绝。
    let out_y = dispatch(&e, &plan_id, "Y", "rr-y", "shared").unwrap();
    let y_child = out_y.child_session_id().unwrap().to_string();
    let y_err = review(&e, &y_child, "rr-y-rev", &delivery_id, "approved", "通过", None).unwrap_err();
    assert_eq!(y_err.code, "invalid_report", "{y_err}");
    // 非 review 角色即使依赖目标也不能提交审阅。
    let out_z = dispatch(&e, &plan_id, "Z", "rr-z", "shared").unwrap();
    let z_child = out_z.child_session_id().unwrap().to_string();
    let z_err = review(&e, &z_child, "rr-z-rev", &delivery_id, "approved", "通过", None).unwrap_err();
    assert_eq!(z_err.code, "invalid_report", "{z_err}");
    let snap = e.snapshot(&plan_id);
    assert_eq!(task(&snap, "X").review_status, "not_required");
    assert!(snap.reviews.is_empty(), "非指定审阅节点不得改变审核结论");
}

#[test]
fn orchestration_receipt_notifications_carry_owner_project_and_real_ids() {
    let e = Env::new("notice-ids");
    let o = plan(&e, json!({
        "clientRequestId": "notice-plan",
        "tasks": [
            { "key": "D", "brief": "实现", "role": "implementation", "target": { "agent": "claude" },
              "gates": [{ "phase": "before_accept", "kind": "review_approval", "prompt": "确认验收" }] },
            { "key": "R", "brief": "审阅", "role": "review", "target": { "agent": "codex" }, "dependsOn": ["D"] },
        ]
    })).unwrap();
    let plan_id = o.id.clone();
    let mut rx = crate::services::app_notification_service::AppNotificationService::subscribe();
    let out_d = dispatch(&e, &plan_id, "D", "nt-d", "shared").unwrap();
    let d_child = out_d.child_session_id().unwrap().to_string();
    std::fs::write(std::path::Path::new(&e.repo).join("notice.rs"), "pub fn n() {}\n").unwrap();
    let deliv = deliver(&e, &d_child, "nt-d-deliv", "D 交付").unwrap();
    let delivery_id = deliv.delivery_id.clone().unwrap();
    update_child(&e, &d_child, "idle", "D 完成", None);
    e.parent_messages();
    let snap = e.snapshot(&plan_id);
    let (gate_id, gate_rev) = open_gate_of(&snap, "D", "before_accept");
    let decided = answer_gate(&e.owner, &plan_id, &gate_id, GateAnswerRequest {
        request_id: "nt-gate".into(), expected_revision: Some(gate_rev), decision: "approved".into(),
        feedback: None, modified_brief: None, client: Some("android".into()), device_label: None,
    }).unwrap();
    let mut events = Vec::new();
    while let Ok(event) = rx.try_recv() { events.push(event); }
    let gate_event = events.iter().find(|ev| ev.kind == "orchestration_receipt" && ev.gate_id.as_deref() == Some(gate_id.as_str()))
        .expect("应广播阶段决策回执事件");
    assert_eq!(gate_event.owner.as_deref(), Some(e.owner.as_str()));
    assert_eq!(gate_event.project_path.as_deref(), Some(e.repo.as_str()));
    assert_eq!(gate_event.parent_session_id.as_deref(), Some(e.parent_id.as_str()));
    assert_eq!(gate_event.child_session_id.as_deref(), Some(d_child.as_str()));
    assert_eq!(gate_event.session_id.as_deref(), Some(d_child.as_str()), "sessionId 必须是真实子会话，不是任务 ID");
    assert_eq!(gate_event.logical_task_id.as_deref(), Some(task(&snap, "D").id.as_str()));
    assert_eq!(gate_event.attempt_id.as_deref(), Some(out_d.attempt.id.as_str()));
    assert_eq!(gate_event.delivery_id.as_deref(), Some(delivery_id.as_str()));
    assert_eq!(gate_event.receipt_id.as_deref(), Some(decided.receipt_id.as_str()));
    let serialized = serde_json::to_value(gate_event).unwrap();
    assert!(serialized.get("owner").is_none() && serialized.get("projectPath").is_none(), "内部过滤字段不得泄露给客户端");

    // 取消回执同样携带真实父/子会话与任务/尝试/回执标识。
    let mut rx2 = crate::services::app_notification_service::AppNotificationService::subscribe();
    let out_r = dispatch(&e, &plan_id, "R", "nt-r", "shared").unwrap();
    let r_child = out_r.child_session_id().unwrap().to_string();
    let cancelled = cancel_task(&e.owner, &plan_id, &out_r.task_id, TaskCancelRequest {
        request_id: Some("nt-cancel".into()), reason: Some("取消审阅".into()), client: Some("web".into()), device_label: None,
    }).unwrap();
    let r_receipt = cancelled.inbox_receipts.iter().rev().find(|r| r.kind == "task_blocked").unwrap().receipt_id.clone();
    let mut cancel_events = Vec::new();
    while let Ok(event) = rx2.try_recv() { cancel_events.push(event); }
    let cancel_event = cancel_events.iter().find(|ev| ev.kind == "orchestration_receipt" && ev.title == "任务已取消").expect("应广播取消回执");
    assert_eq!(cancel_event.parent_session_id.as_deref(), Some(e.parent_id.as_str()));
    assert_eq!(cancel_event.child_session_id.as_deref(), Some(r_child.as_str()));
    assert_eq!(cancel_event.logical_task_id.as_deref(), Some(out_r.task_id.as_str()));
    assert_eq!(cancel_event.attempt_id.as_deref(), Some(out_r.attempt.id.as_str()));
    assert_eq!(cancel_event.receipt_id.as_deref(), Some(r_receipt.as_str()));
}

#[test]
fn same_client_request_id_never_binds_legacy_or_other_plan_child() {
    let e = Env::new("idempotency-scope");
    let g = grant(&e);
    let plan_one = plan(&e, json!({
        "clientRequestId": "scope-plan-1",
        "tasks": [{ "key": "A", "brief": "方案一任务", "role": "research", "target": { "agent": "codex" } }]
    })).unwrap().id;
    let plan_two = plan(&e, json!({
        "clientRequestId": "scope-plan-2",
        "tasks": [{ "key": "A", "brief": "方案二任务", "role": "research", "target": { "agent": "codex" } }]
    })).unwrap().id;

    // 同一请求键在两个计划里各自创建独立子会话，不跨计划复用。
    let out1 = dispatch(&e, &plan_one, "A", "same-key", "shared").unwrap();
    let out2 = dispatch(&e, &plan_two, "A", "same-key", "shared").unwrap();
    let child1 = out1.child_session_id().unwrap().to_string();
    let child2 = out2.child_session_id().unwrap().to_string();
    assert_ne!(child1, child2, "不同计划同请求键不得绑定同一子会话");
    assert_eq!(chat::metadata(&child1, &e.owner).unwrap().delegated_from.as_ref().unwrap().orchestration_id.as_deref(), Some(plan_one.as_str()));
    assert_eq!(chat::metadata(&child2, &e.owner).unwrap().delegated_from.as_ref().unwrap().orchestration_id.as_deref(), Some(plan_two.as_str()));

    // 旧直接委托使用相同请求键：不得绑定到任一编排子会话，重放只命中自己的旧委托子会话。
    let (legacy, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "旧委托同键任务", "target": { "agent": "codex" }, "clientRequestId": "same-key",
    }));
    assert!(!err, "{legacy}");
    let legacy_child = legacy["childSessionId"].as_str().unwrap().to_string();
    assert_ne!(legacy_child, child1);
    assert_ne!(legacy_child, child2);
    let legacy_meta = chat::metadata(&legacy_child, &e.owner).unwrap();
    assert_eq!(legacy_meta.delegated_from.as_ref().unwrap().orchestration_id, None);
    assert_eq!(legacy_meta.delegated_from.as_ref().unwrap().parent_session_id, e.parent_id);
    let (legacy_replay, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "旧委托同键任务", "target": { "agent": "codex" }, "clientRequestId": "same-key",
    }));
    assert!(!err, "{legacy_replay}");
    assert_eq!(legacy_replay["deduplicated"], true);
    assert_eq!(legacy_replay["childSessionId"].as_str(), Some(legacy_child.as_str()), "旧委托重放仍命中自己的子会话");

    // 反之：先有旧委托键，再在某计划下用同键派发编排任务，必须新建独立编排子会话。
    let (first_legacy, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "先占键的旧委托", "target": { "agent": "codex" }, "clientRequestId": "legacy-first-key",
    }));
    assert!(!err, "{first_legacy}");
    let first_legacy_child = first_legacy["childSessionId"].as_str().unwrap().to_string();
    let plan_three = plan(&e, json!({
        "clientRequestId": "scope-plan-3",
        "tasks": [{ "key": "A", "brief": "方案三任务", "role": "research", "target": { "agent": "codex" } }]
    })).unwrap().id;
    let out3 = dispatch(&e, &plan_three, "A", "legacy-first-key", "shared").unwrap();
    let child3 = out3.child_session_id().unwrap().to_string();
    assert_ne!(child3, first_legacy_child, "编排尝试不得复用旧委托子会话");
    assert_eq!(chat::metadata(&child3, &e.owner).unwrap().delegated_from.as_ref().unwrap().orchestration_id.as_deref(), Some(plan_three.as_str()));
    assert_eq!(e.snapshot(&plan_three).attempts.len(), 1);
    // 旧委托再次重放仍只返回最初的旧委托子会话。
    let (legacy_again, err) = execute_tool(&g, "tb_delegate_task", &json!({
        "task": "先占键的旧委托", "target": { "agent": "codex" }, "clientRequestId": "legacy-first-key",
    }));
    assert!(!err, "{legacy_again}");
    assert_eq!(legacy_again["childSessionId"].as_str(), Some(first_legacy_child.as_str()));
}

#[test]
fn parallel_plan_revisions_only_one_succeeds_under_lock() {
    let e = Env::new("plan-race");
    let plan_id = two_task_plan(&e);
    let base_rev = e.snapshot(&plan_id).plan_revision;
    let owner = e.owner.clone();
    let parent = e.parent_id.clone();
    let data_dir = e.dir.clone();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let mut handles = Vec::new();
    for index in 0..2 {
        let owner = owner.clone();
        let parent = parent.clone();
        let plan_id = plan_id.clone();
        let barrier = barrier.clone();
        let data_dir = data_dir.clone();
        handles.push(std::thread::spawn(move || {
            // PathService 的测试数据目录是线程局部：工作线程显式指向同一个本地临时数据目录。
            PathService::set_test_data_dir(Some(data_dir));
            barrier.wait();
            let req: PlanTasksRequest = serde_json::from_value(json!({
                "planId": plan_id, "basePlanRevision": base_rev, "clientRequestId": format!("race-rev-{index}"),
                "tasks": [
                    { "key": "A", "brief": format!("调研 A 修订 {index}"), "target": { "agent": "claude" } },
                    { "key": "B", "brief": "调研 B 模块", "target": { "agent": "codex" } },
                    { "key": "C", "brief": "汇总方案", "target": { "agent": "codex" }, "dependsOn": ["A", "B"] },
                ]
            })).unwrap();
            plan_tasks(&owner, &parent, req).map(|_| ()).map_err(|err| err.code)
        }));
    }
    barrier.wait();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let successes = results.iter().filter(|r| r.is_ok()).count();
    let conflicts = results.iter().filter(|r| matches!(r, Err(code) if code == "plan_revision_conflict")).count();
    assert_eq!(successes, 1, "并行修订最多一个成功：{results:?}");
    assert_eq!(conflicts, 1, "另一个必须返回修订冲突：{results:?}");
    let final_snap = e.snapshot(&plan_id);
    assert_eq!(final_snap.plan_revision, base_rev + 1, "只提交一次修订");
}

fn persisted_orchestration_json(e: &Env, plan_id: &str) -> Value {
    let bytes = std::fs::read(e.dir.join("Orchestrations").join(format!("{plan_id}.json"))).unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn write_persisted_orchestration_json(e: &Env, plan_id: &str, value: &Value) {
    let path = e.dir.join("Orchestrations").join(format!("{plan_id}.json"));
    std::fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
}

fn child_session_ids_for_attempt(e: &Env, plan_id: &str, attempt_id: &str) -> Vec<String> {
    chat::list(&e.owner).unwrap_or_default().into_iter().filter(|session| {
        session.delegated_from.as_ref().is_some_and(|origin| {
            origin.orchestration_id.as_deref() == Some(plan_id)
                && origin.attempt_id.as_deref() == Some(attempt_id)
        })
    }).map(|session| session.id).collect()
}

#[derive(Clone, Copy)]
enum ChildFileFault {
    /// 磁盘上的子会话 .json 路径暂时无法读取（被同名目录占用时 fs::read 失败）。
    Unreadable,
    /// 子会话文件内容暂时无法反序列化。
    Unparseable,
}

/// 故障夹具：在服务重新加载前把子会话持久文件置为不可读或不可解析，返回原始内容供恢复。
fn inject_child_file_fault(path: &std::path::Path, fault: ChildFileFault) -> Vec<u8> {
    let original = std::fs::read(path).expect("子会话持久文件必须存在");
    match fault {
        ChildFileFault::Unreadable => {
            std::fs::remove_file(path).unwrap();
            std::fs::create_dir(path).unwrap();
        }
        ChildFileFault::Unparseable => {
            std::fs::write(path, b"{ not-json").unwrap();
        }
    }
    original
}

fn restore_child_file(path: &std::path::Path, fault: ChildFileFault, original: &[u8]) {
    match fault {
        ChildFileFault::Unreadable => {
            std::fs::remove_dir(path).unwrap();
            std::fs::write(path, original).unwrap();
        }
        ChildFileFault::Unparseable => {
            std::fs::write(path, original).unwrap();
        }
    }
}

fn dispatch_active_task(e: &Env, tag: &str) -> (String, String, String, String) {
    let o = plan(e, json!({
        "clientRequestId": format!("{tag}-plan"),
        "tasks": [{ "key": "A", "brief": "实现任务", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    let out = dispatch(e, &plan_id, "A", &format!("{tag}-a1"), "shared").unwrap();
    let child = out.child_session_id().unwrap().to_string();
    (plan_id, out.task_id, out.attempt.id, child)
}

#[test]
fn restart_recovers_unbound_started_child_by_origin_without_duplicate_dispatch() {
    let e = Env::new("restart-unbound");
    let o = plan(&e, json!({
        "clientRequestId": "restart-unbound-plan",
        "tasks": [{ "key": "A", "brief": "实现任务", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    attempts::test_set_after_child_started_hook(Some(Box::new(|| true)));
    let err = dispatch(&e, &plan_id, "A", "unbound-a1", "shared").unwrap_err();
    assert_eq!(err.code, "simulated_crash");
    let before = e.snapshot(&plan_id);
    assert_eq!(before.attempts.len(), 1);
    let attempt = before.attempts.first().unwrap();
    assert!(attempt.child_session_id.is_none(), "绑定前中断必须保持未绑定形态");
    assert_eq!(attempt.status, "created");
    let attempt_id = attempt.id.clone();
    let children = child_session_ids_for_attempt(&e, &plan_id, &attempt_id);
    assert_eq!(children.len(), 1, "子会话已创建并收到首条消息");
    let child_id = children[0].clone();
    let origin_task_id = chat::metadata(&child_id, &e.owner).unwrap().delegated_from.unwrap().task_id;
    assert_eq!(chat::metadata(&child_id, &e.owner).unwrap().status, "running");

    // 模拟进程终止：清理会话与编排内存注册表后从磁盘持久快照重开。
    restart_env(&e);
    let reloaded = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = reloaded.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.child_session_id.as_deref(), Some(child_id.as_str()), "必须按子会话中保存的编排/任务/尝试标识找回关联");
    assert_eq!(attempt.agent_task_id.as_deref(), Some(origin_task_id.as_str()));
    assert!(attempt.workspace_path.is_some());
    assert_eq!(attempt.status, "interrupted");
    assert_eq!(attempt.failure.as_ref().unwrap().code, "restart_interrupted");
    assert_eq!(reloaded.attempts.len(), 1, "重启不得重复创建尝试或子会话");
    assert_eq!(child_session_ids_for_attempt(&e, &plan_id, &attempt_id).len(), 1);
    let persisted = persisted_orchestration_json(&e, &plan_id);
    assert_eq!(persisted["attempts"][0]["childSessionId"].as_str(), Some(child_id.as_str()), "找回关联必须已回到磁盘快照");
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "恢复后只回流一次中断事实：{wakes:?}");
    let _ = get_orchestration(&e.owner, &plan_id).unwrap();
    assert!(e.parent_messages().is_empty(), "重复读取不得重复唤醒或重复派发");
    // 显式重试才创建新尝试。
    let retried = retry_task(&e.owner, &plan_id, &before.tasks[0].id, TaskRetryRequest {
        request_id: "unbound-retry".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap();
    assert_eq!(retried.attempt.attempt_no, 2);
    assert_ne!(retried.attempt.child_session_id.as_deref(), Some(child_id.as_str()));
    assert_eq!(retried.attempt.status, "running");
}

#[test]
fn restart_ambiguous_unbound_child_keeps_needs_reconciliation_and_blocks_retry() {
    let e = Env::new("restart-ambiguous");
    let o = plan(&e, json!({
        "clientRequestId": "restart-ambiguous-plan",
        "tasks": [{ "key": "A", "brief": "实现任务", "role": "implementation", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    attempts::test_set_after_child_started_hook(Some(Box::new(|| true)));
    let err = dispatch(&e, &plan_id, "A", "amb-a1", "shared").unwrap_err();
    assert_eq!(err.code, "simulated_crash");
    let before = e.snapshot(&plan_id);
    assert_eq!(before.attempts.len(), 1);
    let attempt = before.attempts.first().unwrap();
    let attempt_id = attempt.id.clone();
    let task_id = before.tasks[0].id.clone();
    let child_id = child_session_ids_for_attempt(&e, &plan_id, &attempt_id)[0].clone();
    // 伪造同账号同来源的第二条子会话记录，制造无法确认归属的歧义。
    let source = std::fs::read(e.dir.join("AiSessions").join(format!("{child_id}.json"))).unwrap();
    let mut duplicate: Value = serde_json::from_slice(&source).unwrap();
    let duplicate_id = format!("dup-{}", &Uuid::new_v4().simple().to_string()[..12]);
    duplicate["id"] = json!(duplicate_id);
    std::fs::write(e.dir.join("AiSessions").join(format!("{duplicate_id}.json")), serde_json::to_vec(&duplicate).unwrap()).unwrap();

    restart_env(&e);
    let reloaded = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = reloaded.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "needs_reconciliation");
    assert_eq!(attempt.failure.as_ref().unwrap().code, "reconciliation_ambiguous");
    assert!(attempt.child_session_id.is_none(), "歧义时不得猜测绑定任一子会话");
    assert_eq!(task_status_label(&reloaded, task(&reloaded, "A")), "blocked");
    assert_eq!(reloaded.attempts.len(), 1);
    assert!(attempts::test_take_stop_calls().is_empty(), "歧义时不得停止/清理任一子会话");
    let retry_err = retry_task(&e.owner, &plan_id, &task_id, TaskRetryRequest {
        request_id: "amb-retry".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(retry_err.code, "attempt_status_unknown", "歧义未对账前禁止重派：{retry_err}");
    assert!(e.parent_messages().is_empty(), "对账失败不得自动重派或唤醒");
}

#[test]
fn restart_after_persisted_stop_intent_confirms_stop_before_writing_cancelled() {
    let e = Env::new("restart-stop-intent");
    let (plan_id, task_id, attempt_id, child_id) = dispatch_active_task(&e, "stop-intent");
    e.parent_messages();
    attempts::test_set_after_stop_intent_hook(Some(Box::new(|| true)));
    let err = cancel_task(&e.owner, &plan_id, &task_id, TaskCancelRequest {
        request_id: Some("si-cancel".into()), reason: Some("用户取消".into()), client: Some("web".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(err.code, "simulated_crash");
    // 中断快照：意图已持久化但尚未发 stop，不得提前显示 cancelled。
    let intent_snap = e.snapshot(&plan_id);
    let attempt = intent_snap.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert!(attempt.stop_intent.is_some(), "停止意图必须已持久化");
    assert_ne!(attempt.status, "cancelled");
    assert_ne!(task_status_label(&intent_snap, task(&intent_snap, "A")), "cancelled");
    assert!(attempts::test_take_stop_calls().is_empty(), "中断窗口尚未调用停止");
    assert_eq!(chat::metadata(&child_id, &e.owner).unwrap().status, "running");
    let persisted_intent = persisted_orchestration_json(&e, &plan_id);
    assert!(persisted_intent["attempts"][0]["stopIntent"].is_object(), "停止意图必须落在磁盘");

    restart_env(&e);
    let reloaded = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = reloaded.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "cancelled", "确认停止后才写取消终态");
    assert!(attempt.stop_intent.is_none());
    assert_eq!(attempt.child_session_id.as_deref(), Some(child_id.as_str()));
    assert_eq!(task_status_label(&reloaded, task(&reloaded, "A")), "cancelled");
    assert!(reloaded.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "cancelled" && r.attempt_id.as_deref() == Some(attempt_id.as_str())));
    assert_eq!(reloaded.attempts.len(), 1, "不得重复派发");
    assert_eq!(child_session_ids_for_attempt(&e, &plan_id, &attempt_id).len(), 1);
    assert!(matches!(chat::metadata(&child_id, &e.owner).unwrap().status.as_str(), "interrupted" | "forceStopped" | "stopped"));
    let persisted = persisted_orchestration_json(&e, &plan_id);
    assert_eq!(persisted["attempts"][0]["status"].as_str(), Some("cancelled"));
    assert!(persisted["attempts"][0]["stopIntent"].is_null());
    assert!(e.parent_messages().is_empty(), "重启确认取消不重复唤醒/重派");
    let retry_err = retry_task(&e.owner, &plan_id, &task_id, TaskRetryRequest {
        request_id: "si-retry".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(retry_err.code, "task_not_retryable", "已取消任务不得重复派发");
}

#[test]
fn restart_stop_intent_with_unreadable_child_stays_pending_then_reconciles_when_readable() {
    let e = Env::new("restart-stop-unreadable");
    let (plan_id, task_id, attempt_id, child_id) = dispatch_active_task(&e, "stop-unreadable");
    e.parent_messages();
    attempts::test_set_after_stop_intent_hook(Some(Box::new(|| true)));
    let err = cancel_task(&e.owner, &plan_id, &task_id, TaskCancelRequest {
        request_id: Some("su-cancel".into()), reason: Some("用户取消".into()), client: Some("web".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(err.code, "simulated_crash");
    // 子会话文件暂不可读：无法确认停止，必须保留待对账。
    let child_file = e.dir.join("AiSessions").join(format!("{child_id}.json"));
    let backup_file = e.dir.join(format!("child-backup-{child_id}.json"));
    std::fs::rename(&child_file, &backup_file).unwrap();
    restart_env(&e);
    let pending = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = pending.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "needs_reconciliation", "无法确认子会话时不得写取消终态");
    let intent = attempt.stop_intent.as_ref().expect("停止意图必须保留");
    assert!(intent.attempts >= 1 && intent.last_error.is_some());
    assert_eq!(task_status_label(&pending, task(&pending, "A")), "interrupted");
    assert_eq!(task(&pending, "A").block_reason.as_ref().unwrap().code, "stop_unconfirmed");
    assert!(pending.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "stop_unconfirmed"));
    let retry_err = retry_task(&e.owner, &plan_id, &task_id, TaskRetryRequest {
        request_id: "su-retry".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(retry_err.code, "attempt_status_unknown");
    assert_eq!(pending.attempts.len(), 1);

    // 子会话记录恢复可读后显式对账：确认其已终止再写取消终态。
    std::fs::rename(&backup_file, &child_file).unwrap();
    let resolved = reconcile_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = resolved.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "cancelled");
    assert!(attempt.stop_intent.is_none());
    assert_eq!(task_status_label(&resolved, task(&resolved, "A")), "cancelled");
    assert!(resolved.inbox_receipts.iter().rev().find(|r| r.kind == "task_blocked" && r.task_id.as_deref() == Some(task_id.as_str())).is_some_and(|r| r.decision == "cancelled"));
    assert_eq!(resolved.attempts.len(), 1);
    assert_eq!(child_session_ids_for_attempt(&e, &plan_id, &attempt_id).len(), 1);
}

#[test]
fn restart_unbound_child_with_incomplete_scan_stays_pending_then_recovers() {
    for (tag, fault) in [("unreadable", ChildFileFault::Unreadable), ("unparseable", ChildFileFault::Unparseable)] {
        let e = Env::new(&format!("restart-unbound-incomplete-{tag}"));
        let o = plan(&e, json!({
            "clientRequestId": format!("{tag}-plan"),
            "tasks": [{ "key": "A", "brief": "实现任务", "role": "implementation", "target": { "agent": "claude" } }]
        })).unwrap();
        let plan_id = o.id.clone();
        let task_id = o.tasks[0].id.clone();
        attempts::test_set_after_child_started_hook(Some(Box::new(|| true)));
        let err = dispatch(&e, &plan_id, "A", &format!("{tag}-a1"), "shared").unwrap_err();
        assert_eq!(err.code, "simulated_crash");
        let before = e.snapshot(&plan_id);
        assert_eq!(before.attempts.len(), 1);
        let attempt = before.attempts.first().unwrap();
        assert!(attempt.child_session_id.is_none(), "绑定前中断必须保持未绑定形态");
        let attempt_id = attempt.id.clone();
        let children = child_session_ids_for_attempt(&e, &plan_id, &attempt_id);
        assert_eq!(children.len(), 1);
        let child_id = children[0].clone();
        let origin_task_id = chat::metadata(&child_id, &e.owner).unwrap().delegated_from.unwrap().task_id;
        let child_path = e.dir.join("AiSessions").join(format!("{child_id}.json"));

        // 模拟进程终止并从磁盘重开；故障夹具在重新加载时把子会话文件置为不可读/不可解析。
        restart_env(&e);
        let backup = inject_child_file_fault(&child_path, fault);

        let pending = get_orchestration(&e.owner, &plan_id).unwrap();
        let attempt = pending.attempts.iter().find(|a| a.id == attempt_id).unwrap();
        assert_eq!(attempt.status, "needs_reconciliation", "{tag}: 扫描不完整不得判为“不存在匹配子会话”");
        assert_eq!(attempt.failure.as_ref().unwrap().code, "needs_reconciliation");
        assert!(attempt.child_session_id.is_none(), "{tag}: 不得猜测绑定任一子会话");
        assert_eq!(task_status_label(&pending, task(&pending, "A")), "blocked");
        assert_eq!(pending.attempts.len(), 1, "{tag}: 不得重复派发或创建");
        assert_eq!(child_session_ids_for_attempt(&e, &plan_id, &attempt_id).len(), 0, "{tag}: 故障期间普通列表容错且没有新子会话");
        assert!(attempts::test_take_stop_calls().is_empty(), "{tag}: 扫描不完整不得停止/清理子会话");
        assert!(e.parent_messages().is_empty(), "{tag}: 扫描不完整不得唤醒或自动重派");
        let persisted = persisted_orchestration_json(&e, &plan_id);
        assert_eq!(persisted["attempts"][0]["status"].as_str(), Some("needs_reconciliation"));
        assert!(persisted["attempts"][0]["childSessionId"].is_null());
        let retry_err = retry_task(&e.owner, &plan_id, &task_id, TaskRetryRequest {
            request_id: format!("{tag}-retry-early"), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
        }).unwrap_err();
        assert_eq!(retry_err.code, "attempt_status_unknown", "{tag}: 扫描不完整禁止重试：{retry_err}");

        // 子会话文件恢复可读/可解析后再次对账：找回关联并按既有安全语义收敛，不重复派发。
        restore_child_file(&child_path, fault, &backup);
        let recovered = reconcile_orchestration(&e.owner, &plan_id).unwrap();
        let attempt = recovered.attempts.iter().find(|a| a.id == attempt_id).unwrap();
        assert_eq!(attempt.child_session_id.as_deref(), Some(child_id.as_str()), "{tag}: 恢复可读后找回关联");
        assert_eq!(attempt.agent_task_id.as_deref(), Some(origin_task_id.as_str()));
        assert_eq!(attempt.status, "interrupted", "{tag}: 完整扫描确认已启动子会话后按中断收敛");
        assert_eq!(attempt.failure.as_ref().unwrap().code, "restart_interrupted");
        assert_eq!(recovered.attempts.len(), 1);
        assert_eq!(child_session_ids_for_attempt(&e, &plan_id, &attempt_id).len(), 1);
        let persisted = persisted_orchestration_json(&e, &plan_id);
        assert_eq!(persisted["attempts"][0]["childSessionId"].as_str(), Some(child_id.as_str()), "{tag}: 找回关联必须已回到磁盘快照");
    }
}

#[test]
fn restart_unbound_stop_intent_with_incomplete_scan_keeps_pending_then_confirms_cancel() {
    for (tag, fault) in [("unreadable", ChildFileFault::Unreadable), ("unparseable", ChildFileFault::Unparseable)] {
        let e = Env::new(&format!("restart-stop-unbound-incomplete-{tag}"));
        let o = plan(&e, json!({
            "clientRequestId": format!("{tag}-plan"),
            "tasks": [{ "key": "A", "brief": "实现任务", "role": "implementation", "target": { "agent": "claude" } }]
        })).unwrap();
        let plan_id = o.id.clone();
        let task_id = o.tasks[0].id.clone();
        attempts::test_set_after_child_started_hook(Some(Box::new(|| true)));
        let err = dispatch(&e, &plan_id, "A", &format!("{tag}-a1"), "shared").unwrap_err();
        assert_eq!(err.code, "simulated_crash");
        let before = e.snapshot(&plan_id);
        let attempt_id = before.attempts[0].id.clone();
        assert!(before.attempts[0].child_session_id.is_none());
        let children = child_session_ids_for_attempt(&e, &plan_id, &attempt_id);
        assert_eq!(children.len(), 1);
        let child_id = children[0].clone();
        e.parent_messages();
        attempts::test_set_after_stop_intent_hook(Some(Box::new(|| true)));
        let cancel_err = cancel_task(&e.owner, &plan_id, &task_id, TaskCancelRequest {
            request_id: Some(format!("{tag}-cancel")), reason: Some("用户取消".into()), client: Some("web".into()), device_label: None,
        }).unwrap_err();
        assert_eq!(cancel_err.code, "simulated_crash");
        let intent_snap = e.snapshot(&plan_id);
        let attempt = intent_snap.attempts.iter().find(|a| a.id == attempt_id).unwrap();
        assert!(attempt.stop_intent.is_some(), "{tag}: 停止意图必须已持久化");
        assert!(attempt.child_session_id.is_none(), "{tag}: 停止意图已落盘但子会话尚未绑定");
        assert_ne!(attempt.status, "cancelled");
        assert_ne!(task_status_label(&intent_snap, task(&intent_snap, "A")), "cancelled");
        assert!(attempts::test_take_stop_calls().is_empty(), "{tag}: 中断窗口尚未调用停止");
        let persisted_intent = persisted_orchestration_json(&e, &plan_id);
        assert!(persisted_intent["attempts"][0]["stopIntent"].is_object(), "{tag}: 停止意图必须落在磁盘");
        let child_path = e.dir.join("AiSessions").join(format!("{child_id}.json"));

        restart_env(&e);
        let backup = inject_child_file_fault(&child_path, fault);

        let pending = get_orchestration(&e.owner, &plan_id).unwrap();
        let attempt = pending.attempts.iter().find(|a| a.id == attempt_id).unwrap();
        assert_eq!(attempt.status, "needs_reconciliation", "{tag}: 扫描不完整不得确认取消");
        let intent = attempt.stop_intent.as_ref().expect("停止意图必须保留");
        assert!(intent.attempts >= 1 && intent.last_error.is_some());
        assert!(attempt.child_session_id.is_none(), "{tag}: 不得猜测绑定");
        assert_eq!(task_status_label(&pending, task(&pending, "A")), "interrupted");
        assert_eq!(task(&pending, "A").block_reason.as_ref().unwrap().code, "stop_unconfirmed");
        assert!(pending.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "stop_unconfirmed"));
        assert_eq!(pending.attempts.len(), 1);
        assert!(attempts::test_take_stop_calls().is_empty(), "{tag}: 扫描不完整不得停止/清理子会话");
        assert!(e.parent_messages().is_empty());
        let persisted = persisted_orchestration_json(&e, &plan_id);
        assert_eq!(persisted["attempts"][0]["status"].as_str(), Some("needs_reconciliation"));
        assert!(persisted["attempts"][0]["stopIntent"].is_object());
        assert!(persisted["attempts"][0]["childSessionId"].is_null());
        let retry_err = retry_task(&e.owner, &plan_id, &task_id, TaskRetryRequest {
            request_id: format!("{tag}-retry"), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
        }).unwrap_err();
        assert_eq!(retry_err.code, "attempt_status_unknown", "{tag}: 扫描不完整禁止重试");

        // 子会话文件恢复可读后再次对账：找回关联，确认子会话已终止后才写 cancelled 终态。
        restore_child_file(&child_path, fault, &backup);
        let resolved = reconcile_orchestration(&e.owner, &plan_id).unwrap();
        let attempt = resolved.attempts.iter().find(|a| a.id == attempt_id).unwrap();
        assert_eq!(attempt.status, "cancelled", "{tag}: 确认停止后才写取消终态");
        assert!(attempt.stop_intent.is_none());
        assert_eq!(attempt.child_session_id.as_deref(), Some(child_id.as_str()));
        assert_eq!(task_status_label(&resolved, task(&resolved, "A")), "cancelled");
        assert!(resolved.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "cancelled" && r.attempt_id.as_deref() == Some(attempt_id.as_str())));
        assert_eq!(resolved.attempts.len(), 1);
        assert_eq!(child_session_ids_for_attempt(&e, &plan_id, &attempt_id).len(), 1);
        let persisted = persisted_orchestration_json(&e, &plan_id);
        assert_eq!(persisted["attempts"][0]["status"].as_str(), Some("cancelled"));
        assert!(persisted["attempts"][0]["stopIntent"].is_null());
        assert!(e.parent_messages().is_empty(), "{tag}: 重启确认取消不重复唤醒/重派");
    }
}

#[test]
fn legacy_cancelled_snapshot_still_stops_live_child_and_recovers_from_stop_failure() {
    let e = Env::new("legacy-cancelled");
    let (plan_id, task_id, attempt_id, child_id) = dispatch_active_task(&e, "legacy-cancel");
    e.parent_messages();
    // 构造旧版本快照：已持久化 cancelled 终态且没有 stopIntent，但子会话仍在运行。
    let mut raw = persisted_orchestration_json(&e, &plan_id);
    raw["attempts"][0]["status"] = json!("cancelled");
    raw["attempts"][0].as_object_mut().unwrap().remove("stopIntent");
    raw["tasks"][0]["executionStatus"] = json!("cancelled");
    raw["tasks"][0]["blockReason"] = json!({"code": "cancelled", "message": "用户取消任务"});
    write_persisted_orchestration_json(&e, &plan_id, &raw);
    // 只清编排内存（保留运行中子会话用于验证旧快照也会补发停止）。
    store::forget_for_tests();
    attempts::test_set_force_stop_fail(true);
    let pending = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = pending.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "needs_reconciliation", "旧快照停止失败不得继续显示已停止");
    assert!(attempt.stop_intent.is_some(), "停止失败记录意图供后续对账重试");
    assert_eq!(task_status_label(&pending, task(&pending, "A")), "interrupted");
    assert!(pending.inbox_receipts.iter().any(|r| r.kind == "task_blocked" && r.decision == "stop_unconfirmed"));
    assert_eq!(chat::metadata(&child_id, &e.owner).unwrap().status, "running");
    let retry_err = retry_task(&e.owner, &plan_id, &task_id, TaskRetryRequest {
        request_id: "legacy-retry".into(), retry_of_attempt_id: Some(attempt_id.clone()), ..Default::default()
    }).unwrap_err();
    assert_eq!(retry_err.code, "attempt_status_unknown");

    attempts::test_set_force_stop_fail(false);
    let resolved = reconcile_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = resolved.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "cancelled");
    assert!(attempt.stop_intent.is_none());
    assert_eq!(task_status_label(&resolved, task(&resolved, "A")), "cancelled");
    assert!(matches!(chat::metadata(&child_id, &e.owner).unwrap().status.as_str(), "forceStopped" | "stopped"));
    assert!(attempts::test_take_stop_calls().contains(&child_id));
    assert_eq!(resolved.attempts.len(), 1);
}

#[test]
fn stop_failure_plus_compensation_persist_failure_is_propagated_and_reconcilable() {
    let e = Env::new("stop-compensate-fail");
    let (plan_id, task_id, attempt_id, child_id) = dispatch_active_task(&e, "comp-fail");
    e.parent_messages();
    attempts::test_set_force_stop_fail(true);
    // 第 1 次落盘是取消/停止意图（成功），第 2 次落盘是停止失败补偿（失败）。
    store::test_fail_persists_after(1, 1);
    let err = cancel_task(&e.owner, &plan_id, &task_id, TaskCancelRequest {
        request_id: Some("cf-cancel".into()), reason: Some("用户取消".into()), client: Some("web".into()), device_label: None,
    }).unwrap_err();
    assert_eq!(err.code, "stop_unconfirmed_persist_failed", "{err}");
    store::test_reset_persist_faults();
    attempts::test_set_force_stop_fail(false);
    // 补偿落盘失败不得被吞掉：持久状态仍为停止意图，不显示 cancelled，也不丢 childSessionId。
    let pending = e.snapshot(&plan_id);
    let attempt = pending.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_ne!(attempt.status, "cancelled");
    assert!(attempt.stop_intent.is_some());
    assert_eq!(attempt.child_session_id.as_deref(), Some(child_id.as_str()));
    assert_eq!(chat::metadata(&child_id, &e.owner).unwrap().status, "running");

    // 重启对账仍可基于持久化停止意图收敛为 cancelled，不重复派发。
    restart_env(&e);
    let resolved = get_orchestration(&e.owner, &plan_id).unwrap();
    let attempt = resolved.attempts.iter().find(|a| a.id == attempt_id).unwrap();
    assert_eq!(attempt.status, "cancelled");
    assert!(attempt.stop_intent.is_none());
    assert_eq!(task_status_label(&resolved, task(&resolved, "A")), "cancelled");
    assert_eq!(resolved.attempts.len(), 1);
}

#[test]
fn inbox_read_recovers_due_outbox_once_without_polling_or_duplicate_notification() {
    let e = Env::new("inbox-due-outbox");
    let (plan_id, _task_id, _attempt_id, child_id) = dispatch_active_task(&e, "inbox-due");
    deliver(&e, &child_id, "idue-deliv", "交付").unwrap();
    e.parent_messages();
    wake::test_fail_next_wake_sends(1);
    update_child(&e, &child_id, "idle", "完成", None);
    assert!(e.parent_messages().is_empty());
    // 模拟退避到期。
    store::mutate(&e.owner, &plan_id, |o| {
        for item in o.outbox.iter_mut() {
            if item.delivered_at.is_none() { item.next_attempt_at = Some(now_ms() - 1_000); }
        }
        Ok(((), true))
    }).unwrap();
    // 只经全局收件箱读取触发恢复：送达一次，不触发对账/重派。
    let _inbox = inbox_snapshot(&e.owner, None, None).unwrap();
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "到期 outbox 应由收件箱恢复入口送达一次：{wakes:?}");
    assert!(wakes[0].contains("attempt_completed"));
    let snap = e.snapshot(&plan_id);
    let item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap();
    assert!(item.delivered_at.is_some() && item.next_attempt_at.is_none());
    assert_eq!(item.attempts, 2);
    assert_eq!(snap.attempts.len(), 1);
    // 再次读取不重复通知、不自动重派。
    let _ = inbox_snapshot(&e.owner, None, None).unwrap();
    assert!(e.parent_messages().is_empty());
    assert_eq!(e.snapshot(&plan_id).outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap().attempts, 2);
}

#[test]
fn outbox_confirmation_loss_reuses_request_id_without_duplicate_notification() {
    let e = Env::new("outbox-confirm-loss");
    let (plan_id, _task_id, _attempt_id, child_id) = dispatch_active_task(&e, "outbox-loss");
    deliver(&e, &child_id, "oloss-deliv", "交付").unwrap();
    e.parent_messages();
    wake::test_fail_next_wake_sends(1);
    update_child(&e, &child_id, "idle", "完成", None);
    assert!(e.parent_messages().is_empty());
    store::mutate(&e.owner, &plan_id, |o| {
        for item in o.outbox.iter_mut() {
            if item.delivered_at.is_none() { item.next_attempt_at = Some(now_ms() - 1_000); }
        }
        Ok(((), true))
    }).unwrap();
    // 模拟父会话发送成功但 outbox 确认落盘失败（确认丢失）：内存回滚为未送达。
    store::test_fail_persists_after(0, 1);
    let _ = inbox_snapshot(&e.owner, None, None).unwrap();
    store::test_reset_persist_faults();
    let first = e.parent_messages();
    assert_eq!(first.len(), 1, "发送本身已送达一次：{first:?}");
    let snap = e.snapshot(&plan_id);
    let item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap();
    assert!(item.delivered_at.is_none(), "确认落盘失败后应保持未送达以便重试");
    assert_eq!(item.attempts, 1);
    // 重试复用同一 requestId：父会话 send 幂等去重，不重复通知；最终确认送达。
    let _ = inbox_snapshot(&e.owner, None, None).unwrap();
    assert!(e.parent_messages().is_empty(), "确认丢失后重试不得重复通知");
    let snap = e.snapshot(&plan_id);
    let item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap();
    assert!(item.delivered_at.is_some());
    assert_eq!(item.attempts, 2);
    assert_eq!(snap.attempts.len(), 1);
}

#[test]
fn outbox_wake_uses_persisted_frozen_targets_after_parent_drift() {
    let e = Env::new("outbox-frozen-target");
    // 先把父会话切到带明确模型的 Antigravity，使编排创建时冻结 main_target。
    chat::handoff_provider(&e.parent_id, &e.owner, "antigravity", "default:antigravity", "frozen-agy-model").unwrap();
    chat::test_attach_worker_for(&e.parent_id, &e.owner).unwrap();

    let o = plan(&e, json!({
        "clientRequestId": "frozen-target-plan",
        "tasks": [{ "key": "A", "brief": "短任务", "role": "research", "target": { "agent": "claude" } }]
    })).unwrap();
    let plan_id = o.id.clone();
    assert_eq!(o.main_target.agent, "antigravity");
    assert_eq!(o.main_target.model.as_deref(), Some("frozen-agy-model"));

    let out = dispatch(&e, &plan_id, "A", "ft-a1", "shared").unwrap();
    let child_id = out.child_session_id().unwrap().to_string();
    deliver(&e, &child_id, "ft-deliv", "A 交付").unwrap();
    e.parent_messages();

    // 模拟编排运行期间父会话模型发生漂移。
    chat::switch_model(&e.parent_id, &e.owner, "default:antigravity", "drifted-agy-model").unwrap();
    chat::test_attach_worker_for(&e.parent_id, &e.owner).unwrap();

    update_child(&e, &child_id, "idle", "A 完成", None);
    let wakes = e.parent_messages();
    assert_eq!(wakes.len(), 1, "应送达一次唤醒：{wakes:?}");

    let snap = e.snapshot(&plan_id);
    let wake_item = snap.outbox.iter().find(|i| i.key.starts_with("attempt-terminal:")).unwrap();
    let parent_session = chat::get(&e.parent_id, &e.owner).unwrap();
    let wake_ctx = parent_session
        .delegation_contexts
        .get(&wake_item.request_id)
        .expect("唤醒请求应绑定编排冻结上下文");
    assert_eq!(wake_ctx.main_target.agent, "antigravity");
    assert_eq!(wake_ctx.main_target.model.as_deref(), Some("frozen-agy-model"), "唤醒上下文必须使用编排持久化的冻结目标而非漂移后的父会话");
}

impl Orchestration {
    fn receipts_ok(&self) -> bool {
        !self.inbox_receipts.is_empty()
    }
}