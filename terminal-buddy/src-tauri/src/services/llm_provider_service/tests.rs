use super::*;
use crate::models::llm_provider::LlmModelConfig;
use crate::services::PathService;

fn test_provider() -> LlmProvider {
    LlmProvider {
        id: "provider-1".to_string(),
        name: "测试供应商".to_string(),
        base_url: "https://ai.example.com/v1".to_string(),
        auth_type: "ANTHROPIC_AUTH_TOKEN".to_string(),
        api_key: String::new(),
        is_default: true,
        default_effort_level: "high".to_string(),
        default_model: String::new(),
        models_url: String::new(),
        enabled_models: vec![LlmModelConfig {
            id: "claude-opus-9".to_string(),
            enabled: true,
            context_window: 200000,
            effort_level: "xhigh".to_string(),
            max_output_tokens: 0,
        }],
        sort_index: 0,
        created_at: "2026-10-15T00:00:00Z".to_string(),
        updated_at: "2026-10-15T00:00:00Z".to_string(),
    }
}

fn with_test_data_dir(test: impl FnOnce()) {
    let directory = std::env::temp_dir().join(format!("llm-provider-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&directory).unwrap();
    PathService::set_test_data_dir(Some(directory.clone()));
    test();
    PathService::set_test_data_dir(None);
    let _ = fs::remove_dir_all(&directory);
}

#[test]
fn api_root_strips_trailing_v1_and_slashes() {
    assert_eq!(api_root("https://ai.example.com/v1"), "https://ai.example.com");
    assert_eq!(api_root("https://ai.example.com/v1/"), "https://ai.example.com");
    assert_eq!(api_root("https://ai.example.com"), "https://ai.example.com");
    assert_eq!(api_root("https://ai.example.com/anthropic"), "https://ai.example.com/anthropic");
    assert_eq!(api_root("https://ai.example.com/v1/v1"), "https://ai.example.com/v1");
}

#[test]
fn temp_settings_inject_managed_hooks() {        let provider = test_provider();
    for level in ["low", "high", "xhigh", "max"] {
        let settings = build_temp_settings(&provider, "secret", "claude-opus-9", 200000, 0, level);
        // hooks 随临时文件下发（与 managed_hooks_object 完全一致），不再依赖用户级安装
        assert_eq!(
            settings["hooks"],
            crate::services::claude_hook_settings::managed_hooks_object(),
            "level={} hooks 注入不符",
            level
        );
        // env 写的是 API 根地址：claude 会自行拼 `${base}/v1/messages`
        assert_eq!(settings["env"]["ANTHROPIC_BASE_URL"], "https://ai.example.com");
        assert_eq!(settings["env"]["ANTHROPIC_AUTH_TOKEN"], "secret");
        assert_eq!(settings["model"], "claude-opus-9");
    }
}

#[test]
fn temp_settings_max_level_uses_env_channel_only() {
    let provider = test_provider();
    let settings = build_temp_settings(&provider, "secret", "claude-opus-9", 200000, 0, "max");
    assert!(settings.get("effortLevel").is_none());
    assert!(settings.get("modelSettings").is_none());
    assert_eq!(settings["env"]["CLAUDE_CODE_EFFORT_LEVEL"], "max");
    let settings = build_temp_settings(&provider, "secret", "claude-opus-9", 200000, 0, "xhigh");
    assert_eq!(settings["effortLevel"], "xhigh");
    assert_eq!(settings["modelSettings"]["claude-opus-9"]["effortLevel"], "xhigh");
    // 非 max 档也必须写 env 键，压制用户级 settings.json 残留的同名值
    assert_eq!(settings["env"]["CLAUDE_CODE_EFFORT_LEVEL"], "xhigh");
}

#[test]
fn temp_settings_context_window_env_pairing() {
    let provider = test_provider();
    // 未配置窗口：写兜底开关关闭未知模型窗口强制，不写窗口覆盖。
    let settings = build_temp_settings(&provider, "secret", "claude-opus-9", 0, 0, "high");
    assert!(settings["env"].get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").is_none());
    assert_eq!(
        settings["env"]["CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"],
        "1"
    );
    // 配置了窗口：写真实窗口，不写兜底开关（两键互斥）。
    let settings = build_temp_settings(&provider, "secret", "claude-opus-9", 200000, 32000, "high");
    assert_eq!(settings["env"]["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "200000");
    assert!(settings["env"]
        .get("CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT")
        .is_none());
    assert_eq!(settings["env"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "32000");
}

#[test]
fn temp_settings_uses_configured_auth_key() {
    let mut provider = test_provider();
    provider.auth_type = "ANTHROPIC_API_KEY".to_string();
    let settings = build_temp_settings(&provider, "secret", "claude-opus-9", 0, 0, "high");
    assert_eq!(settings["env"]["ANTHROPIC_API_KEY"], "secret");
    assert!(settings["env"].get("ANTHROPIC_AUTH_TOKEN").is_none());
}

#[test]
fn temp_settings_pins_tier_and_subagent_models_to_selection() {
    let provider = test_provider();
    let settings = build_temp_settings(&provider, "secret", "glm-4.7", 0, 0, "high");
    // 档位映射与子代理全部锚定所选模型：残留的同名值会穿透未写键。
    for key in [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
    ] {
        assert_eq!(settings["env"][key], "glm-4.7", "键 {} 未锚定所选模型", key);
    }
}

#[test]
fn default_settings_patch_switches_provider_and_cleans_conflicts() {
    let mut provider = test_provider();
    provider.default_model = "claude-opus-9".to_string();
    let patch = build_default_settings_patch(&provider, "secret").unwrap();
    // Hooks 归安装器管理，不能随供应商写入用户级配置。
    assert!(patch.get("hooks").is_none());
    assert_eq!(patch["model"], "claude-opus-9");
    assert_eq!(patch["env"]["ANTHROPIC_BASE_URL"], "https://ai.example.com");
    assert_eq!(patch["env"]["ANTHROPIC_AUTH_TOKEN"], "secret");
    // 另一种认证方式与废弃模型键显式删除，避免旧供应商残留。
    assert_eq!(patch["env"]["ANTHROPIC_API_KEY"], Value::Null);
    assert_eq!(patch["env"]["ANTHROPIC_SMALL_FAST_MODEL"], Value::Null);
    assert_eq!(patch["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"], Value::Null);
    assert_eq!(patch["env"]["ANTHROPIC_MODEL"], "claude-opus-9");
    assert_eq!(patch["env"]["CLAUDE_CODE_USE_BEDROCK"], "0");
    // 模型档位 xhigh 与真实上下文窗口都写入默认配置。
    assert_eq!(patch["effortLevel"], "xhigh");
    assert_eq!(patch["env"]["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "200000");
    assert_eq!(
        patch["env"]["CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"],
        Value::Null
    );
    // 默认模型为空或不在启用列表时拒绝生成补丁。
    provider.default_model = String::new();
    assert!(build_default_settings_patch(&provider, "secret").is_err());
    provider.default_model = "missing".to_string();
    assert!(build_default_settings_patch(&provider, "secret").is_err());
}

#[test]
fn default_settings_patch_max_level_clears_file_effort_fields() {
    let mut provider = test_provider();
    provider.default_model = "claude-opus-9".to_string();
    provider.enabled_models[0].effort_level = "max".to_string();
    let patch = build_default_settings_patch(&provider, "secret").unwrap();
    // max 只经 env 通道生效，旧的文件档位字段要删掉。
    assert_eq!(patch["effortLevel"], Value::Null);
    assert_eq!(patch["modelSettings"], Value::Null);
    assert_eq!(patch["env"]["CLAUDE_CODE_EFFORT_LEVEL"], "max");
}

#[test]
fn parse_claude_ref_extracts_ids_and_suffix() {
    let (provider_id, model_id, end) =
        parse_claude_ref("__TB_CLAUDE_REF__:p1:claude-opus-9 --resume abc").unwrap();
    assert_eq!(provider_id, "p1");
    assert_eq!(model_id, "claude-opus-9");
    assert_eq!("__TB_CLAUDE_REF__:p1:claude-opus-9 --resume abc"[end..].trim(), "--resume abc");
    // 前导空格容忍
    assert!(parse_claude_ref("  __TB_CLAUDE_REF__:p1:m1").is_some());
    // 非引用 / 残缺引用
    assert!(parse_claude_ref("claude --resume abc").is_none());
    assert!(parse_claude_ref("__TB_CLAUDE_REF__:only-one-part").is_none());
    assert!(parse_claude_ref("__TB_CLAUDE_REF__::m1").is_none());
}

#[test]
fn candidate_urls_follow_defined_order() {
    // 显式 modelsUrl 优先
    let urls = candidate_models_urls("https://a.example/v1", "https://m.example/list");
    assert_eq!(urls[0], "https://m.example/list");
    // 本身以 /v1 结尾：{base}/models 第一候选
    let urls = candidate_models_urls("https://a.example/v1", "");
    assert_eq!(urls[0], "https://a.example/v1/models");
    assert!(urls.contains(&"https://a.example/v1/models".to_string()));
    // 普通 base：{base}/v1/models > {base}/models
    let urls = candidate_models_urls("https://a.example/openai", "");
    assert_eq!(urls[0], "https://a.example/openai/v1/models");
    assert_eq!(urls[1], "https://a.example/openai/models");
    // 兼容后缀剥离后重拼
    let urls = candidate_models_urls("https://a.example/api/anthropic", "");
    assert!(urls.contains(&"https://a.example/v1/models".to_string()));
    assert!(urls.contains(&"https://a.example/models".to_string()));
}

#[test]
fn parse_models_payload_supports_both_shapes() {
    let openai = json!({ "data": [{ "id": "m1" }, "m2", { "name": "m3" }, "", "m1", "a\nb"] });
    assert_eq!(parse_models_payload(&openai), vec!["m1", "m2", "m3"]);
    let alt = json!({ "models": ["x1", { "id": "x2" }] });
    assert_eq!(parse_models_payload(&alt), vec!["x1", "x2"]);
    assert!(parse_models_payload(&json!({})).is_empty());
}

#[test]
fn crud_default_succession_and_order() {
    with_test_data_dir(|| {
        let mut first = LlmProviderInput {
            id: String::new(),
            name: "首选".to_string(),
            base_url: "https://a.example/v1".to_string(),
            auth_type: "ANTHROPIC_AUTH_TOKEN".to_string(),
            api_key: Some("secret-a".to_string()),
            is_default: true,
            default_effort_level: "high".to_string(),
            default_model: String::new(),
            models_url: String::new(),
            enabled_models: vec![],
            sort_index: 0,
        };
        let saved_first = save_provider(first.clone()).unwrap();
        assert!(saved_first.is_default);
        assert_eq!(saved_first.key_tail, "et-a");
        first.name = "次选".to_string();
        first.base_url = "https://b.example/v1".to_string();
        first.api_key = Some("secret-b".to_string());
        first.is_default = false;
        first.sort_index = 1;
        let saved_second = save_provider(first).unwrap();
        assert!(!saved_second.is_default);
        // 落盘加密
        let raw = fs::read_to_string(providers_path().unwrap()).unwrap();
        assert!(!raw.contains("secret-a") && !raw.contains("secret-b"));
        // 删除默认 → 允许没有默认（右键菜单不平铺任何模型）
        let remaining = delete_provider(&saved_first.id).unwrap();
        assert_eq!(remaining.len(), 1);
        assert!(!remaining[0].is_default);
        // 显式取消默认同样允许空默认；再设默认恢复唯一标记
        set_default_provider(&saved_second.id).unwrap();
        let cleared = clear_default_provider().unwrap();
        assert!(cleared.iter().all(|provider| !provider.is_default));
        let restored = set_default_provider(&saved_second.id).unwrap();
        assert!(restored.iter().filter(|provider| provider.is_default).count() == 1);
    });
}

#[test]
fn default_model_is_exclusive_across_providers() {
    with_test_data_dir(|| {
        let input = |name: &str, model: &str| LlmProviderInput {
            id: String::new(),
            name: name.to_string(),
            base_url: format!("https://{}.example/v1", name),
            auth_type: "ANTHROPIC_AUTH_TOKEN".to_string(),
            api_key: Some("secret".to_string()),
            is_default: false,
            default_effort_level: "high".to_string(),
            default_model: model.to_string(),
            models_url: String::new(),
            enabled_models: vec![LlmModelConfig {
                id: model.to_string(),
                enabled: true,
                context_window: 0,
                effort_level: String::new(),
                max_output_tokens: 0,
            }],
            sort_index: 0,
        };
        let first = save_provider(input("a", "m1")).unwrap();
        assert_eq!(first.default_model, "m1");
        let second = save_provider(input("b", "m2")).unwrap();
        assert_eq!(second.default_model, "m2");
        let list = list_providers().unwrap();
        let first_after = list.iter().find(|provider| provider.id == first.id).unwrap();
        // 默认模型全局唯一：后设置者生效，旧标记随之清除。
        assert_eq!(first_after.default_model, "");
        // 脱敏视图同样携带 defaultModel（前端据此回填编辑弹窗）。
        assert!(serde_json::to_string(&list).unwrap().contains("defaultModel"));
    });
}

#[test]
fn delete_last_provider_leaves_empty_list() {
    with_test_data_dir(|| {
        let saved = save_provider(LlmProviderInput {
            id: String::new(),
            name: "唯一".to_string(),
            base_url: "https://a.example/v1".to_string(),
            auth_type: "ANTHROPIC_AUTH_TOKEN".to_string(),
            api_key: Some("secret".to_string()),
            is_default: true,
            default_effort_level: "high".to_string(),
            default_model: String::new(),
            models_url: String::new(),
            enabled_models: vec![],
            sort_index: 0,
        })
        .unwrap();
        let remaining = delete_provider(&saved.id).unwrap();
        assert!(remaining.is_empty());
    });
}

#[test]
fn launch_targets_only_enabled_models_with_resolved_effort() {
    with_test_data_dir(|| {
        save_provider(LlmProviderInput {
            id: String::new(),
            name: "站".to_string(),
            base_url: "https://a.example/v1".to_string(),
            auth_type: "ANTHROPIC_AUTH_TOKEN".to_string(),
            api_key: Some("secret".to_string()),
            is_default: true,
            default_effort_level: "high".to_string(),
            default_model: String::new(),
            models_url: String::new(),
            enabled_models: vec![
                LlmModelConfig {
                    id: "m-on".to_string(),
                    enabled: true,
                    context_window: 100,
                    effort_level: String::new(),
                    max_output_tokens: 0,
                },
                LlmModelConfig {
                    id: "m-off".to_string(),
                    enabled: false,
                    context_window: 0,
                    effort_level: "max".to_string(),
                    max_output_tokens: 0,
                },
            ],
            sort_index: 0,
        })
        .unwrap();
        let targets = list_launch_targets().unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].models.len(), 1);
        assert_eq!(targets[0].models[0].id, "m-on");
        assert_eq!(targets[0].models[0].effort, "high");
    });
}

#[test]
fn expand_ref_generates_temp_settings_and_suffix_passthrough() {
    with_test_data_dir(|| {
        let saved = save_provider(LlmProviderInput {
            id: String::new(),
            name: "站".to_string(),
            base_url: "https://a.example/v1".to_string(),
            auth_type: "ANTHROPIC_AUTH_TOKEN".to_string(),
            api_key: Some("secret".to_string()),
            is_default: true,
            default_effort_level: "high".to_string(),
            default_model: String::new(),
            models_url: String::new(),
            enabled_models: vec![LlmModelConfig {
                id: "m1".to_string(),
                enabled: true,
                context_window: 0,
                effort_level: String::new(),
                max_output_tokens: 0,
            }],
            sort_index: 0,
        })
        .unwrap();
        let command = format!("__TB_CLAUDE_REF__:{}:m1 --resume deadbeef", saved.id);
        let expanded = expand_leading_claude_ref(&command, "term-1").unwrap();
        assert!(expanded.starts_with("claude --settings "), "实际：{}", expanded);
        // 引号风格随平台（quote_cmd_argument）：Windows 双引号、POSIX 单引号。
        #[cfg(windows)]
        let expected_args = "--model m1 --effort high --resume deadbeef";
        #[cfg(not(windows))]
        let expected_args = "--model 'm1' --effort high --resume deadbeef";
        assert!(expanded.contains(expected_args), "实际：{}", expanded);
        // 临时文件真实存在且无 hooks
        let path: PathBuf = expanded
            .split_whitespace()
            .nth(2)
            .map(|token| token.trim_matches(|c| c == '"' || c == '\'').to_string())
            .map(PathBuf::from)
            .unwrap();
        let content: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        // hooks 随临时文件真实落盘
        assert!(content.pointer("/hooks/Stop/0/hooks/0/url").is_some());
        assert_eq!(content["env"]["ANTHROPIC_AUTH_TOKEN"], "secret");
        // 清理删除文件与映射
        cleanup_temp_settings_for_terminal("term-1");
        assert!(!path.exists());
        // 不含引用的命令原样返回
        assert_eq!(
            expand_leading_claude_ref("claude --resume x", "term-2").unwrap(),
            "claude --resume x"
        );
    });
}

#[test]
fn expand_ref_rejects_deleted_provider() {
    with_test_data_dir(|| {
        let error = expand_leading_claude_ref("__TB_CLAUDE_REF__:missing:m1", "term-1").unwrap_err();
        assert!(error.contains("重新选择模型"), "实际：{}", error);
    });
}

#[test]
fn legacy_path_rejected_only_when_file_missing() {
    with_test_data_dir(|| {
        // 旧版绝对路径形态的临时文件尚存 → 按普通命令原样放行
        let path = std::env::temp_dir().join(format!(
            "{}legacy-{}.json",
            CLAUDE_TEMP_SETTINGS_PREFIX,
            uuid::Uuid::new_v4()
        ));
        fs::write(&path, b"{}").unwrap();
        let command = format!(
            "claude --settings {} --model m1",
            quote_cmd_argument("临时模型配置", &path.to_string_lossy()).unwrap()
        );
        assert_eq!(
            expand_leading_claude_ref(&command, "term-1").unwrap(),
            command
        );
        // 文件已不存在 → 拒绝启动，提示重新选择
        fs::remove_file(&path).unwrap();
        let error = expand_leading_claude_ref(&command, "term-1").unwrap_err();
        assert!(error.contains("已过期"), "实际：{}", error);
        // 普通命令不含旧路径形态 → 原样放行
        assert_eq!(
            expand_leading_claude_ref("claude --resume x", "term-2").unwrap(),
            "claude --resume x"
        );
    });
}

#[test]
fn claude_command_end_only_matches_command_position() {
    assert_eq!(claude_command_end("claude --resume abc"), Some(6));
    assert_eq!(claude_command_end("  claude.cmd --resume abc"), Some(12));
    assert_eq!(claude_command_end("cd /tmp && claude --resume abc"), Some(17));
    assert_eq!(claude_command_end("cd /tmp; claude --resume abc"), Some(15));
    // 引号包裹的非 claude 参数不应被当成启动命令
    assert_eq!(claude_command_end("echo \"claude --resume\""), None);
    assert_eq!(claude_command_end("git log --grep claude"), None);
    assert_eq!(claude_command_end("codex --resume abc"), None);
}

#[test]
fn inject_hooks_only_for_local_claude_commands() {
    assert!(!is_local_shell_terminal("ssh"));
    assert!(is_local_shell_terminal("powershell"));
    with_test_data_dir(|| {
        // 远端命令原样返回
        let commands = inject_managed_hooks_in_commands(
            vec!["claude --resume abc".to_string()],
            "term-ssh",
            "ssh",
        )
        .unwrap();
        assert_eq!(commands, vec!["claude --resume abc".to_string()]);
        // 已带 --settings 的命令（引用展开结果）跳过
        let commands = inject_managed_hooks_in_commands(
            vec!["claude --settings /tmp/x.json --resume abc".to_string()],
            "term-ref",
            "powershell",
        )
        .unwrap();
        assert_eq!(commands, vec!["claude --settings /tmp/x.json --resume abc".to_string()]);
        // 本地恢复命令补上 hooks 临时文件
        let commands = inject_managed_hooks_in_commands(
            vec!["claude --dangerously-skip-permissions --resume abc".to_string()],
            "term-local",
            "powershell",
        )
        .unwrap();
        let command = &commands[0];
        assert!(command.starts_with("claude --settings "), "实际：{}", command);
        assert!(command.ends_with("--resume abc"), "实际：{}", command);
        let path = command
            .split_whitespace()
            .nth(2)
            .map(|token| token.trim_matches(|c| c == '"' || c == '\''))
            .map(PathBuf::from)
            .unwrap();
        let content: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            content["hooks"],
            crate::services::claude_hook_settings::managed_hooks_object()
        );
        // 同一终端第二次注入会复用已有临时文件，不叠加 --settings
        let commands = inject_managed_hooks_in_commands(
            vec!["claude --resume def".to_string()],
            "term-local",
            "powershell",
        )
        .unwrap();
        assert_eq!(commands, vec!["claude --resume def".to_string()]);
        cleanup_temp_settings_for_terminal("term-local");
    });
}
