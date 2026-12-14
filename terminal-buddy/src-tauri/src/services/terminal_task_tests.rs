use super::*;

#[test]
fn identifies_codex_commands_without_touching_shell_fragments() {
    assert!(codex_executable_end("codex resume x").is_some());
    assert!(codex_executable_end("echo codex").is_none());
}

#[test]
fn identifies_agy_commands_and_extracts_launch_hints() {
    assert!(agy_executable_end("echo agy").is_none());
    assert!(agy_executable_end("agy --dangerously-skip-permissions").is_some());
    assert!(agy_executable_end("& 'C:\\Program Files\\agy.cmd' --help").is_some());
    let ps_isolated = "$env:USERPROFILE='C:\\Users\\Admin\\profile-1'; $env:HOME='C:\\Users\\Admin\\profile-1'; $env:GEMINI_HOME='C:\\Users\\Admin\\profile-1\\.gemini'; $env:AGY_ACP_FORCE_FILE_STORAGE='1'; agy --dangerously-skip-permissions --conversation abc-123";
    assert!(agy_executable_end(ps_isolated).is_some());
    assert_eq!(
        resolve_antigravity_root_from_command(ps_isolated),
        Some(PathBuf::from("C:\\Users\\Admin\\profile-1\\.gemini").join("antigravity-cli"))
    );
    let posix_isolated = "HOME='/tmp/profile-1' GEMINI_HOME='/tmp/profile-1/.gemini' AGY_ACP_FORCE_FILE_STORAGE='1' agy --dangerously-skip-permissions";
    assert!(agy_executable_end(posix_isolated).is_some());
    assert_eq!(
        resolve_antigravity_root_from_command(posix_isolated),
        Some(PathBuf::from("/tmp/profile-1/.gemini").join("antigravity-cli"))
    );

    let conv_id = uuid::Uuid::new_v4().to_string();
    let terminal_id = format!("agy-launch-test-{}", uuid::Uuid::new_v4());
    prepare_launch(
        &terminal_id,
        "powershell",
        None,
        &[],
        vec![format!(
            "agy --dangerously-skip-permissions --model gemini-3.1-pro-high --effort HIGH --conversation {conv_id}"
        )],
    );
    let hints = launch_hints(&terminal_id).expect("应记录 launch_hints");
    let binding = current_binding(&terminal_id).expect("应立即绑定 conversation");
    let providers = current_providers(&[terminal_id.clone()]);
    forget_terminal(&terminal_id);

    assert_eq!(hints.provider.as_deref(), Some("antigravity"));
    assert_eq!(hints.model.as_deref(), Some("gemini-3.1-pro-high"));
    assert_eq!(hints.effort.as_deref(), Some("high"));
    assert_eq!(binding, ("antigravity".to_string(), conv_id));
    assert_eq!(providers.get(&terminal_id).map(String::as_str), Some("antigravity"));
}

#[test]
fn locates_antigravity_transcript_preferring_full() {
    let root = std::env::temp_dir().join(format!("tb-agy-loc-{}", uuid::Uuid::new_v4()));
    let conv_id = uuid::Uuid::new_v4().to_string();
    let logs = root.join("brain").join(&conv_id).join(".system_generated").join("logs");
    fs::create_dir_all(&logs).expect("创建临时 logs 目录");
    let fallback = logs.join("transcript.jsonl");
    let full = logs.join("transcript_full.jsonl");
    fs::write(&fallback, "{}\n").expect("写入 transcript.jsonl");
    assert_eq!(find_transcript(&root, "antigravity", &conv_id), Some(fallback));
    fs::write(&full, "{}\n").expect("写入 transcript_full.jsonl");
    assert_eq!(find_transcript(&root, "antigravity", &conv_id), Some(full));
    let _ = fs::remove_dir_all(&root);
}
