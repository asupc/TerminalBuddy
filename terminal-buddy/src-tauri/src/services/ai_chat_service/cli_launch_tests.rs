use super::*;

struct LaunchFixture(PathBuf);
impl LaunchFixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("tb-native-cli-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn file(&self, name: &str, content: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, content).unwrap();
        path
    }
}
impl Drop for LaunchFixture {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

#[test]
fn native_cli_resolves_configured_name_without_substituting_provider_default() {
    let fixture = LaunchFixture::new();
    let name = if cfg!(windows) { "custom-cli.cmd" } else { "custom-cli" };
    let expected = fixture.file(name, "");
    assert_eq!(resolve_cli_path(Path::new("custom-cli"), &[fixture.0.clone()]), expected);
    assert_eq!(resolve_cli_path(&expected, &[]), expected);
    assert_eq!(resolve_cli_path(Path::new("missing-cli"), &[fixture.0.clone()]), PathBuf::from("missing-cli"));
}

#[cfg(windows)]
#[test]
fn native_cli_prefers_exe_and_resolves_extensionless_explicit_path() {
    let fixture = LaunchFixture::new();
    fixture.file("native.cmd", "");
    let exe = fixture.file("native.exe", "");
    assert_eq!(resolve_cli_path(Path::new("native"), &[fixture.0.clone()]), exe);
    assert_eq!(resolve_cli_path(&fixture.0.join("native"), &[]), exe);
}

#[cfg(windows)]
#[test]
fn native_cli_batch_launch_preserves_space_path_and_shell_sensitive_instructions() {
    let fixture = LaunchFixture::new();
    let shim = fixture.file("原生 cli.cmd", "@echo off\r\necho native-cli-started\r\n");
    let codex_arg = format!("developer_instructions={}", serde_json::to_string(
        crate::services::ai_orchestrator_mcp::TB_ORCHESTRATION_INSTRUCTIONS).unwrap());
    for args in [
        vec!["-c".to_owned(), codex_arg, "app-server".to_owned()],
        vec!["--append-system-prompt".to_owned(), claude_append_system_prompt_arg(false)],
        vec!["quoted=\"<missing-file> & echo unexpected\"".to_owned()],
    ] {
        let output = cli_command_for_path(&shim).args(&args).output().unwrap();
        assert!(output.status.success(), "CLI 启动失败：{}", decode_cli_stderr(&output.stderr));
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "native-cli-started");
        assert!(output.stderr.is_empty(), "{}", decode_cli_stderr(&output.stderr));
    }
}

#[test]
fn native_cli_stderr_preserves_utf8_across_read_boundaries() {
    let bytes = "AI 错误：系统找不到指定的文件。".as_bytes();
    let mut buffered = Vec::new();
    for chunk in bytes.chunks(2) {
        buffered.extend_from_slice(chunk);
        let _ = decode_cli_stderr(&buffered);
    }
    assert_eq!(decode_cli_stderr(&buffered), "AI 错误：系统找不到指定的文件。");
}

#[cfg(windows)]
#[test]
fn native_cli_stderr_decodes_windows_gbk() {
    let message = "系统找不到指定的文件。";
    let (bytes, _, had_errors) = encoding_rs::GBK.encode(message);
    assert!(!had_errors);
    assert_eq!(decode_cli_stderr(&bytes), message);
}

/// 子进程夹具只回显合成参数和 stdin，不启动真实 CLI、不调用模型。
#[test]
fn native_cli_probe_child() {
    let Some(report) = std::env::var_os("TB_NATIVE_CLI_PROBE_REPORT") else { return; };
    let args: Vec<String> = std::env::args().skip_while(|arg| arg != "__tb_native_probe__").skip(1).collect();
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).unwrap();
    fs::write(report, serde_json::to_vec(&json!({"args": args, "stdin": input})).unwrap()).unwrap();
}

#[cfg(windows)]
#[test]
fn native_cli_batch_roundtrips_argument_matrix_and_rich_message_stdin() {
    let fixture = LaunchFixture::new();
    let executable = std::env::current_exe().unwrap();
    let shim = fixture.file("原生 cli %PATH% !PATH! (test)&.cmd", &format!("@echo off\r\n\"{}\" %*\r\n", executable.display()));
    let input = "1. /goal 使用 /code-skeleton 与 $token-audit\n2. @src/中文 文件.ts:23\nagent:codex/model @claude\n> 引用\n```ts\nconst x = '<>&|^%!';\n```\n图片 😀 和制表符\t保留\n";
    let args = vec![
        "", "普通中文 😀", "space path\\file.ts", "quoted=\"double\" and 'single'", "agent:<engine> mode=\"async\"",
        "& echo unexpected", "| echo unexpected", "<missing-file>", "(group)", "caret^value", "%PATH%", "!PATH!", "tail\\", "a=b;c,d:@#?*[]{}", "\t制表符",
    ];
    for path in [&executable, &shim] {
        let report = fixture.0.join("report.json");
        let mut command = cli_command_for_path(path);
        command.env("TB_NATIVE_CLI_PROBE_REPORT", &report)
            .args(["--exact", "services::ai_chat_service::cli_launch_tests::native_cli_probe_child", "--nocapture", "--", "__tb_native_probe__"])
            .args(&args);
        let mut child = command.spawn().unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success(), "{}", decode_cli_stderr(&output.stderr));
        let value: Value = serde_json::from_slice(&fs::read(&report).unwrap()).unwrap();
        assert_eq!(value["args"], json!(args), "{} 的 argv 被改变", path.display());
        assert_eq!(value["stdin"], input, "{} 的消息被改变", path.display());
        fs::remove_file(report).unwrap();
    }
}

#[test]
fn native_cli_stderr_cap_preserves_utf8_character_boundaries() {
    let text = "系统错误😀".repeat(CLI_STDERR_CAP);
    let mut bytes = Vec::new();
    for chunk in text.as_bytes().chunks(2048) { append_cli_stderr(&mut bytes, chunk); }
    assert!(bytes.len() <= CLI_STDERR_CAP);
    let decoded = decode_cli_stderr(&bytes);
    assert!(!decoded.contains('\u{fffd}'));
    assert!(text.ends_with(&decoded));
}

#[cfg(windows)]
#[test]
fn native_cli_stderr_cap_preserves_gbk_character_boundaries() {
    let text = "系统找不到指定的文件。".repeat(CLI_STDERR_CAP);
    let (encoded, _, _) = encoding_rs::GBK.encode(&text);
    let mut bytes = Vec::new();
    for chunk in encoded.chunks(2047) { append_cli_stderr(&mut bytes, chunk); }
    assert!(bytes.len() <= CLI_STDERR_CAP);
    let decoded = decode_cli_stderr(&bytes);
    assert!(!decoded.contains('\u{fffd}'));
    assert!(text.ends_with(&decoded));
}

#[cfg(windows)]
#[test]
fn native_cli_batch_path_character_matrix() {
    let fixture = LaunchFixture::new();
    for name in ["native.cmd", "原生 😀.cmd", "space path.cmd", "cli & (test).bat", "cli %PATH% !PATH!.CMD"] {
        let shim = fixture.file(name, "@echo off\r\necho native-cli-started\r\n");
        let output = cli_command_for_path(&shim).arg("<engine> & quoted=\"async\"").output().unwrap();
        assert!(output.status.success(), "{name}: {}", decode_cli_stderr(&output.stderr));
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "native-cli-started", "{name}");
    }
}

#[test]
fn native_cli_claude_message_json_preserves_content_as_one_protocol_line() {
    let long = "多行 /goal @src/a.ts 😀 <>&|^%!\n".repeat(10_000);
    for text in ["", "1. /goal 使用 $token-audit\n2. @src/中文 文件.ts\nagent:codex/model", "quote=\"value\"\r\n\t\0\u{1b}", &long] {
        let mut bytes = Vec::new();
        write_claude_user(&mut bytes, "test-session", text, &[]).unwrap();
        assert_eq!(bytes.iter().filter(|&&byte| byte == b'\n').count(), 1);
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["message"]["content"], text);
        assert_eq!(value["session_id"], "test-session");
    }
}
