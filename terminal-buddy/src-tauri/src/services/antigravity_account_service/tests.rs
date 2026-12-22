use super::*;
use serde_json::json;

fn sample_jwt(email: &str, name: &str, sub: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(
        json!({
            "email": email,
            "name": name,
            "sub": sub,
            "picture": "https://example.com/avatar.png"
        })
        .to_string(),
    );
    format!("{header}.{payload}.sig")
}

#[test]
fn decodes_jwt_identity_without_network_calls() {
    let jwt = sample_jwt("alice@example.com", "Alice", "sub-123");
    let id = decode_jwt_identity(&jwt).expect("should decode jwt");
    assert_eq!(id.email, "alice@example.com");
    assert_eq!(id.name, "Alice");
    assert_eq!(id.subject, "sub-123");
    assert_eq!(id.picture, "https://example.com/avatar.png");
}

#[test]
fn normalizes_camel_case_json_and_nested_token_objects() {
    let obj = normalize_token_input(
        r#"{"token":{"access_token":"ya29.nested","refresh_token":"1//nested"}}"#,
        None,
        None,
    )
    .unwrap();
    let val = Value::Object(obj);
    assert_eq!(
        find_string_recursive(&val, &["access_token"]).as_deref(),
        Some("ya29.nested")
    );
    assert_eq!(
        find_string_recursive(&val, &["refresh_token"]).as_deref(),
        Some("1//nested")
    );
}

#[test]
fn extracts_google_oauth_url_from_cli_output() {
    let line = "Please open: https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid";
    assert_eq!(
        extract_oauth_url(line).as_deref(),
        Some("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid")
    );
}

#[test]
fn materializes_isolated_profile_dir_for_both_acp_and_cli() {
    let dir = std::env::temp_dir().join(format!("tb-agy-test-{}", Uuid::new_v4()));
    let token = r#"{"access_token":"ya29.secret","refresh_token":"1//ref"}"#;
    materialize_profile_dir(&dir, token, Some(r#"{"email":"a@b.com"}"#)).unwrap();
    assert_eq!(
        fs::read_to_string(dir.join("antigravity-acp/antigravity-oauth-token")).unwrap(),
        token
    );
    assert_eq!(
        fs::read_to_string(dir.join("antigravity-cli/antigravity-oauth-token")).unwrap(),
        token
    );
    assert!(dir.join("antigravity-acp/cache/antigravity-keyring-unavailable").is_file());
    assert!(dir.join("antigravity-cli/cache/antigravity-keyring-unavailable").is_file());
    assert!(dir.join("antigravity-acp/cache/acp-auth-state.json").is_file());
    assert!(dir.join(".gemini/antigravity-cli/antigravity-oauth-token").is_file());
    assert!(dir.join(".gemini/antigravity-cli/cache/antigravity-keyring-unavailable").is_file());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn syncs_default_agy_settings_without_leaking_credentials() {
    let base = std::env::temp_dir().join(format!("tb-agy-cfg-{}", Uuid::new_v4()));
    let src_gemini = base.join("src_home/.gemini");
    let profile = base.join("profile_a");
    fs::create_dir_all(src_gemini.join("antigravity-cli")).unwrap();
    fs::create_dir_all(src_gemini.join("config")).unwrap();
    fs::write(
        src_gemini.join("antigravity-cli/settings.json"),
        r#"{"renderingMode":"altscreen"}"#,
    )
    .unwrap();
    fs::write(src_gemini.join("config/mcp_config.json"), r#"{"mcpServers":{}}"#).unwrap();
    fs::write(
        src_gemini.join("antigravity-cli/antigravity-oauth-token"),
        r#"{"access_token":"SHOULD_NOT_COPY"}"#,
    )
    .unwrap();

    materialize_profile_dir(&profile, r#"{"access_token":"ACCOUNT_A"}"#, None).unwrap();
    sync_default_agy_user_configs(&src_gemini, &profile);

    assert_eq!(
        serde_json::from_str::<serde_json::Value>(
            &fs::read_to_string(profile.join(".gemini/antigravity-cli/settings.json")).unwrap()
        ).unwrap()["renderingMode"],
        "altscreen"
    );
    assert_eq!(
        fs::read_to_string(profile.join(".gemini/config/mcp_config.json")).unwrap(),
        r#"{"mcpServers":{}}"#
    );
    // 账号凭据必须保持隔离，不能被默认目录覆盖
    assert_eq!(
        fs::read_to_string(profile.join(".gemini/antigravity-cli/antigravity-oauth-token")).unwrap(),
        r#"{"access_token":"ACCOUNT_A"}"#
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn sync_default_agy_user_configs_preserves_profile_trusted_workspaces() {
    let base = std::env::temp_dir().join(format!("tb-agy-trust-{}", Uuid::new_v4()));
    let src_gemini = base.join("src_home/.gemini");
    let profile = base.join("profile_a");
    fs::create_dir_all(src_gemini.join("antigravity-cli")).unwrap();
    fs::create_dir_all(profile.join(".gemini/antigravity-cli")).unwrap();
    fs::write(
        src_gemini.join("antigravity-cli/settings.json"),
        r#"{"renderingMode":"altscreen","trustedWorkspaces":["C:\\host-project"]}"#,
    )
    .unwrap();
    fs::write(
        profile.join(".gemini/antigravity-cli/settings.json"),
        r#"{"renderingMode":"inline","trustedWorkspaces":["C:\\isolated-project","C:\\host-project"]}"#,
    )
    .unwrap();

    sync_default_agy_user_configs(&src_gemini, &profile);

    let merged: Value = serde_json::from_str(
        &fs::read_to_string(profile.join(".gemini/antigravity-cli/settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(merged["renderingMode"], "altscreen");
    assert_eq!(
        merged["trustedWorkspaces"],
        serde_json::json!(["C:\\host-project", "C:\\isolated-project"])
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn ensure_trusted_workspace_adds_normalized_path_idempotently() {
    let base = std::env::temp_dir().join(format!("tb-agy-ensure-{}", Uuid::new_v4()));
    let profile = base.join("profile_a");
    fs::create_dir_all(profile.join(".gemini/antigravity-cli")).unwrap();
    fs::write(
        profile.join(".gemini/antigravity-cli/settings.json"),
        r#"{"renderingMode":"altscreen"}"#,
    )
    .unwrap();

    ensure_trusted_workspace(&profile, r"C:\work\repo\");
    ensure_trusted_workspace(&profile, r"C:\work\repo");

    let parsed: Value = serde_json::from_str(
        &fs::read_to_string(profile.join(".gemini/antigravity-cli/settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(parsed["renderingMode"], "altscreen");
    assert_eq!(
        parsed["trustedWorkspaces"],
        serde_json::json!([r"C:\work\repo"])
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn parses_gemini_quota_from_json_and_text() {
    let json_sample = r#"{"groups":[{"displayName":"Gemini Models","buckets":[{"displayName":"5h","remainingFraction":0.82,"resetTime":"2026-11-25T12:00:00Z"},{"displayName":"Weekly","remainingFraction":0.64}]},{"displayName":"Claude","buckets":[{"displayName":"5h","remainingFraction":0.10}]}]}"#;
    let parsed = parse_gemini_quota_output(Some("acc-1".into()), json_sample);
    assert_eq!(parsed.gemini_percent, Some(64));
    assert_eq!(parsed.gemini_windows.len(), 2);
    assert_eq!(parsed.gemini_windows[0].kind, "session_5h");
    assert_eq!(parsed.gemini_windows[1].kind, "weekly");

    // 真实 agy -p /usage --output-format json 返回的 snake_case 结构（weekly 在前、5h 在后，且含 Argon 独立组）
    let real_agy_json = concat!(
        "\x1b[33mNotice: checking quota\x1b[0m\n",
        r#"{
  "command": {
"name": "usage",
"data": {
  "groups": [
    {
      "name": "Gemini 4 Argon",
      "buckets": [{"id": "gemini-argon-wtu-weekly", "window": "weekly", "remaining_fraction": 0.12, "reset_time": "2026-12-01T00:00:00Z"}]
    },
    {
      "name": "Gemini Models",
      "buckets": [
        {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.567, "reset_time": "2026-11-29T08:00:00Z"},
        {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.954, "reset_time": "2026-11-25T14:30:00Z"}
      ]
    },
    {
      "name": "Claude and GPT models",
      "buckets": [{"id": "3p-5h", "window": "5h", "remaining_fraction": 0.10}]
    }
  ]
}
  }
}"#
    );
    let parsed_real = parse_gemini_quota_output(Some("acc-2".into()), real_agy_json);
    assert_eq!(parsed_real.gemini_percent, Some(57));
    assert_eq!(parsed_real.gemini_windows.len(), 2);
    assert_eq!(parsed_real.gemini_windows[0].kind, "session_5h");
    assert_eq!(parsed_real.gemini_windows[0].remaining_percent, Some(95));
    assert_eq!(parsed_real.gemini_windows[0].reset_text.as_deref(), Some("2026-11-25T14:30:00Z"));
    assert_eq!(parsed_real.gemini_windows[1].kind, "weekly");
    assert_eq!(parsed_real.gemini_windows[1].remaining_percent, Some(57));
    assert_eq!(parsed_real.gemini_windows[1].reset_text.as_deref(), Some("2026-11-29T08:00:00Z"));

    // 嵌套 remaining.remainingFraction 结构
    let nested_json = r#"{"response":{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-5h","displayName":"Five Hour Limit Remaining","remaining":{"remainingFraction":0.72},"description":"Resets in 1h 20m"},{"bucketId":"gemini-weekly","displayName":"Weekly Limit Remaining","remaining":{"remainingFraction":0.40},"description":"Resets in 3d 2h"}]}]}}"#;
    let parsed_nested = parse_gemini_quota_output(None, nested_json);
    assert_eq!(parsed_nested.gemini_windows.len(), 2);
    assert_eq!(parsed_nested.gemini_windows[0].remaining_percent, Some(72));
    assert_eq!(parsed_nested.gemini_windows[0].reset_text.as_deref(), Some("Resets in 1h 20m"));
    assert_eq!(parsed_nested.gemini_windows[1].remaining_percent, Some(40));
    assert_eq!(parsed_nested.gemini_windows[1].reset_text.as_deref(), Some("Resets in 3d 2h"));

    let text_sample = "Gemini 5h: 75% remaining
Gemini Weekly: 90% remaining
Claude 5h: 20%";
    let parsed_text = parse_gemini_quota_output(None, text_sample);
    assert_eq!(parsed_text.gemini_percent, Some(75));
    assert_eq!(parsed_text.gemini_windows.len(), 2);
}

#[test]
fn format_isolated_cli_command_contains_gemini_home_and_no_secrets() {
    let cmd = format_isolated_cli_command("/tmp/profile-a", "agy --dangerously-skip-permissions");
    assert!(cmd.contains("GEMINI_HOME"));
    assert!(cmd.contains("/tmp/profile-a"));
    assert!(cmd.contains("AGY_ACP_FORCE_FILE_STORAGE"));
    assert!(cmd.contains("agy --dangerously-skip-permissions"));
}
