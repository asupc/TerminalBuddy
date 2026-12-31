use super::*;
use crate::services::codex_catalog::CATALOG_FILENAME;
use std::cell::Cell;

struct TestStore(ProviderStore);

impl TestStore {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("codex-provider-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        PathService::set_test_data_dir(Some(root.clone()));
        Self(ProviderStore {
            path: root.join("codex_providers.json"),
            config_dir: root.join("codex"),
        })
    }

    fn config(&self) -> Vec<u8> {
        fs::read(self.0.config_dir.join("config.toml")).unwrap()
    }

    fn auth(&self) -> Vec<u8> {
        fs::read(self.0.config_dir.join("auth.json")).unwrap()
    }
}

impl Drop for TestStore {
    fn drop(&mut self) {
        PathService::set_test_data_dir(None);
        let _ = fs::remove_dir_all(self.0.path.parent().unwrap());
    }
}

fn input(name: &str) -> CodexProviderInput {
    CodexProviderInput {
        id: String::new(),
        name: name.to_string(),
        base_url: "https://api.example.com/v1".to_string(),
        api_key: Some("sk-codex-test-secret-1234".to_string()),
        model: "test-model".to_string(),
        models: Vec::new(),
        available_models: None,
        reasoning_effort: Some("high".to_string()),
        model_reasoning_efforts: Default::default(),
        model_variants: None,
        default_model_effort: None,
        context_window: 0,
        auto_compact_token_limit: 0,
        disable_response_storage: true,
    }
}

#[test]
fn configured_model_order_is_preserved_across_saves() {
    let store = TestStore::new();
    let mut draft = input("排序");
    draft.models = vec![
        "third-model".into(),
        "test-model".into(),
        "second-model".into(),
    ];
    let state = store.0.save(draft, false).unwrap();
    assert_eq!(
        state.providers[0].models,
        vec!["third-model", "test-model", "second-model"]
    );
    // 重启后从磁盘读取仍保持同一顺序，右键菜单据此展示。
    let reopened = store.0.view(&store.0.read().unwrap()).unwrap();
    assert_eq!(
        reopened.providers[0].models,
        vec!["third-model", "test-model", "second-model"]
    );
    // 默认模型不在列表时补到首位，兼容旧客户端。
    let mut legacy = input("旧数据");
    legacy.model = "second-model".into();
    legacy.models = vec!["test-model".into()];
    let saved = store.0.save(legacy, false).unwrap();
    assert_eq!(saved.providers[1].models, vec!["second-model", "test-model"]);
}

#[test]
fn multiple_models_are_normalized_and_legacy_files_still_work() {
    let store = TestStore::new();
    let mut draft = input("多模型");
    draft.models = vec![" second-model ".into(), "test-model".into(), "second-model".into()];
    let state = store.0.save(draft, false).unwrap();
    // 保留配置顺序（默认模型已在列表中时不再提前）。
    assert_eq!(state.providers[0].models, vec!["second-model", "test-model"]);
    let mut old: Value = serde_json::from_slice(&fs::read(&store.0.path).unwrap()).unwrap();
    let legacy = old["providers"][0].as_object_mut().unwrap();
    legacy.remove("models");
    legacy.remove("modelVariants");
    atomic_write_private(&store.0.path, &serde_json::to_vec(&old).unwrap()).unwrap();
    let state = store.0.view(&store.0.read().unwrap()).unwrap();
    assert_eq!(state.providers[0].models, vec!["test-model"]);
    let mut invalid = input("无效模型");
    invalid.models = vec!["bad model".into()];
    assert!(invalid.validate(None).is_err());
}

#[test]
fn model_efforts_persist_and_drive_launches_and_default_model_changes() {
    let store = TestStore::new();
    let mut draft = input("独立推理等级");
    draft.reasoning_effort = None;
    draft.models = vec!["second-model".into(), "third-model".into()];
    draft.model_reasoning_efforts.insert("test-model".into(), "medium".into());
    draft.model_reasoning_efforts.insert("second-model".into(), "low".into());
    let state = store.0.save(draft.clone(), false).unwrap();
    let id = state.providers[0].id.clone();
    let reopened = store.0.view(&store.0.read().unwrap()).unwrap();
    for (model, effort) in [("test-model", "medium"), ("second-model", "low"), ("third-model", "max")] {
        assert_eq!(reopened.providers[0].model_reasoning_efforts[model], effort);
        let command = store.0.prepare_launch(&id, model, None).unwrap();
        assert!(command.contains(&format!("model_reasoning_effort={}", effort)), "{}", command);
    }
    assert_eq!(parse_config(&store.config()).unwrap()["model_reasoning_effort"].as_str(), Some("medium"));
    assert_eq!(store.0.view(&store.0.read().unwrap()).unwrap().active_provider_id, Some(id.clone()));
    draft.id = id.clone();
    draft.api_key = None;
    draft.model = "second-model".into();
    draft.models = vec!["test-model".into(), "second-model".into()];
    draft.model_reasoning_efforts.insert("third-model".into(), "max".into());
    let updated = store.0.save(draft, false).unwrap();
    assert_eq!(updated.active_provider_id, Some(id));
    assert_eq!(parse_config(&store.config()).unwrap()["model_reasoning_effort"].as_str(), Some("low"));
    assert!(!updated.providers[0].model_reasoning_efforts.contains_key("third-model"));
    let disk: Value = serde_json::from_slice(&fs::read(&store.0.path).unwrap()).unwrap();
    assert!(disk["providers"][0].get("reasoningEffort").is_none());
    assert_eq!(disk["providers"][0]["modelReasoningEfforts"]["test-model"], "medium");
}

#[test]
fn same_model_keeps_distinct_efforts_and_uses_the_selected_launch_variant() {
    use crate::models::codex_provider::CodexModelVariant;

    let store = TestStore::new();
    let mut draft = input("同名模型多档位");
    draft.model = "vendor/model:variant".into();
    draft.model_variants = Some(["xhigh", "max", "", "xhigh"].into_iter()
        .map(|effort| CodexModelVariant { id: draft.model.clone(), effort: effort.into() })
        .collect());
    draft.default_model_effort = Some("max".into());
    store.0.save(draft, false).unwrap();

    let reopened = store.0.view(&store.0.read().unwrap()).unwrap();
    let provider = &reopened.providers[0];
    let model = provider.model.as_str();
    assert_eq!(provider.models, vec![model]);
    assert_eq!(provider.model_variants.iter().map(|item| item.effort.as_str()).collect::<Vec<_>>(),
        vec!["xhigh", "max", ""]);
    assert_eq!(provider.model_reasoning_efforts[model], "max");
    for (selected, expected) in [(Some("xhigh"), "xhigh"), (Some("max"), "max"), (Some(""), "high"), (None, "max")] {
        let args = store.0.prepare_launch_args(&provider.id, model, selected).unwrap();
        assert!(args.windows(2).any(|pair| pair[0] == "--model" && pair[1] == model));
        assert!(args.contains(&format!("model_reasoning_effort={expected}")));
    }
    // Native configuration can select any supported level, not just saved launch-menu variants.
    let low = store.0.prepare_launch_args(&provider.id, model, Some("low")).unwrap();
    assert!(low.contains(&"model_reasoning_effort=low".to_string()));
    assert!(store.0.prepare_launch_args(&provider.id, model, Some("invalid")).is_err());
    assert_eq!(parse_config(&store.config()).unwrap()["model_reasoning_effort"].as_str(), Some("max"));
}

#[test]
fn legacy_efforts_are_preserved_and_new_models_default_to_max() {
    let store = TestStore::new();
    let mut draft = input("旧配置");
    draft.models = vec!["second-model".into()];
    let state = store.0.save(draft.clone(), false).unwrap();
    let id = state.providers[0].id.clone();
    let mut disk: Value = serde_json::from_slice(&fs::read(&store.0.path).unwrap()).unwrap();
    let legacy = disk["providers"][0].as_object_mut().unwrap();
    legacy.remove("modelVariants");
    legacy.remove("modelReasoningEfforts");
    legacy.insert("reasoningEffort".into(), json!("high"));
    atomic_write_private(&store.0.path, &serde_json::to_vec(&disk).unwrap()).unwrap();
    let state = store.0.view(&store.0.read().unwrap()).unwrap();
    assert_eq!(state.active_provider_id, Some(id.clone()));
    assert_eq!(state.providers[0].model_reasoning_efforts["test-model"], "high");
    assert_eq!(state.providers[0].model_reasoning_efforts["second-model"], "high");
    assert!(store.0.prepare_launch(&id, "second-model", None).unwrap().contains("model_reasoning_effort=high"));
    draft.id = id;
    draft.reasoning_effort = None;
    draft.model_reasoning_efforts = state.providers[0].model_reasoning_efforts.clone();
    draft.models.push("third-model".into());
    let saved = store.0.save(draft, false).unwrap();
    assert_eq!(saved.providers[0].model_reasoning_efforts["second-model"], "high");
    assert_eq!(saved.providers[0].model_reasoning_efforts["third-model"], "max");
    disk["providers"][0].as_object_mut().unwrap().remove("reasoningEffort");
    atomic_write_private(&store.0.path, &serde_json::to_vec(&disk).unwrap()).unwrap();
    let state = store.0.view(&store.0.read().unwrap()).unwrap();
    assert_eq!(state.providers[0].model_reasoning_efforts["test-model"], "max");
}

#[test]
fn invalid_effort_on_non_default_model_is_rejected_without_writes() {
    let store = TestStore::new();
    store.0.save(input("当前配置"), false).unwrap();
    let config = store.config();
    let data = fs::read(&store.0.path).unwrap();
    let mut draft = input("无效推理等级");
    draft.models = vec!["second-model".into()];
    draft.model_reasoning_efforts.insert("second-model".into(), "high && invalid-command".into());
    assert!(store.0.save(draft, false).is_err());
    assert_eq!(store.config(), config);
    assert_eq!(fs::read(&store.0.path).unwrap(), data);
}

#[test]
fn activation_generates_catalog_with_all_reasoning_levels() {
    let store = TestStore::new();
    store.0.save(input("目录生成"), false).unwrap();
    assert_eq!(
        parse_config(&store.config()).unwrap()["model_catalog_json"].as_str(),
        Some(CATALOG_FILENAME)
    );
    let catalog: Value = serde_json::from_slice(
        &fs::read(store.0.config_dir.join(CATALOG_FILENAME)).unwrap(),
    )
    .unwrap();
    let models = catalog["models"].as_array().unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0]["slug"].as_str(), Some("test-model"));
    assert_eq!(models[0]["shell_type"].as_str(), Some("shell_command"));
    assert_eq!(models[0]["context_window"].as_u64(), Some(272_000));
    assert_eq!(models[0]["max_context_window"].as_u64(), Some(272_000));
    // Codex 会在此基础上再预留 5%：272000 × 95% = 258400。
    assert_eq!(models[0]["effective_context_window_percent"].as_u64(), Some(95));
    assert!(models[0]["base_instructions"].as_str().unwrap().contains("You are Codex"));
    let efforts: Vec<&str> = models[0]["supported_reasoning_levels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|level| level["effort"].as_str().unwrap())
        .collect();
    assert_eq!(efforts, ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
}

#[test]
fn existing_catalog_entries_are_topped_up_and_fields_preserved() {
    let store = TestStore::new();
    // 单引号 TOML 字面量：路径含反斜杠（Windows）时无需转义。
    atomic_write_private(
        &store.0.config_dir.join("config.toml"),
        b"model_catalog_json = 'codex-model-catalog.json'\n",
    )
    .unwrap();
    atomic_write_private(
        &store.0.config_dir.join("codex-model-catalog.json"),
        r#"{"note":"手工顶层键","models":[
            {"slug":"old-model","comp_hash":"keep","priority":7,
             "supported_reasoning_levels":[{"effort":"low","description":"自定义低"},{"effort":"high","description":"自定义高"}]},
            {"slug":"test-model","supported_reasoning_levels":[{"effort":"low","description":"保留"}]}]}"#.as_bytes(),
    )
    .unwrap();
    let mut draft = input("合并目录");
    draft.models = vec!["second-model".into()];
    draft.context_window = 300000;
    store.0.save(draft, true).unwrap();
    // 已配置的目录路径原样使用，不生成默认文件。
    assert_eq!(
        parse_config(&store.config()).unwrap()["model_catalog_json"].as_str(),
        Some("codex-model-catalog.json")
    );
    assert!(!store.0.config_dir.join(CATALOG_FILENAME).exists());
    let catalog: Value = serde_json::from_slice(
        &fs::read(store.0.config_dir.join("codex-model-catalog.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(catalog["note"].as_str(), Some("手工顶层键"));
    let models = catalog["models"].as_array().unwrap();
    let slugs: Vec<&str> = models.iter().map(|entry| entry["slug"].as_str().unwrap()).collect();
    assert_eq!(slugs, ["old-model", "test-model", "second-model"]);
    // 旧条目补齐 8 档，已有档位的描述与额外字段原样保留。
    assert_eq!(models[0]["supported_reasoning_levels"].as_array().unwrap().len(), 8);
    assert_eq!(
        models[0]["supported_reasoning_levels"].as_array().unwrap()[0]["description"].as_str(),
        Some("自定义低")
    );
    assert_eq!(models[0]["comp_hash"].as_str(), Some("keep"));
    assert_eq!(models[0]["priority"].as_i64(), Some(7));
    // 本供应商配置的模型会同步显式窗口，避免目录旧上限截断 config.toml。
    assert_eq!(models[1]["context_window"].as_u64(), Some(300000));
    assert_eq!(models[1]["max_context_window"].as_u64(), Some(300000));
    assert_eq!(
        models[1]["supported_reasoning_levels"].as_array().unwrap()[0]["description"].as_str(),
        Some("保留")
    );
    // 新模型用模板追加在末尾，窗口取供应商配置。
    assert_eq!(models[2]["context_window"].as_u64(), Some(300000));
    assert_eq!(models[2]["max_context_window"].as_u64(), Some(300000));
    assert!(models[2]["description"].as_str().unwrap().contains("Terminal Buddy"));
}

#[test]
fn custom_catalog_path_is_updated_in_place() {
    let store = TestStore::new();
    let external = store.0.path.parent().unwrap().join("external-catalog.json");
    let config = format!("model_catalog_json = '{}'\n", external.display());
    atomic_write_private(&store.0.config_dir.join("config.toml"), config.as_bytes()).unwrap();
    atomic_write_private(&external, br#"{"models":[]}"#).unwrap();
    store.0.save(input("绝对路径"), true).unwrap();
    let catalog: Value = serde_json::from_slice(&fs::read(&external).unwrap()).unwrap();
    assert_eq!(catalog["models"].as_array().unwrap().len(), 1);
    // 绝对路径就地更新，不落到 Codex 配置目录。
    assert!(!store.0.config_dir.join(CATALOG_FILENAME).exists());
    assert_eq!(
        parse_config(&store.config()).unwrap()["model_catalog_json"].as_str(),
        Some(external.to_str().unwrap())
    );
}

#[test]
fn broken_catalog_aborts_save_without_writes() {
    let store = TestStore::new();
    let config = b"model_catalog_json = 'codex-model-catalog.json'\n";
    atomic_write_private(&store.0.config_dir.join("config.toml"), config).unwrap();
    atomic_write_private(&store.0.config_dir.join("codex-model-catalog.json"), b"{\"models\": [").unwrap();
    let error = store.0.save(input("损坏目录"), true).unwrap_err();
    assert!(error.contains("模型目录"), "{}", error);
    assert_eq!(fs::read(&store.0.config_dir.join("config.toml")).unwrap(), config);
    assert_eq!(
        fs::read(&store.0.config_dir.join("codex-model-catalog.json")).unwrap(),
        b"{\"models\": ["
    );
    assert!(!store.0.path.exists());
}

#[test]
fn prepare_launch_syncs_catalog_and_stays_idempotent() {
    let store = TestStore::new();
    let state = store.0.save(input("快速启动"), false).unwrap();
    let id = state.providers[0].id.clone();
    let command = store.0.prepare_launch(&id, "test-model", None).unwrap();
    // 模拟旧机器：外部清掉目录键与目录文件后，启动时应自动恢复。
    let mut doc = parse_config(&store.config()).unwrap();
    doc.remove("model_catalog_json");
    atomic_write_private(&store.0.config_dir.join("config.toml"), doc.to_string().as_bytes()).unwrap();
    fs::remove_file(store.0.config_dir.join(CATALOG_FILENAME)).unwrap();
    assert_eq!(store.0.prepare_launch(&id, "test-model", None).unwrap(), command);
    assert_eq!(
        parse_config(&store.config()).unwrap()["model_catalog_json"].as_str(),
        Some(CATALOG_FILENAME)
    );
    assert!(store.0.config_dir.join(CATALOG_FILENAME).exists());
    // 无变化时零写入：config / 目录字节与备份目录数量都不变。
    let config_before = store.config();
    let catalog_before = fs::read(store.0.config_dir.join(CATALOG_FILENAME)).unwrap();
    let backups = fs::read_dir(store.0.config_dir.join(BACKUP_DIR)).unwrap().count();
    store.0.prepare_launch(&id, "test-model", None).unwrap();
    assert_eq!(store.config(), config_before);
    assert_eq!(fs::read(store.0.config_dir.join(CATALOG_FILENAME)).unwrap(), catalog_before);
    assert_eq!(fs::read_dir(store.0.config_dir.join(BACKUP_DIR)).unwrap().count(), backups);
    // 只丢目录文件时仅重建目录，config 不重写。
    fs::remove_file(store.0.config_dir.join(CATALOG_FILENAME)).unwrap();
    let config_before = store.config();
    store.0.prepare_launch(&id, "test-model", None).unwrap();
    assert_eq!(store.config(), config_before);
    assert!(store.0.config_dir.join(CATALOG_FILENAME).exists());
}

#[test]
fn backup_directory_contains_catalog_file() {
    let store = TestStore::new();
    let config = b"model_catalog_json = 'codex-model-catalog.json'\n";
    let catalog = br#"{"models":[{"slug":"old-model","supported_reasoning_levels":[]}]}"#;
    atomic_write_private(&store.0.config_dir.join("config.toml"), config).unwrap();
    atomic_write_private(&store.0.config_dir.join("codex-model-catalog.json"), catalog).unwrap();
    store.0.save(input("备份目录"), true).unwrap();
    let backup = fs::read_dir(store.0.config_dir.join(BACKUP_DIR))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(fs::read(backup.join("config.toml")).unwrap(), config);
    assert_eq!(fs::read(backup.join("codex-model-catalog.json")).unwrap(), catalog);
}

#[test]
fn available_catalog_is_persisted_separately_from_launch_models() {
    let store = TestStore::new();
    let mut draft = input("保存模型列表");
    // 列表允许超过已配置模型的 200 个限制，且不会自动加入启动菜单。
    let catalog: Vec<String> = (0..250).map(|i| format!("model-{}", i)).collect();
    draft.available_models = Some(catalog.clone());
    let state = store.0.save(draft, false).unwrap();
    assert_eq!(state.providers[0].available_models, catalog);
    assert_eq!(state.providers[0].models, vec!["test-model"]);
    let reopened = store.0.view(&store.0.read().unwrap()).unwrap();
    assert_eq!(reopened.providers[0].available_models, catalog);
    let mut legacy: Value = serde_json::from_slice(&fs::read(&store.0.path).unwrap()).unwrap();
    legacy["providers"][0].as_object_mut().unwrap().remove("availableModels");
    atomic_write_private(&store.0.path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
    assert!(store.0.view(&store.0.read().unwrap()).unwrap().providers[0].available_models.is_empty());
    let mut invalid = input("无效列表");
    invalid.available_models = Some(vec!["bad model".into()]);
    assert!(invalid.validate(None).is_err());
}

#[test]
fn updating_catalog_keeps_live_config_and_ignores_outdated_requests() {
    let store = TestStore::new();
    let state = store.0.save(input("更新模型列表"), false).unwrap();
    let id = &state.providers[0].id;
    let config = store.config();
    let auth = store.auth();
    let url = "https://api.example.com/v1/";
    let key = "sk-codex-test-secret-1234";
    store.0.cache_models(id, url, key, vec![" model-a ".into(), "model-a".into(), "model-b".into()]).unwrap();
    let reopened = store.0.view(&store.0.read().unwrap()).unwrap();
    assert_eq!(reopened.providers[0].available_models, vec!["model-a", "model-b"]);
    assert_eq!(reopened.providers[0].models, vec!["test-model"]);
    assert_eq!(reopened.active_provider_id, state.active_provider_id);
    assert_eq!(store.config(), config);
    assert_eq!(store.auth(), auth);
    let data = fs::read(&store.0.path).unwrap();
    for (request_id, request_url, request_key) in [
        (id.as_str(), "https://other.example/v1", key),
        (id.as_str(), url, "different-key"),
        ("deleted-provider", url, key),
    ] {
        store.0.cache_models(request_id, request_url, request_key, vec!["stale-model".into()]).unwrap();
        assert_eq!(fs::read(&store.0.path).unwrap(), data);
    }
    store.0.cache_models(id, url, key, Vec::new()).unwrap();
    assert!(store.0.view(&store.0.read().unwrap()).unwrap().providers[0].available_models.is_empty());
}

#[test]
fn saving_legacy_input_preserves_catalog_until_credentials_change_or_explicit_clear() {
    let store = TestStore::new();
    let mut draft = input("兼容旧客户端");
    draft.available_models = Some(vec!["model-a".into()]);
    let state = store.0.save(draft, false).unwrap();
    let mut legacy = input("修改名称");
    legacy.id = state.providers[0].id.clone();
    legacy.api_key = None;
    let state = store.0.save(legacy.clone(), false).unwrap();
    assert_eq!(state.providers[0].available_models, vec!["model-a"]);
    let mut other_url = legacy.clone();
    other_url.base_url = "https://other.example/v1".into();
    assert!(store.0.save(other_url, false).unwrap().providers[0].available_models.is_empty());
    legacy.available_models = Some(vec!["model-b".into()]);
    store.0.save(legacy.clone(), false).unwrap();
    legacy.available_models = Some(Vec::new());
    assert!(store.0.save(legacy.clone(), false).unwrap().providers[0].available_models.is_empty());
    legacy.available_models = Some(vec!["model-c".into()]);
    store.0.save(legacy.clone(), false).unwrap();
    legacy.available_models = None;
    legacy.api_key = Some("sk-replaced-key".into());
    assert!(store.0.save(legacy, false).unwrap().providers[0].available_models.is_empty());
}

#[test]
fn model_launch_keeps_global_default_auth_and_other_profiles() {
    let store = TestStore::new();
    let first = store.0.save(input("默认供应商"), false).unwrap();
    let mut draft = input("另一个供应商");
    draft.base_url = "https://other.example/v1".into();
    draft.api_key = Some("sk-other-provider-secret".into());
    draft.models = vec!["second-model".into()];
    draft.context_window = 128000;
    let second = store.0.save(draft, false).unwrap();
    let id = &second.providers[1].id;
    let auth = store.auth();
    let data = fs::read(&store.0.path).unwrap();
    let mut doc = parse_config(&store.config()).unwrap();
    doc["profiles"] = Item::Table(Table::new());
    doc["profiles"]["user_profile"] = Item::Table(Table::new());
    doc["profiles"]["user_profile"]["model"] = value("user-model");
    doc["disable_response_storage"] = value(true);
    atomic_write_private(&store.0.config_dir.join("config.toml"), doc.to_string().as_bytes()).unwrap();
    let command = store.0.prepare_launch(id, "second-model", None).unwrap();
    assert!(command.starts_with("codex -c model_provider=terminal_buddy_"));
    assert!(command.contains("second-model"));
    assert!(command.contains("model_context_window=128000"));
    assert!(!command.contains("disable_response_storage"));
    assert!(!command.contains("secret"));
    assert!(!command.contains("https://"));
    let current = parse_config(&store.config()).unwrap();
    assert!(current.get("disable_response_storage").is_none());
    assert_eq!(current["model"].as_str(), Some("test-model"));
    assert_eq!(current["profiles"]["user_profile"]["model"].as_str(), Some("user-model"));
    assert_eq!(store.auth(), auth);
    assert_eq!(fs::read(&store.0.path).unwrap(), data);
    assert_eq!(store.0.view(&store.0.read().unwrap()).unwrap().active_provider_id, first.active_provider_id);
    let launch_id = format!("terminal_buddy_{}", uuid::Uuid::parse_str(id).unwrap().simple());
    assert_eq!(current["model_providers"][&launch_id]["base_url"].as_str(), Some("https://other.example/v1"));
    assert_eq!(current["model_providers"][&launch_id]["experimental_bearer_token"].as_str(), Some("sk-other-provider-secret"));
    let before = store.config();
    assert_eq!(store.0.prepare_launch(id, "second-model", None).unwrap(), command);
    assert_eq!(store.config(), before);
    store.0.prepare_launch(&first.providers[0].id, "test-model", None).unwrap();
    let current = parse_config(&store.config()).unwrap();
    assert!(current["model_providers"].get(&launch_id).is_some());
    assert_eq!(store.auth(), auth);
    store.0.delete(id).unwrap();
    let current = parse_config(&store.config()).unwrap();
    assert!(current["model_providers"].get(&launch_id).is_none());
    assert!(!String::from_utf8(store.config()).unwrap().contains("sk-other-provider-secret"));
}

#[test]
fn missing_provider_or_removed_model_never_changes_launch_config() {
    let store = TestStore::new();
    let state = store.0.save(input("供应商"), false).unwrap();
    let before = store.config();
    assert!(store.0.prepare_launch("missing", "test-model", None).is_err());
    assert!(store.0.prepare_launch(&state.providers[0].id, "removed-model", None).is_err());
    assert_eq!(store.config(), before);
    let mut file = store.0.read().unwrap();
    file.providers[0].model_reasoning_efforts.insert("test-model".into(), "high && invalid-command".into());
    store.0.commit(&file, None).unwrap();
    assert!(store.0.prepare_launch(&state.providers[0].id, "test-model", None).is_err());
    assert_eq!(store.config(), before);
    assert!(expand_leading_codex_ref("__TB_CODEX_REF__:bad").is_err());
    assert_eq!(expand_leading_codex_ref("codex --resume").unwrap(), "codex --resume");
}

#[test]
fn first_save_activates_and_only_returns_masked_keys() {
    let store = TestStore::new();
    let view = store.0.save(input("测试供应商"), false).unwrap();
    assert_eq!(
        view.active_provider_id.as_deref(),
        Some(view.providers[0].id.as_str())
    );
    assert_eq!(view.providers[0].key_tail, "1234");
    let disk = fs::read_to_string(&store.0.path).unwrap();
    assert!(!disk.contains("sk-codex-test-secret"));
    assert!(!serde_json::to_string(&view)
        .unwrap()
        .contains("sk-codex-test-secret"));
    let auth: Value = serde_json::from_slice(&store.auth()).unwrap();
    assert_eq!(auth["OPENAI_API_KEY"], "sk-codex-test-secret-1234");
    let doc = parse_config(&store.config()).unwrap();
    assert_eq!(
        doc["model_providers"]["custom"]["experimental_bearer_token"].as_str(),
        Some("sk-codex-test-secret-1234")
    );
    assert_eq!(
        doc["model_providers"]["custom"]["requires_openai_auth"].as_bool(),
        Some(false)
    );
    assert!(store.0.config_dir.join("config.toml").exists());
}

#[test]
fn switching_preserves_other_settings_comments_and_backs_up_both_files() {
    let store = TestStore::new();
    let config = b"# user comment\nmodel_provider = 'old'\nmodel = 'old-model'\nmodel_context_window = 999\nmodel_auto_compact_token_limit = 900\n[features]\ncustom_flag = true # retained\n[mcp_servers.demo]\ncommand = 'demo'\n[model_providers.old]\nbase_url = 'https://old.example/v1'\n[model_providers.custom]\nenv_key = 'OLD_KEY'\n";
    let auth = br#"{"OPENAI_API_KEY":"keep-in-backup"}"#;
    atomic_write_private(&store.0.config_dir.join("config.toml"), config).unwrap();
    atomic_write_private(&store.0.config_dir.join("auth.json"), auth).unwrap();
    store.0.save(input("新供应商"), true).unwrap();
    let content = String::from_utf8(store.config()).unwrap();
    let doc = parse_config(content.as_bytes()).unwrap();
    assert_eq!(doc["mcp_servers"]["demo"]["command"].as_str(), Some("demo"));
    assert!(content.contains("# user comment"));
    assert!(content.contains("# retained"));
    assert_eq!(
        doc["model_providers"]["old"]["base_url"].as_str(),
        Some("https://old.example/v1")
    );
    assert!(doc["model_providers"]["custom"].get("env_key").is_none());
    assert!(doc.get("model_context_window").is_none());
    assert!(doc.get("model_auto_compact_token_limit").is_none());
    assert_eq!(
        doc["model_providers"]["custom"]["wire_api"].as_str(),
        Some("responses")
    );
    assert_eq!(doc["cli_auth_credentials_store"].as_str(), Some("file"));
    let backup = fs::read_dir(store.0.config_dir.join(BACKUP_DIR))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(fs::read(backup.join("config.toml")).unwrap(), config);
    assert_eq!(fs::read(backup.join("auth.json")).unwrap(), auth);
    assert!(!String::from_utf8(store.auth())
        .unwrap()
        .contains("keep-in-backup"));
}

#[test]
fn saving_inactive_provider_does_not_touch_live_and_editing_active_keeps_key() {
    let store = TestStore::new();
    let first = store.0.save(input("一"), false).unwrap();
    let before = (store.config(), store.auth());
    let state = store.0.save(input("二"), false).unwrap();
    assert_eq!(state.active_provider_id, first.active_provider_id);
    assert_eq!((store.config(), store.auth()), before);
    let mut edit = input("一（修改）");
    edit.id = first.providers[0].id.clone();
    edit.api_key = None;
    edit.model = "new-model".to_string();
    let state = store.0.save(edit, false).unwrap();
    assert_eq!(state.providers[0].model, "new-model");
    assert_eq!(state.providers[0].key_tail, "1234");
    assert_eq!(
        parse_config(&store.config()).unwrap()["model"].as_str(),
        Some("new-model")
    );
}

#[test]
fn invalid_live_toml_never_changes_auth_or_app_data() {
    let store = TestStore::new();
    let broken = b"model = [ invalid-secret\n";
    atomic_write_private(&store.0.config_dir.join("config.toml"), broken).unwrap();
    atomic_write_private(&store.0.config_dir.join("auth.json"), b"original-auth").unwrap();
    let error = store.0.save(input("测试"), true).unwrap_err();
    assert!(!error.contains("invalid-secret"));
    assert_eq!(store.config(), broken);
    assert_eq!(store.auth(), b"original-auth");
    assert!(!store.0.path.exists());
}

#[test]
fn import_is_non_destructive_and_rejects_duplicates() {
    let store = TestStore::new();
    let (provider, key) = input("现有供应商").validate(None).unwrap();
    let config = build_config(b"# existing\n", &provider, &key).unwrap();
    let auth = serde_json::to_vec(&json!({"OPENAI_API_KEY": key})).unwrap();
    atomic_write_private(&store.0.config_dir.join("config.toml"), &config).unwrap();
    atomic_write_private(&store.0.config_dir.join("auth.json"), &auth).unwrap();
    let state = store.0.import().unwrap();
    assert_eq!(state.providers[0].name, "现有供应商");
    assert!(state.active_provider_id.is_some());
    assert_eq!(store.config(), config);
    assert_eq!(store.auth(), auth);
    assert!(store.0.import().is_err());
    assert_eq!(store.0.read().unwrap().providers.len(), 1);
}

#[test]
fn external_changes_clear_active_status_and_active_cannot_be_deleted() {
    let store = TestStore::new();
    let state = store.0.save(input("测试"), false).unwrap();
    let id = &state.providers[0].id;
    assert!(store.0.delete(id).is_err());
    let mut doc = parse_config(&store.config()).unwrap();
    doc["model"] = value("externally-changed-model");
    atomic_write_private(
        &store.0.config_dir.join("config.toml"),
        doc.to_string().as_bytes(),
    )
    .unwrap();
    assert!(store
        .0
        .view(&store.0.read().unwrap())
        .unwrap()
        .active_provider_id
        .is_none());
    let before = store.config();
    assert!(store.0.delete(id).unwrap().providers.is_empty());
    assert_eq!(store.config(), before);
}

#[test]
fn explicit_activation_writes_saved_provider_and_default_fields_can_be_cleared() {
    let store = TestStore::new();
    store.0.save(input("一"), false).unwrap();
    let mut second = input("二");
    second.reasoning_effort = Some(String::new());
    second.context_window = 1_000_000;
    second.auto_compact_token_limit = 900_000;
    second.disable_response_storage = false;
    let state = store.0.save(second, false).unwrap();
    let id = &state.providers[1].id;
    let mut legacy = parse_config(&store.config()).unwrap();
    legacy["disable_response_storage"] = value(true);
    atomic_write_private(
        &store.0.config_dir.join("config.toml"),
        legacy.to_string().as_bytes(),
    )
    .unwrap();
    assert_eq!(
        store.0.activate(id).unwrap().active_provider_id.as_ref(),
        Some(id)
    );
    let doc = parse_config(&store.config()).unwrap();
    assert!(doc.get("model_reasoning_effort").is_none());
    assert_eq!(doc["model_context_window"].as_integer(), Some(1_000_000));
    assert_eq!(
        doc["model_auto_compact_token_limit"].as_integer(),
        Some(900_000)
    );
    assert!(doc.get("disable_response_storage").is_none());
}

#[test]
fn clear_default_removes_live_selection_but_keeps_saved_provider() {
    let store = TestStore::new();
    let state = store.0.save(input("默认供应商"), false).unwrap();
    let id = state.providers[0].id.clone();
    assert_eq!(state.active_provider_id.as_deref(), Some(id.as_str()));
    let cleared = store.0.clear_default().unwrap();
    assert!(cleared.active_provider_id.is_none());
    assert_eq!(cleared.providers.len(), 1);
    let doc = parse_config(&store.config()).unwrap();
    for key in [
        "model_provider",
        "model",
        "model_reasoning_effort",
        "disable_response_storage",
    ] {
        assert!(doc.get(key).is_none(), "{} 应被移除", key);
    }
    assert!(doc
        .get("model_providers")
        .and_then(Item::as_table)
        .map_or(true, |table| table.get(PROVIDER_ID).is_none()));
    let auth: Value = serde_json::from_slice(&store.auth()).unwrap();
    assert!(auth.get("OPENAI_API_KEY").is_none());
    // 卡片保留，再次设为默认时恢复全局配置与凭据。
    let reactivated = store.0.activate(&id).unwrap();
    assert_eq!(reactivated.active_provider_id.as_deref(), Some(id.as_str()));
    let doc = parse_config(&store.config()).unwrap();
    assert_eq!(doc["model_provider"].as_str(), Some(PROVIDER_ID));
    let auth: Value = serde_json::from_slice(&store.auth()).unwrap();
    assert_eq!(auth["OPENAI_API_KEY"], "sk-codex-test-secret-1234");
}

#[test]
fn failed_transaction_restores_existing_and_removes_new_files() {
    let store = TestStore::new();
    let existing = store.0.config_dir.join("config.toml");
    let new_auth = store.0.config_dir.join("auth.json");
    atomic_write_private(&existing, b"original").unwrap();
    let calls = Cell::new(0);
    let writes = vec![
        (existing.clone(), b"changed".to_vec()),
        (new_auth.clone(), b"new".to_vec()),
        (store.0.path.clone(), b"state".to_vec()),
    ];
    let result = write_transaction(
        &writes,
        Some(&store.0.config_dir.join(BACKUP_DIR)),
        |path, bytes| {
            calls.set(calls.get() + 1);
            if calls.get() == 3 {
                return Err(std::io::Error::other("simulated disk failure"));
            }
            atomic_write_private(path, bytes)
        },
    );
    assert!(result.unwrap_err().contains("已恢复原配置"));
    assert_eq!(fs::read(existing).unwrap(), b"original");
    assert!(!new_auth.exists());
    assert!(!store.0.path.exists());
}

#[test]
fn validation_covers_urls_keys_models_and_context_limits() {
    for url in [
        "file:///tmp/api",
        "https://user:pass@example.com/v1",
        "https://example.com/v1?key=secret",
    ] {
        let mut draft = input("测试");
        draft.base_url = url.to_string();
        assert!(draft.validate(None).is_err());
    }
    let mut draft = input("测试");
    draft.api_key = None;
    assert!(draft.clone().validate(None).is_err());
    assert!(draft.validate(Some("existing-key")).is_ok());
    let mut draft = input("测试");
    draft.model = "invalid model".to_string();
    assert!(draft.validate(None).is_err());
    let mut draft = input("测试");
    draft.api_key = Some("key\nvalue".to_string());
    assert!(draft.validate(None).is_err());
    let mut draft = input("测试");
    draft.context_window = 100;
    draft.auto_compact_token_limit = 101;
    assert!(draft.validate(None).is_err());
    let mut draft = input("测试");
    draft.reasoning_effort = Some("unknown".to_string());
    assert!(draft.validate(None).is_err());
    let (provider, _) = input("测试").validate(None).unwrap();
    assert!(provider.to_view("1234").key_tail.is_empty());
}

#[test]
fn chatgpt_login_without_api_key_cannot_be_imported() {
    let store = TestStore::new();
    atomic_write_private(
        &store.0.config_dir.join("config.toml"),
        b"model = 'test-model'\n",
    )
    .unwrap();
    atomic_write_private(
        &store.0.config_dir.join("auth.json"),
        br#"{"tokens":{"access_token":"chatgpt-token"}}"#,
    )
    .unwrap();
    assert!(store.0.import().is_err());
    assert!(!store.0.path.exists());
}

#[test]
fn bearer_only_config_can_be_imported_without_changing_auth() {
    let store = TestStore::new();
    let (provider, key) = input("CC Switch 供应商").validate(None).unwrap();
    let config = build_config(b"", &provider, &key).unwrap();
    atomic_write_private(&store.0.config_dir.join("config.toml"), &config).unwrap();
    let state = store.0.import().unwrap();
    assert!(state.active_provider_id.is_some());
    assert_eq!(state.providers[0].key_tail, "1234");
    assert_eq!(store.config(), config);
    assert!(!store.0.config_dir.join("auth.json").exists());
}

#[test]
fn switching_api_default_preserves_official_chatgpt_file_credentials() {
    let store = TestStore::new();
    let auth = br#"{"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"access_token":"fixture"}}"#;
    atomic_write_private(&store.0.config_dir.join("auth.json"), auth).unwrap();
    let state = store.0.save(input("三方供应商"), true).unwrap();
    assert!(state.active_provider_id.is_some());
    assert_eq!(store.auth(), auth);
    let state = store.0.clear_default().unwrap();
    assert!(state.active_provider_id.is_none());
    assert_eq!(store.auth(), auth);
}

#[test]
fn switching_api_default_preserves_cli_keyring_mode() {
    let store = TestStore::new();
    atomic_write_private(
        &store.0.config_dir.join("config.toml"), b"cli_auth_credentials_store = 'keyring'\n",
    ).unwrap();
    let state = store.0.save(input("三方供应商"), true).unwrap();
    assert!(state.active_provider_id.is_some());
    store.0.clear_default().unwrap();
    assert!(!store.0.config_dir.join("auth.json").exists());
    let config = parse_config(&store.config()).unwrap();
    assert_eq!(config["cli_auth_credentials_store"].as_str(), Some("keyring"));
}
