use super::*;

fn output(text: &str, success: bool) -> Output {
    #[cfg(unix)]
    use std::os::unix::process::ExitStatusExt;
    #[cfg(windows)]
    use std::os::windows::process::ExitStatusExt;
    Output {
        status: std::process::ExitStatus::from_raw(if success { 0 } else { 1 }),
        stdout: text.as_bytes().to_vec(),
        stderr: Vec::new(),
    }
}

#[test]
fn only_accepts_a_successful_claude_version() {
    assert_eq!(version_from_output(CliTool::Claude, &output("2.1.299 (Claude Code)\n", true)).as_deref(), Some("2.1.299"));
    assert!(version_from_output(CliTool::Claude, &output("2.1.299 (Claude Code)\n", false)).is_none());
    assert!(version_from_output(CliTool::Claude, &output("claude: command not found\n", true)).is_none());
}

#[test]
fn only_accepts_a_successful_codex_version() {
    for version in ["0.116.0", "0.116.0-alpha.1"] {
        let text = format!("codex-cli {version}\n");
        assert_eq!(version_from_output(CliTool::Codex, &output(&text, true)).as_deref(), Some(version));
        assert!(version_from_output(CliTool::Codex, &output(&text, false)).is_none());
    }
    for text in ["codex: command not found", "2.1.299 (Claude Code)", "codex-cli", "codex-cli 0.116", "codex-cli unknown", "codex-cli 0.116.0 extra"] {
        assert!(version_from_output(CliTool::Codex, &output(text, true)).is_none(), "{text}");
    }
}

#[test]
fn only_accepts_a_successful_antigravity_version() {
    for (raw, expected) in [
        ("1.5.10\n", Some("1.5.10")),
        ("v1.5.13\n", Some("1.5.13")),
        ("agy 1.5.10\n", Some("1.5.10")),
        ("antigravity 1.5.10-rc.1\n", Some("1.5.10-rc.1")),
        ("1.5.10 extra\n", None),
        ("agy: command not found\n", None),
    ] {
        assert_eq!(version_from_output(CliTool::Antigravity, &output(raw, true)).as_deref(), expected, "{raw}");
        assert!(version_from_output(CliTool::Antigravity, &output(raw, false)).is_none());
    }
}

#[test]
fn cli_installations_have_independent_locks() {
    let _claude = installation(CliTool::Claude).lock().unwrap();
    assert!(installation(CliTool::Codex).try_lock().is_ok());
    assert!(installation(CliTool::Antigravity).try_lock().is_ok());
}

#[test]
fn windows_detection_covers_native_and_shim_entrypoints() {
    assert_eq!(
        executable_names("claude", true),
        vec!["claude.exe", "claude.cmd", "claude.bat", "claude.ps1", "claude"]
    );
    assert_eq!(executable_names("codex", false), vec!["codex"]);
}

#[cfg(unix)]
#[test]
fn detection_checks_executable_output_and_falls_back_to_other_paths() {
    use std::os::unix::fs::PermissionsExt;
    let dir = InstallDirectory(std::env::temp_dir().join(format!("cli-detection-test-{}", uuid::Uuid::new_v4())));
    fs::create_dir(&dir.0).unwrap();
    let broken = dir.0.join("broken-codex");
    let working = dir.0.join("codex");
    for (path, script) in [
        (&broken, "#!/bin/sh\nprintf 'codex-cli 0.116.0\\n'\nexit 1\n"),
        (&working, "#!/bin/sh\n[ \"$1\" = '--version' ] || exit 1\nprintf 'codex-cli 0.116.0\\n'\n"),
    ] {
        fs::write(path, script).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    assert!(detect_candidates(CliTool::Codex, vec![broken.clone()]).is_none());
    assert_eq!(detect_candidates(CliTool::Codex, vec![dir.0.join("missing"), broken, working]).as_deref(), Some("0.116.0"));
}

#[cfg(unix)]
#[test]
fn installer_failure_includes_the_tool_and_log() {
    let dir = InstallDirectory(std::env::temp_dir().join(format!("cli-log-test-{}", uuid::Uuid::new_v4())));
    fs::create_dir(&dir.0).unwrap();
    crate::services::PathService::set_test_data_dir(Some(dir.0.join("data")));
    let error = run_logged(CliTool::Codex.name(), Command::new("sh").args(["-c", "printf 'download failed'; exit 1"]), &dir.0.join("install.log"), Duration::from_secs(5)).unwrap_err();
    assert!(error.contains("Codex CLI 安装失败"));
    assert!(error.contains("download failed"));
    // 失败日志必须转存到数据目录，临时目录删除后仍可排查。
    assert!(error.contains("完整日志"));
    assert!(dir.0.join("data/logs/agent-codex-cli-install.log").is_file());
}

#[test]
fn install_logs_survive_powershell_encodings() {
    let utf16: Vec<u8> = [0xFF, 0xFE].into_iter()
        .chain("安装失败：网络不可用".encode_utf16().flat_map(|unit| unit.to_le_bytes()))
        .collect();
    assert_eq!(decode_log(&utf16), "安装失败：网络不可用");
    // 中文 Windows 上 PowerShell 重定向输出通常是 GBK。
    assert_eq!(decode_log(&[0xB0, 0xB2, 0xD7, 0xB0, 0xCA, 0xA7, 0xB0, 0xDC]), "安装失败");
    assert_eq!(decode_log(b"plain ascii\r\n"), "plain ascii");
    let utf16_no_bom: Vec<u8> = "install.ps1".encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect();
    assert_eq!(decode_log(&utf16_no_bom), "install.ps1");
}

#[test]
fn a_stuck_process_is_terminated() {
    #[cfg(unix)]
    {
        let mut command = Command::new("sh");
        prepare_command(&mut command);
        let mut child = command.args(["-c", "sleep 30"]).spawn().unwrap();
        let mut tree = ProcessTree::attach(&child);
        assert!(wait_for_child(&mut child, &mut tree, Duration::from_millis(50)).is_err());
        assert!(child.try_wait().unwrap().is_some());
    }
}

fn available_update(version: &str) -> CliUpdate {
    CliUpdate {
        latest_version: Some(version.into()),
        state: crate::services::cli_update_service::CliUpdateState::Available,
        message: None,
    }
}

#[test]
fn update_requires_a_checked_version_newer_than_the_actual_installation() {
    let update = available_update("0.163.0");
    assert_eq!(update_target(Some("0.162.0"), Some(&update)).unwrap(), "0.163.0");
    assert!(matches!(update_target(None, Some(&update)), Err(AgentCliError::Failure(_))));
    assert!(matches!(update_target(Some("0.162.0"), None), Err(AgentCliError::Conflict(_))));
    for current in ["0.163.0", "0.164.0-alpha.1", "0.162.0+dev.1"] {
        assert!(matches!(update_target(Some(current), Some(&update)), Err(AgentCliError::Conflict(_))), "{current}");
    }
}

#[test]
fn an_unchanged_or_missing_version_cannot_be_reported_as_a_successful_update() {
    assert!(validate_installed_version(CliTool::Codex, None, Some("0.163.0")).is_err());
    let error = validate_installed_version(CliTool::Codex, Some("0.162.0".into()), Some("0.163.0")).unwrap_err();
    assert!(error.contains("0.162.0"));
    assert!(error.contains("0.163.0"));
    for version in ["0.163.0", "0.164.0"] {
        assert_eq!(validate_installed_version(CliTool::Codex, Some(version.into()), Some("0.163.0")).unwrap(), version);
    }
}

#[test]
fn update_status_preserves_the_previous_version_and_reports_the_verified_result() {
    use crate::services::cli_update_service::CliUpdateState;
    let running = status_from_snapshot(Some(Operation::Update), Some("0.162.0".into()), None, Some(available_update("0.163.0")), None);
    assert_eq!(running.status, "updating");
    assert_eq!(running.version.as_deref(), Some("0.162.0"));
    let done = status_from_snapshot(None, Some("0.163.0".into()), None, Some(available_update("0.163.0")), Some("0.163.0".into()));
    assert_eq!(done.status, "installed");
    assert_eq!(done.updated_version.as_deref(), Some("0.163.0"));
    assert_eq!(done.update.unwrap().state, CliUpdateState::UpToDate);
}

#[test]
fn failed_updates_keep_the_working_version_and_expose_the_error_for_retry() {
    use crate::services::cli_update_service::CliUpdateState;
    let failed = status_from_snapshot(None, Some("0.162.0".into()), Some("更新失败：下载失败".into()), Some(available_update("0.163.0")), None);
    assert_eq!(failed.status, "installed");
    assert_eq!(failed.version.as_deref(), Some("0.162.0"));
    assert_eq!(failed.message.as_deref(), Some("更新失败：下载失败"));
    assert_eq!(failed.update.unwrap().state, CliUpdateState::Available);
    assert!(failed.updated_version.is_none());
}

#[test]
fn update_pins_the_checked_version_into_the_npm_package() {
    assert_eq!(npm_package(CliTool::Codex, Some("0.163.0")).unwrap(), "@openai/codex@0.163.0");
    assert_eq!(npm_package(CliTool::Codex, None).unwrap(), "@openai/codex");
    assert_eq!(npm_package(CliTool::Claude, Some("2.1.0")).unwrap(), "@anthropic-ai/claude-code@2.1.0");
    assert!(npm_package(CliTool::Antigravity, None).is_err());
}

#[test]
fn parses_sha512_from_certutil_and_unix_outputs() {
    let digest = "17fc486d3b71d5af770bace6812e56aa33b62e293b405f59afb13338e02cb4c86ba8d8c5e8b74d2503ad5a5ce6a2dc6871572763ed59c6ec116571d94cc3e981";
    let certutil_out = format!("SHA512 的 C:\\agy.exe 哈希:\n{}\nCertUtil: -hashfile 命令成功完成。\n", digest.to_ascii_uppercase());
    assert_eq!(parse_sha512_from_certutil(&certutil_out).as_deref(), Some(digest));

    let unix_out = format!("{digest}  /tmp/agy.tar.gz\n");
    assert_eq!(parse_sha512_from_unix_output(&unix_out).as_deref(), Some(digest));
    assert!(parse_sha512_from_certutil("no valid hash here").is_none());
    assert!(parse_sha512_from_unix_output("short  /tmp/agy").is_none());
}
