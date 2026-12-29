//! Provider-independent contracts, exercised for every native agent without spawning a CLI.
use super::*;

const OWNER: &str = "native-lifecycle-test";
const PROVIDERS: [&str; 3] = ["claude", "codex", "antigravity"];

struct Fixture {
    root: PathBuf,
    cell: Arc<Cell>,
    controls: mpsc::Receiver<Control>,
}
impl Fixture {
    fn new(provider: &str) -> Self {
        let root = std::env::temp_dir().join(format!("tb-native-lifecycle-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        PathService::set_test_data_dir(Some(root.clone()));
        let id = Uuid::new_v4().to_string();
        let data = serde_json::from_value(json!({
            "id": id, "title": "lifecycle", "provider": provider,
            "projectPath": root, "status": "running", "owner": OWNER,
            "threadId": "original-thread", "messages": [], "approvals": [],
            "updatedAt": 1, "revision": 1,
        })).unwrap();
        let cell = Cell::new(data, directory().unwrap().join(format!("{id}.json")));
        let (tx, controls) = mpsc::channel();
        *cell.control.lock().unwrap() = Some(WorkerHandle {
            id: 101, tx: Arc::new(tx), signal: Arc::new(WorkerSignal::default()),
        });
        persist(&cell).unwrap();
        registry().lock().unwrap().insert(cell.path.clone(), cell.clone());
        Self { root, cell, controls }
    }
    fn id(&self) -> String { self.cell.data.lock().unwrap().id.clone() }
    fn input(text: &str, request_id: &str, steer: bool) -> SendAiMessage {
        SendAiMessage { text: text.into(), request_id: request_id.into(), steer, images: Vec::new(), target_handoff: None, agent_selections: Vec::new(), }
    }
    fn send(&self, text: &str, request_id: &str, steer: bool) -> AiSession {
        send(&self.id(), OWNER, Self::input(text, request_id, steer)).unwrap()
    }
    fn disk(&self) -> AiSession {
        serde_json::from_slice(&fs::read(&self.cell.path).unwrap()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        registry().lock().unwrap().retain(|path, _| !path.starts_with(&self.root));
        PathService::set_test_data_dir(None);
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn every_agent_queues_edits_deletes_and_persists_request_deduplication() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let request_id = Uuid::new_v4().to_string();
        let queued = f.send("queued", &request_id, false);
        assert_eq!(queued.pending_inputs.len(), 1, "{provider}");
        assert!(queued.messages.is_empty());
        assert!(matches!(f.controls.try_recv(), Err(mpsc::TryRecvError::Empty)));
        let retry = f.send("retry must not replace accepted text", &request_id, false);
        assert_eq!(retry.revision, queued.revision);
        assert_eq!(retry.pending_inputs[0].text, "queued");
        let edited = update_pending_input(&f.id(), OWNER, &request_id, "edited".into()).unwrap();
        assert!(edited.revision > queued.revision);
        assert_eq!(f.disk().pending_inputs[0].text, "edited");
        let deleted = delete_pending_input(&f.id(), OWNER, &request_id).unwrap();
        assert!(deleted.pending_inputs.is_empty());
        assert!(deleted.request_ids.contains(&request_id));
        // A delayed network retry must not recreate a deliberately removed input.
        assert!(f.send("retry", &request_id, false).pending_inputs.is_empty());
        registry().lock().unwrap().remove(&f.cell.path);
        let loaded = get(&f.id(), OWNER).unwrap();
        assert!(loaded.request_ids.contains(&request_id));
        assert!(loaded.pending_inputs.is_empty());
    }
}

#[test]
fn every_agent_flushes_selected_input_and_supports_steering_without_duplicates() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let first = Uuid::new_v4().to_string();
        let selected = Uuid::new_v4().to_string();
        f.send("first", &first, false);
        f.send("selected", &selected, false);
        flush(&f.id(), OWNER, Some(&selected)).unwrap();
        assert!(matches!(f.controls.try_recv().unwrap(), Control::Message { request_id, text, .. }
            if request_id == selected && text == "selected"));
        let data = f.disk();
        assert_eq!(data.pending_inputs[0].request_id, first);
        assert_eq!(data.messages.iter().filter(|m| m.id == selected).count(), 1);
        assert!(update_pending_input(&f.id(), OWNER, &selected, "too late".into()).is_err());
        let steer = Uuid::new_v4().to_string();
        f.send("steered", &steer, true);
        assert!(matches!(f.controls.try_recv().unwrap(), Control::Message { request_id, .. } if request_id == steer));
        f.send("duplicate", &steer, true);
        assert!(matches!(f.controls.try_recv(), Err(mpsc::TryRecvError::Empty)));
        assert_eq!(f.disk().messages.iter().filter(|m| m.id == steer).count(), 1);
    }
}

#[test]
fn every_agent_stop_preserves_queue_but_force_stop_clears_it_and_fences_old_workers() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let request = Uuid::new_v4().to_string();
        f.send("keep until forced", &request, false);
        stop(&f.id(), OWNER).unwrap();
        assert!(matches!(f.controls.try_recv().unwrap(), Control::Stop));
        assert_eq!(f.cell.data.lock().unwrap().status, "stopping");
        assert_eq!(f.disk().pending_inputs.len(), 1);
        assert!(delete(&f.id(), OWNER).is_err());
        f.cell.data.lock().unwrap().approvals.push(AiApproval {
            id: "old-approval".into(), method: "test".into(), details: json!({}),
        });
        let forced = force_stop(&f.id(), OWNER).unwrap();
        assert!(matches!(f.controls.try_recv().unwrap(), Control::ForceStop));
        assert_eq!(forced.status, "forceStopped");
        assert_eq!(forced.thread_id.as_deref(), Some("original-thread"));
        assert!(forced.pending_inputs.is_empty() && forced.approvals.is_empty());
        assert!(forced.request_ids.contains(&request));
        assert!(f.cell.control.lock().unwrap().is_none());
        let revision = forced.revision;
        finish(&f.cell, 101, Err("late failure".into()));
        assert_eq!(f.disk().revision, revision);
        assert_eq!(f.disk().status, "forceStopped");
        assert!(f.disk().error.is_none());
        delete(&f.id(), OWNER).unwrap();
        assert!(!f.cell.path.exists());
        assert!(persist(&f.cell).is_err(), "deleted sessions must not be recreated by stale workers");
        assert!(get(&f.id(), OWNER).is_err());
    }
}

#[test]
fn every_agent_owner_and_revision_contracts_hold_for_full_and_list_snapshots() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let request = Uuid::new_v4().to_string();
        f.send("visible body", &request, true);
        let id = f.id();
        let full = get(&id, OWNER).unwrap();
        assert!(get_if_changed(&id, OWNER, Some(full.revision)).unwrap().is_none());
        assert!(get_if_changed(&id, OWNER, Some(0)).unwrap().is_some());
        let meta = metadata(&id, OWNER).unwrap();
        assert!(meta.messages.is_empty());
        assert_eq!(meta.revision, full.revision);
        assert_eq!(full.messages.len(), 1);
        assert!(list("another-owner").unwrap().is_empty());
        assert!(get(&id, "another-owner").is_err());
        assert!(send(&id, "another-owner", Fixture::input("forbidden", &Uuid::new_v4().to_string(), false)).is_err());
        assert!(force_stop(&id, "another-owner").is_err());
        assert!(delete(&id, "another-owner").is_err());
        assert_eq!(f.disk().revision, full.revision);
        assert!(send(&id, OWNER, Fixture::input("invalid", "not-a-uuid", false)).is_err());
        assert!(send(&id, OWNER, Fixture::input("  ", &Uuid::new_v4().to_string(), false)).is_err());
        assert_eq!(f.disk().revision, full.revision);
    }
}

#[test]
fn every_agent_recovers_interrupted_disk_sessions_without_stale_approvals_or_queue() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let request = Uuid::new_v4().to_string();
        f.send("queued before restart", &request, false);
        {
            let mut data = f.cell.data.lock().unwrap();
            data.status = "approval".into();
            data.approvals.push(AiApproval { id: "stale".into(), method: "test".into(), details: json!({}) });
        }
        persist(&f.cell).unwrap();
        registry().lock().unwrap().remove(&f.cell.path);
        let restored = get(&f.id(), OWNER).unwrap();
        assert_eq!(restored.status, "interrupted", "{provider}");
        assert_eq!(restored.thread_id.as_deref(), Some("original-thread"));
        assert!(restored.error.is_some());
        assert!(restored.approvals.is_empty() && restored.pending_inputs.is_empty());
        assert!(restored.request_ids.contains(&request));
        assert_eq!(f.disk().status, "interrupted");
        assert_eq!(restored.result_revision, restored.revision);
    }
}

#[test]
fn every_agent_validates_approval_answers_and_rejects_stale_decisions() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let method = match provider {
            "claude" => "claude/canUseTool",
            "codex" => "item/tool/requestUserInput",
            _ => "acp/permission",
        };
        {
            let mut data = f.cell.data.lock().unwrap();
            data.status = "approval".into();
            data.approvals.push(AiApproval { id: "decision-1".into(), method: method.into(), details: json!({
                "questions": [{"id":"q1", "question":"Choose", "multiSelect":false}],
            }) });
        }
        let answer_input = |decision: &str, answers: Value| serde_json::from_value(json!({
            "approvalId":"decision-1", "decision":decision, "answers":answers,
        })).unwrap();
        for invalid in [answer_input("invalid", json!({})), answer_input("accept", json!({})),
            answer_input("accept", json!({"q1":{"answers":["a","b"]}}))] {
            assert!(answer(&f.id(), OWNER, invalid).is_err());
        }
        assert!(matches!(f.controls.try_recv(), Err(mpsc::TryRecvError::Empty)));
        answer(&f.id(), OWNER, answer_input("accept", json!({"q1":{"answers":["a"]}}))).unwrap();
        assert!(matches!(f.controls.try_recv().unwrap(), Control::Approval(input)
            if input.approval_id == "decision-1" && input.answers["q1"]["answers"][0] == "a"));
        assert!(f.cell.data.lock().unwrap().messages.iter().any(|m|
            m.system_notice.as_ref().is_some_and(|notice| notice.kind == "approvalReceipt")));
        force_stop(&f.id(), OWNER).unwrap();
        assert!(answer(&f.id(), OWNER, answer_input("decline", json!({}))).is_err());
    }
}

#[test]
fn every_agent_plan_mode_is_idempotent_and_clear_preserves_visible_history() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let request = Uuid::new_v4().to_string();
        f.send("visible history", &request, true);
        assert!(matches!(f.controls.try_recv().unwrap(), Control::Message { .. }));
        if provider == "antigravity" {
            f.cell.data.lock().unwrap().config_options = serde_json::from_value(json!([{
                "id":"mode", "name":"Mode", "category":"mode", "currentValue":"normal",
                "options":[{"value":"normal","name":"Normal"},{"value":"plan","name":"Plan"}],
            }])).unwrap();
        }
        let planned = set_plan_mode(&f.id(), OWNER, true).unwrap();
        assert!(planned.plan_mode);
        assert!(f.disk().plan_mode);
        assert_eq!(set_plan_mode(&f.id(), OWNER, true).unwrap().revision, planned.revision);
        if provider == "antigravity" {
            assert!(matches!(f.controls.try_recv().unwrap(), Control::SetConfigOption { config_id, value }
                if config_id == "mode" && value == "plan"));
        } else if provider == "claude" {
            assert!(matches!(f.controls.try_recv(), Ok(Control::SetConfigOption { config_id, value })
                if config_id == "permission_mode" && value == "plan"));
            assert!(!f.cell.retire_after_turn.load(Ordering::Acquire));
        } else {
            assert!(f.cell.retire_after_turn.load(Ordering::Acquire));
            assert!(matches!(f.controls.try_recv(), Err(mpsc::TryRecvError::Empty)));
        }
        assert!(run_command(&f.id(), OWNER, "clear").is_err());
        assert!(run_command(&f.id(), OWNER, "unknown").is_err());
        assert!(rewind(&f.id(), OWNER, &request, false).is_err());
        if provider == "codex" {
            f.cell.data.lock().unwrap().status = "idle".into();
            let compacted = run_command(&f.id(), OWNER, "compact").unwrap();
            assert_eq!(compacted.status, "running");
            assert!(matches!(f.controls.try_recv(), Ok(Control::Compact)));
            f.cell.data.lock().unwrap().status = "idle".into();
        } else {
            let compacted = run_command(&f.id(), OWNER, "compact").unwrap();
            assert_eq!(compacted.pending_inputs.last().unwrap().text, "/compact");
            f.cell.data.lock().unwrap().status = "idle".into();
        }
        let cleared = run_command(&f.id(), OWNER, "clear").unwrap();
        assert!(matches!(f.controls.try_recv().unwrap(), Control::Retire));
        assert!(cleared.thread_id.is_none());
        assert!(cleared.pending_inputs.is_empty() && cleared.approvals.is_empty());
        assert!(cleared.messages.iter().any(|message| message.id == request));
        assert!(cleared.messages.iter().any(|message|
            message.system_notice.as_ref().is_some_and(|notice| notice.kind == "clear")));
        assert!(f.disk().thread_id.is_none());
    }
}

#[test]
fn every_agent_fork_and_rewind_preserve_parent_isolation_and_visible_prefix() {
    for provider in PROVIDERS {
        let f = Fixture::new(provider);
        let first = Uuid::new_v4().to_string();
        let second = Uuid::new_v4().to_string();
        f.send("first", &first, true);
        message(&f.cell, "first-answer", "assistant", "first response", false);
        f.send("second", &second, true);
        f.cell.data.lock().unwrap().status = "idle".into();
        let parent = get(&f.id(), OWNER).unwrap();
        let forked = fork(&f.id(), OWNER, "first-answer").unwrap();
        assert_ne!(forked.id, parent.id);
        assert_eq!(forked.provider, provider);
        assert_eq!(forked.messages.len(), 2);
        assert_eq!(forked.messages.last().unwrap().id, "first-answer");
        assert_eq!(forked.forked_from.as_ref().unwrap().session_id, parent.id);
        assert!(forked.thread_id.is_none());
        assert_eq!(get(&f.id(), OWNER).unwrap().revision, parent.revision);
        assert_eq!(get(&f.id(), OWNER).unwrap().messages.len(), 3);
        delete(&forked.id, OWNER).unwrap();
        let rewound = rewind(&f.id(), OWNER, &second, false).unwrap();
        assert!(rewound.thread_id.is_none());
        assert_eq!(rewound.status, "idle");
        assert!(rewound.messages.iter().any(|message| message.id == first));
        assert!(!rewound.messages.iter().any(|message| message.id == second));
        assert!(rewound.messages.iter().any(|message|
            message.system_notice.as_ref().is_some_and(|notice| notice.kind == "rewind")));
        assert!(rewind(&f.id(), OWNER, "missing-message", false).is_err());
    }
}

#[test]
fn message_deltas_report_removals_and_do_not_resend_unchanged_bodies() {
    let message = |id: &str, text: &str| serde_json::from_value::<AiMessage>(json!({
        "id":id, "role":"assistant", "text":text, "createdAt":1,
    })).unwrap();
    let initial = vec![message("keep", "old"), message("remove-1", "obsolete"), message("remove-2", "obsolete")];
    let mut baseline = HashMap::new();
    let (changed, removed) = message_delta(&initial, &mut baseline);
    assert_eq!(changed.len(), 3);
    assert!(removed.is_empty());
    let next = vec![message("keep", "old"), message("rewind", "rewound")];
    let (changed, removed) = message_delta(&next, &mut baseline);
    assert_eq!(changed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["rewind"]);
    assert_eq!(removed, ["remove-1", "remove-2"]);
    assert_eq!(baseline.len(), 2);
    let (changed, removed) = message_delta(&next, &mut baseline);
    assert!(changed.is_empty() && removed.is_empty());
    let replacement = vec![message("keep", "updated"), message("new", "new")];
    let (changed, removed) = message_delta(&replacement, &mut baseline);
    assert_eq!(changed.len(), 2);
    assert_eq!(removed, ["rewind"]);
    let (changed, removed) = message_delta(&[], &mut baseline);
    assert!(changed.is_empty());
    assert_eq!(removed, ["keep", "new"]);
    assert!(baseline.is_empty());
}

#[test]
fn agent_selection_binding_survives_queue_steer_edit_restart_and_delete() {
    let f = Fixture::new("codex");
    let request = Uuid::new_v4().to_string();
    let mut input = Fixture::input("agent:codex 审核", &request, false);
    input.agent_selections = vec![AgentSelection { agent: "codex".into(), provider_id: Some("default:codex".into()), model: None, reasoning_effort: None }];
    send(&f.id(), OWNER, input).unwrap();
    assert_eq!(f.disk().agent_selection_requests[&request][0].provider_id.as_deref(), Some("default:codex"));
    update_pending_input(&f.id(), OWNER, &request, "agent:codex 追加测试".into()).unwrap();
    assert!(f.disk().agent_selection_requests.contains_key(&request));
    flush(&f.id(), OWNER, Some(&request)).unwrap();
    assert_eq!(requested_agent_selections(&f.id(), OWNER).unwrap().len(), 1);
    registry().lock().unwrap().remove(&f.cell.path);
    let public = get(&f.id(), OWNER).unwrap();
    assert!(serde_json::to_value(&public).unwrap().get("agentSelectionRequests").is_none());
    assert_eq!(requested_agent_selections(&f.id(), OWNER).unwrap()[0].agent, "codex");
}

#[test]
fn explicit_agent_selection_cannot_be_changed_by_model_tool_arguments() {
    let selected = AgentSelection { agent: "codex".into(), provider_id: Some("codex:b".into()), model: Some("shared".into()), reasoning_effort: Some("high".into()) };
    let bound = vec![selected];
    let resolved = enforce_agent_selection(&bound, "codex", "", "", None).unwrap();
    assert_eq!(resolved, ("codex:b".into(), "shared".into(), Some("high".into())));
    assert!(enforce_agent_selection(&bound, "codex", "codex:a", "shared", Some("high")).is_err());
    assert!(enforce_agent_selection(&bound, "codex", "codex:b", "other", Some("high")).is_err());
    assert!(enforce_agent_selection(&bound, "codex", "codex:b", "shared", Some("low")).is_err());
    assert!(enforce_agent_selection(&bound, "claude", "", "", None).is_err());
    assert!(enforce_agent_selection(&[], "claude", "legacy", "model", None).is_ok());
}

#[test]
fn same_engine_multiple_models_are_normalized_and_enforced_by_model() {
    let first = AgentSelection { agent: "antigravity".into(), provider_id: Some("default:antigravity".into()), model: Some("model-a".into()), reasoning_effort: Some("high".into()) };
    let second = AgentSelection { agent: "antigravity".into(), provider_id: Some("default:antigravity".into()), model: Some("model-b".into()), reasoning_effort: Some("low".into()) };
    let targets = normalize_agent_selections(vec![first.clone(), second.clone(), first.clone()]).unwrap();
    assert_eq!(targets, vec![first.clone(), second.clone()]);
    let ambiguous = enforce_agent_selection(&targets, "antigravity", "", "", None).err().unwrap();
    assert!(ambiguous.contains("多项派发配置") && ambiguous.contains("model-a") && ambiguous.contains("model-b"));
    assert_eq!(enforce_agent_selection(&targets, "antigravity", "", "model-a", None).unwrap(), ("default:antigravity".into(), "model-a".into(), Some("high".into())));
    assert!(enforce_agent_selection(&targets, "antigravity", "", "model-b", Some("high")).is_err());
    assert!(enforce_agent_selection(&targets, "antigravity", "", "model-c", None).is_err());
    assert!(enforce_agent_selection(&targets, "claude", "", "", None).is_err());
    assert_eq!(enforce_agent_selection(&[], "claude", "legacy", "model", None).unwrap(), ("legacy".into(), "model".into(), None));
}

#[test]
fn same_engine_multiple_models_merge_from_queue_as_union() {
    let f = Fixture::new("codex");
    let targets = [
        AgentSelection { agent: "claude".into(), provider_id: Some("claude:a".into()), model: Some("model-a".into()), reasoning_effort: None },
        AgentSelection { agent: "claude".into(), provider_id: Some("claude:b".into()), model: Some("model-b".into()), reasoning_effort: None },
    ];
    for (index, target) in targets.iter().enumerate() {
        let request = Uuid::new_v4().to_string();
        f.send(&format!("agent:claude/model-{} 审核", if index == 0 { "a" } else { "b" }), &request, false);
        f.cell.data.lock().unwrap().agent_selection_requests.insert(request, vec![target.clone()]);
    }
    flush_all_locked(&f.cell, false).unwrap();
    assert!(f.disk().pending_inputs.is_empty());
    assert_eq!(requested_agent_selections(&f.id(), OWNER).unwrap(), targets.to_vec());
}

#[test]
fn explicit_default_handoff_does_not_restore_an_old_models_selection() {
    let f = Fixture::new("claude");
    {
        let mut data = f.cell.data.lock().unwrap();
        data.status = "idle".into();
        data.provider_threads.insert("codex".into(), ProviderThreadState { thread_id: Some("saved-thread".into()), provider_id: Some("default:codex".into()), model: Some("removed-old-model".into()), last_seen_msg_count: 0 });
    }
    let legacy = TurnHandoffTarget { agent: "codex".into(), provider_id: None, model: None, use_default_selection: false };
    assert!(apply_turn_handoff(&f.id(), OWNER, &legacy).is_err());
    let configured = TurnHandoffTarget { use_default_selection: true, ..legacy };
    apply_turn_handoff(&f.id(), OWNER, &configured).unwrap();
    let data = f.cell.data.lock().unwrap();
    assert_eq!(data.provider, "codex");
    assert_eq!(data.provider_id.as_deref(), Some("default:codex"));
    assert_eq!(data.model, None);
    assert_eq!(data.thread_id.as_deref(), Some("saved-thread"));
}

#[test]
fn invalid_agent_selection_is_rejected_before_queue_or_revision_changes() {
    let f = Fixture::new("codex");
    let before = f.disk().revision;
    for selections in [
        vec![AgentSelection { agent: "unknown".into(), provider_id: None, model: None, reasoning_effort: None }],
        vec![AgentSelection { agent: "codex".into(), provider_id: Some("codex:deleted".into()), model: None, reasoning_effort: None }],
        vec![AgentSelection { agent: "codex".into(), provider_id: Some("default:codex".into()), model: Some("not-a-default-model".into()), reasoning_effort: None }],
    ] {
        let mut input = Fixture::input("agent:codex 审核", &Uuid::new_v4().to_string(), false);
        input.agent_selections = selections;
        assert!(send(&f.id(), OWNER, input).is_err());
        assert_eq!(f.disk().revision, before);
        assert!(f.disk().pending_inputs.is_empty());
        assert!(f.disk().agent_selection_requests.is_empty());
    }
}

#[test]
fn compatible_merged_queue_keeps_agent_selection_binding() {
    let f = Fixture::new("codex");
    for _ in 0..2 {
        let mut input = Fixture::input("agent:codex 审核", &Uuid::new_v4().to_string(), false);
        input.agent_selections = vec![AgentSelection { agent: "codex".into(), provider_id: Some("default:codex".into()), model: None, reasoning_effort: None }];
        send(&f.id(), OWNER, input).unwrap();
    }
    flush_all_locked(&f.cell, false).unwrap();
    assert!(f.disk().pending_inputs.is_empty());
    assert_eq!(requested_agent_selections(&f.id(), OWNER).unwrap()[0].provider_id.as_deref(), Some("default:codex"));
}

#[test]
fn request_retry_cannot_replace_accepted_agent_selection() {
    let f = Fixture::new("codex");
    let request = Uuid::new_v4().to_string();
    let mut input = Fixture::input("agent:codex 审核", &request, false);
    input.agent_selections = vec![AgentSelection { agent: "codex".into(), provider_id: Some("default:codex".into()), model: None, reasoning_effort: None }];
    send(&f.id(), OWNER, input).unwrap();
    let before = f.disk().revision;
    let mut retry = Fixture::input("agent:codex 审核", &request, false);
    retry.agent_selections = vec![AgentSelection { agent: "codex".into(), provider_id: Some("codex:deleted".into()), model: None, reasoning_effort: None }];
    send(&f.id(), OWNER, retry).unwrap();
    assert_eq!(f.disk().revision, before);
    assert_eq!(f.disk().agent_selection_requests[&request][0].provider_id.as_deref(), Some("default:codex"));
}
