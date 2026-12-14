pub fn terminal_launch_config(terminal_id: &str) -> Option<TerminalLaunchConfig> {
    let path = read_temp_map().ok()?.get(terminal_id)?.path.clone();
    let value: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let env = value.get("env");
    let text = |key: &str| {
        env.and_then(|env| env.get(key)).and_then(|raw| {
            raw.as_str()
                .map(str::to_string)
                .or_else(|| raw.as_u64().map(|number| number.to_string()))
        })
    };
    Some(TerminalLaunchConfig {
        model: value.get("model").and_then(Value::as_str).map(str::to_string),
        context_window: text("CLAUDE_CODE_MAX_CONTEXT_TOKENS")
            .and_then(|window| window.trim().parse::<u64>().ok())
            .filter(|window| *window > 0),
        effort: text("CLAUDE_CODE_EFFORT_LEVEL")
            .or_else(|| value.get("effortLevel").and_then(Value::as_str).map(str::to_string)),
    })
}

fn temp_map_disk_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn register_temp_file(terminal_id: &str, path: &PathBuf) -> Result<(), String> {
    let _disk_guard = temp_map_disk_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut map = read_temp_map()?;
    // 同一终端第二条 __TB_CLAUDE_REF__ 启动命令会覆盖映射；旧临时 settings
    // 含明文 key，必须同时删除，否则它会成为孤儿文件永久留在磁盘上。
    if let Some(previous) = map.insert(
        terminal_id.to_string(),
        TempMapEntry {
            path: path.to_string_lossy().to_string(),
            created_at: Utc::now().to_rfc3339(),
        },
    ) {
        if previous.path != path.to_string_lossy() {
            remove_temp_settings_file(&previous.path);
        }
    }
    write_temp_map(&map)?;
    // 落盘成功后才登记内存映射，失败时调用方负责删除临时文件。
    if let Ok(mut registry) = temp_file_registry().lock() {
        registry.insert(terminal_id.to_string(), path.clone());
    }
    Ok(())
}

/// 严格按「文件 + 前缀 + `.json` 后缀」删除，勿碰安装器目录。
fn remove_temp_settings_file(candidate: &str) {
    let path = PathBuf::from(candidate);
    if is_temp_settings_file(&path) {
        let _ = fs::remove_file(&path);
    }
}

/// 旧版临时 settings 路径兜底判定：命令里出现旧版绝对路径形态（含
/// `terminal-buddy-claude-settings-` 的 token）且对应文件已不存在 → 拒绝启动；
/// 文件尚存（如崩溃后、24h 清扫前）按普通命令原样放行。
fn legacy_temp_settings_missing(command: &str) -> bool {
    let mut saw_candidate = false;
    for token in command.split_whitespace() {
        let trimmed = token.trim_matches(|c| c == '"' || c == '\'');
        if !trimmed.contains(CLAUDE_TEMP_SETTINGS_PREFIX) {
            continue;
        }
        saw_candidate = true;
        if Path::new(trimmed).exists() {
            return false;
        }
    }
    saw_candidate
}

/// 构造写入用户级 `~/.claude/settings.json` 的补丁：以「供应商 + 默认模型」的
/// 临时配置为基底，去掉 Hook 段，并把可能与新供应商冲突的旧键显式置为 null
/// （`claude_settings_service::write_settings` 的深合并用 null 表示删除）。
fn build_default_settings_patch(
    provider: &LlmProvider,
    decrypted_key: &str,
) -> Result<Value, String> {
    let model = provider
        .enabled_models
        .iter()
        .find(|model| model.enabled && model.id == provider.default_model)
        .ok_or_else(|| {
            format!(
                "默认模型「{}」不在已启用的模型列表中，请重新选择",
                provider.default_model
            )
        })?;
    let level = resolve_model_effort(model, &provider.default_effort_level);
    if !EFFORT_LEVELS.contains(&level.as_str()) {
        return Err(format!(
            "供应商「{}」的推理等级配置无效，请重新保存",
            provider.name
        ));
    }
    let mut settings = build_temp_settings(
        provider,
        decrypted_key,
        &model.id,
        model.context_window,
        model.max_output_tokens,
        &level,
    );
    let object = settings
        .as_object_mut()
        .ok_or_else(|| "无法构造 Claude 默认配置".to_string())?;
    // Hook 归 Hook 安装器 / 设置页管理，不能随供应商覆盖。
    object.remove("hooks");
    // 旧版密钥助手会绕过 env 里的供应商凭据，必须清掉。
    for key in ["apiKeyHelper", "apiKey"] {
        object.insert(key.to_string(), Value::Null);
    }
    if level == "max" {
        // 与临时 settings 一致：max 只经 env 通道生效，文件里的旧档位要清掉。
        object.insert("effortLevel".to_string(), Value::Null);
        object.insert("modelSettings".to_string(), Value::Null);
    }
    let env = object
        .get_mut("env")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "无法构造 Claude 默认配置 env".to_string())?;
    // 另一种认证方式必须删除，避免两套凭据同时存在。
    let other_auth = if provider.auth_type == "ANTHROPIC_API_KEY" {
        "ANTHROPIC_AUTH_TOKEN"
    } else {
        "ANTHROPIC_API_KEY"
    };
    env.insert(other_auth.to_string(), Value::Null);
    env.insert("ANTHROPIC_SMALL_FAST_MODEL".to_string(), Value::Null);
    // 旧的档位显示名会继续出现在 /model 菜单里，与新供应商模型不符，一并清掉。
    for key in [
        "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
        "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
        "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    ] {
        env.insert(key.to_string(), Value::Null);
    }
    // 上下文窗口两键互斥，清理另一侧残留。
    if model.context_window > 0 {
        env.insert(
            "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT".to_string(),
            Value::Null,
        );
    } else {
        env.insert("CLAUDE_CODE_MAX_CONTEXT_TOKENS".to_string(), Value::Null);
    }
    if model.max_output_tokens == 0 {
        env.insert("CLAUDE_CODE_MAX_OUTPUT_TOKENS".to_string(), Value::Null);
    }
    // 默认配置直接走第三方供应商，关掉云平台协议开关。
    for key in [
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ] {
        env.insert(key.to_string(), json!("0"));
    }
    Ok(settings)
}

/// 把供应商 + 默认模型写入用户级 `~/.claude/settings.json`。
/// 普通 `claude` 启动（含双击恢复历史会话）会读取这份默认配置，
/// 因此不经过模型引用也能使用该供应商与模型。
fn write_default_claude_settings(
    provider: &LlmProvider,
    decrypted_key: &str,
) -> Result<(), String> {
    let patch = build_default_settings_patch(provider, decrypted_key)?;
    // 单测绝不能改写开发者本人的 ~/.claude/settings.json；补丁内容由
    // build_default_settings_patch 的用例覆盖。
    #[cfg(test)]
    {
        let _ = patch;
        Ok(())
    }
    #[cfg(not(test))]
    {
        super::claude_settings_service::write_settings(&patch).map(|_| ())
    }
}

/// 展开单条命令开头的引用标记并登记 `terminalId → 临时文件` 映射。
/// 不含引用的命令原样返回；引用失效（供应商被删）或旧路径残留则拒绝启动。
/// 原生会话复用供应商的模型、推理等级和上下文配置；不修改全局 Claude 设置。
pub(crate) fn native_session_settings(provider_id: &str, model_id: &str) -> Result<Value, String> {
    let (provider, key) = find_provider_for_ref(provider_id)?;
    let model = provider.enabled_models.iter().find(|model| model.enabled && model.id == model_id)
        .ok_or("模型已从供应商配置中移除，请刷新后重新选择")?;
    let effort = resolve_model_effort(model, &provider.default_effort_level);
    let mut settings = build_temp_settings(&provider, &key, model_id, model.context_window, model.max_output_tokens, &effort);
    // 此处只准备模型配置；原生会话登记独立 Hook 目标后，再注入桌面同款 HTTP Hook。
    if let Some(object) = settings.as_object_mut() { object.remove("hooks"); }
    Ok(settings)
}

/// Claude 订阅供应商引用：`__TB_CLAUDE_PROVIDER_REF__:<rawProviderId>[:<modelId>]`
/// → 临时 `--settings`（含 managed hooks）。供应商主键是 UUID，首个 `:` 无歧义；
/// 模型允许为空（Claude 供应商目录里存在空模型项）。临时文件按终端登记，
/// 终端 teardown 时统一清理。
fn expand_leading_claude_provider_ref(command: &str, terminal_id: &str) -> Result<String, String> {
    let trimmed = command.trim_start();
    let rest = trimmed
        .strip_prefix(CLAUDE_PROVIDER_REF_PREFIX)
        .ok_or_else(|| "Claude 供应商引用格式无效".to_string())?;
    let token_end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let token = &rest[..token_end];
    let (provider_id, model_id) = match token.split_once(':') {
        Some((provider, model)) => (provider, model),
        None => (token, ""),
    };
    if provider_id.is_empty() || model_id.contains(':') {
        return Err("Claude 供应商引用格式无效，请重新选择模型".into());
    }
    reject_control_chars("Claude 供应商引用", token)?;
    let mut settings = super::claude_provider_service::native_session_settings(provider_id, model_id)?;
    // `native_session_settings` 只准备模型配置，HTTP Hook 必须在这里补，
    // 否则终端里的 CLI 不会上报绑定与阶段事件。
    if let Some(object) = settings.as_object_mut() {
        object.insert("hooks".to_string(), super::claude_hook_settings::managed_hooks_object());
    }
    let path = write_temp_settings(&settings)?;
    if let Err(error) = register_temp_file(terminal_id, &path) {
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    let quoted_path = quote_cmd_argument("临时模型配置", &path.to_string_lossy())?;
    let mut expanded = format!("claude --settings {}", quoted_path);
    if !model_id.is_empty() {
        let quoted_model = quote_cmd_argument("模型", model_id)?;
        expanded.push_str(&format!(" --model {}", quoted_model));
    }
    let suffix = rest[token_end..].trim_start();
    if !suffix.is_empty() {
        expanded.push(' ');
        expanded.push_str(suffix);
    }
    Ok(expanded)
}

pub fn expand_leading_claude_ref(command: &str, terminal_id: &str) -> Result<String, String> {
    expand_leading_claude_ref_with_cwd(command, terminal_id, None)
}

pub fn expand_leading_claude_ref_with_cwd(
    command: &str,
    terminal_id: &str,
    working_dir: Option<&str>,
) -> Result<String, String> {
    if command.trim_start().starts_with(CLAUDE_PROVIDER_REF_PREFIX) {
        return expand_leading_claude_provider_ref(command, terminal_id);
    }
    if command.trim_start().starts_with(super::codex_provider_service::CODEX_REF_PREFIX) {
        return super::codex_provider_service::expand_leading_codex_ref(command);
    }
    if command.trim_start().starts_with(super::antigravity_account_service::ANTIGRAVITY_REF_PREFIX) {
        return super::antigravity_account_service::expand_leading_antigravity_ref_with_cwd(
            command,
            working_dir,
        );
    }
    let Some((provider_id, model_id, token_end)) = parse_claude_ref(command) else {
        // 旧路径兜底：含旧版绝对路径形态且文件已不存在 → 拒绝，不静默降级；
        // 文件尚存则按普通命令原样放行。
        if legacy_temp_settings_missing(command) {
            return Err("模型会话配置已过期，请从右键菜单重新选择模型启动".to_string());
        }
        return Ok(command.to_string());
    };
    reject_control_chars("模型引用", &format!("{}:{}", provider_id, model_id))?;
    let (provider, key) = find_provider_for_ref(&provider_id)?;
    // 只校验 providerId，不校验 modelId：供应商侧下线模型时 claude 启动后
    // 自然报错，错误信息比我们代报更准确。
    let configured = provider.enabled_models.iter().find(|model| model.id == model_id);
    let context_window = configured.map(|model| model.context_window).unwrap_or(0);
    let max_output_tokens = configured.map(|model| model.max_output_tokens).unwrap_or(0);
    let level = configured
        .map(|model| resolve_model_effort(model, &provider.default_effort_level))
        .unwrap_or_else(|| provider.default_effort_level.clone());
    if !EFFORT_LEVELS.contains(&level.as_str()) {
        return Err(format!("供应商「{}」的推理等级配置无效，请重新保存", provider.name));
    }
    let settings = build_temp_settings(&provider, &key, &model_id, context_window, max_output_tokens, &level);
    let path = write_temp_settings(&settings)?;
    if let Err(error) = register_temp_file(terminal_id, &path) {
        // 映射落盘失败：删掉刚生成的临时文件，避免展开成功但启动被拒后泄漏。
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    let quoted_path = quote_cmd_argument("临时模型配置", &path.to_string_lossy())?;
    let quoted_model = quote_cmd_argument("模型", &model_id)?;
    let suffix = command.trim_start()[token_end..].trim_start();
    let mut expanded = format!(
        "claude --settings {} --model {} --effort {}",
        quoted_path, quoted_model, level
    );
    if !suffix.is_empty() {
        expanded.push(' ');
        expanded.push_str(suffix);
    }
    Ok(expanded)
}

/// 对合成后的启动命令逐条展开（profile 路在 apply 后 / build 前调用）。
pub fn expand_claude_refs_in_commands(
    commands: Vec<String>,
    terminal_id: &str,
) -> Result<Vec<String>, String> {
    expand_claude_refs_in_commands_with_cwd(commands, terminal_id, None)
}

pub fn expand_claude_refs_in_commands_with_cwd(
    commands: Vec<String>,
    terminal_id: &str,
    working_dir: Option<&str>,
) -> Result<Vec<String>, String> {
    commands
        .into_iter()
        .map(|command| expand_leading_claude_ref_with_cwd(&command, terminal_id, working_dir))
        .collect()
}

/// 本地 shell 类型：只有这些终端里的命令在本机执行，才能注入临时 `--settings`
/// 文件；ssh / docker / k8s 的命令在远端执行，本机路径与 HTTP Hook 都不可达。
pub fn is_local_shell_terminal(terminal_type: &str) -> bool {
    matches!(
        terminal_type,
        "powershell" | "pwsh" | "cmd" | "bash" | "sh" | "zsh"
    )
}

fn is_claude_program(token: &str) -> bool {
    let token = token.trim_matches(|c| c == '"' || c == '\'');
    let token = token.trim_end_matches(|c| c == '&' || c == ';' || c == '|');
    let token = token.trim_matches(|c| c == '"' || c == '\'');
    let name = token.rsplit(['/', '\\']).next().unwrap_or(token);
    matches!(name, "claude" | "claude.exe" | "claude.cmd" | "claude.bat")
}

/// 命令里「执行 claude」那个 token 的结束字节位置。
/// 只认命令起始位置（行首或 `&&` / `||` / `;` / `|` 之后）的 token，
/// 避免把 `echo "claude ..."` 里的参数误当成启动命令。
fn claude_command_end(command: &str) -> Option<usize> {
    let bytes = command.as_bytes();
    let mut index = 0;
    let mut at_command_start = true;
    while index < bytes.len() {
        if bytes[index].is_ascii_whitespace() {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && !bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let token = &command[start..index];
        if at_command_start && is_claude_program(token) {
            return Some(index);
        }
        // 链式分隔符结尾的 token 开启下一条命令（如 `cd x &&`、`foo;`）。
        at_command_start = token.ends_with("&&")
            || token.ends_with("||")
            || token.ends_with(';')
            || token.ends_with('|');
    }
    None
}

fn has_settings_arg(command: &str) -> bool {
    command
        .split_whitespace()
        .any(|token| token == "--settings" || token.starts_with("--settings="))
}

fn temp_settings_registered(terminal_id: &str) -> bool {
    temp_file_registry()
        .lock()
        .map(|registry| registry.contains_key(terminal_id))
        .unwrap_or(false)
}

/// 给没有模型引用的本地 Claude 启动命令补一个只含 TerminalBuddy hooks 的
/// 一次性 `--settings` 文件。
///
/// 历史会话双击恢复、profile / Agent 基础命令启动都不经过引用展开，命令里
/// 没有 `--settings`，Claude Code 就收不到 Hook 桥接（任务状态、决策弹窗、
/// 完成/失败通知全部失效）。临时文件只写 `hooks` 键，其余配置仍按官方优先级
/// 从用户级 settings.json 继承；引用展开的命令已随临时配置下发 hooks，跳过。
pub fn inject_managed_hooks_in_commands(
    commands: Vec<String>,
    terminal_id: &str,
    terminal_type: &str,
) -> Result<Vec<String>, String> {
    if !is_local_shell_terminal(terminal_type) || temp_settings_registered(terminal_id) {
        return Ok(commands);
    }
    let mut injected = false;
    let mut output = Vec::with_capacity(commands.len());
    for command in commands {
        if injected || has_settings_arg(&command) {
            output.push(command);
            continue;
        }
        let Some(insert_at) = claude_command_end(&command) else {
            output.push(command);
            continue;
        };
        let settings = json!({ "hooks": super::claude_hook_settings::managed_hooks_object() });
        let path = write_temp_settings(&settings)?;
        let quoted = match quote_cmd_argument("临时 Hook 配置", &path.to_string_lossy()) {
            Ok(value) => value,
            Err(error) => {
                let _ = fs::remove_file(&path);
                return Err(error);
            }
        };
        if let Err(error) = register_temp_file(terminal_id, &path) {
            let _ = fs::remove_file(&path);
            return Err(error);
        }
        let mut next = String::with_capacity(command.len() + quoted.len() + 12);
        next.push_str(&command[..insert_at]);
        next.push_str(" --settings ");
        next.push_str(&quoted);
        next.push_str(&command[insert_at..]);
        output.push(next);
        injected = true;
    }
    Ok(output)
}

/// 单条命令版本（空白终端入队前调用）。
pub fn inject_managed_hooks(
    command: String,
    terminal_id: &str,
    terminal_type: &str,
) -> Result<String, String> {
    let mut commands = inject_managed_hooks_in_commands(vec![command], terminal_id, terminal_type)?;
    Ok(commands.remove(0))
}

/// 删除指定终端的临时 settings 文件与映射条目（幂等，供关闭清理调用）。
/// 清理路径不阻断终端关闭，映射读写失败仅记录（文件删除仍尽力执行）。
pub fn cleanup_temp_settings_for_terminal(terminal_id: &str) {
    let candidates = {
        let _disk_guard = temp_map_disk_lock().lock().unwrap_or_else(|e| e.into_inner());
        let path = temp_file_registry()
            .lock()
            .ok()
            .and_then(|mut registry| registry.remove(terminal_id));
        let mut candidates: Vec<String> = path.map(|path| path.to_string_lossy().to_string()).into_iter().collect();
        match read_temp_map() {
            Ok(mut map) => {
                if let Some(entry) = map.remove(terminal_id) {
                    candidates.push(entry.path);
                }
                if let Err(error) = write_temp_map(&map) {
                    eprintln!("[TerminalBuddy] {}", error);
                }
            }
            Err(error) => eprintln!("[TerminalBuddy] {}", error),
        }
        candidates
    };
    for candidate in &candidates {
        remove_temp_settings_file(candidate);
    }
}

fn is_temp_settings_file(path: &PathBuf) -> bool {
    path.is_file()
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(CLAUDE_TEMP_SETTINGS_PREFIX) && name.ends_with(".json"))
}

/// 启动时清扫残留：先按落盘小表精确删除后清空表，再兜底删除 `temp_dir()` 下
/// 超过 24h 的 `terminal-buddy-claude-settings-*.json` 文件。
pub fn cleanup_stale_temp_settings() {
    match read_temp_map() {
        Ok(map) => {
            if !map.is_empty() {
                for entry in map.values() {
                    remove_temp_settings_file(&entry.path);
                }
                if let Err(error) = write_temp_map(&BTreeMap::new()) {
                    eprintln!("[TerminalBuddy] {}", error);
                }
            }
        }
        Err(error) => eprintln!("[TerminalBuddy] {}", error),
    }
    let temp_dir = std::env::temp_dir();
    let entries = fs::read_dir(&temp_dir).into_iter().flatten().flatten();
    for entry in entries {
        let path = entry.path();
        if !is_temp_settings_file(&path) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > STALE_TEMP_SETTINGS_AGE);
        if stale {
            let _ = fs::remove_file(&path);
        }
    }
}

