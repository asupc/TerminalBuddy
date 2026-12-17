/// 只识别作为整条输入发送的 xterm.js 版本回包，不匹配可见文本或其他控制序列。
fn is_xterm_version_reply(data: &str) -> bool {
    data.strip_prefix("\x1bP>|xterm.js(")
        .and_then(|version| version.strip_suffix(")\x1b\\"))
        .is_some_and(|version| {
            !version.is_empty()
                && version.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'+')
                })
        })
}

impl TerminalService {
    pub fn new() -> Self {
        let (session_change_tx, _) = broadcast::channel::<()>(16);
        Self {
            instances: Arc::new(Mutex::new(HashMap::new())),
            session_change_tx,
        }
    }

    /// 通知 meta WS 订阅者：会话列表已变化，需重新推送。无订阅者时静默 no-op。
    pub fn notify_sessions_changed(&self) {
        let _ = self.session_change_tx.send(());
    }

    pub(crate) fn lock_instances(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, TerminalInstance>> {
        lock_instances_map(&self.instances)
    }

    fn insert_instance(&self, instance: TerminalInstance) {
        let mut instances = self.lock_instances();
        instances.insert(instance.id.clone(), instance);
    }

    fn output_buffer_arc(&self, id: &str) -> Result<Arc<Mutex<TerminalOutputBuffer>>, String> {
        let instances = self.lock_instances();
        instances
            .get(id)
            .map(|inst| inst.output_buffer.clone())
            .ok_or_else(|| TerminalAccessError::NotFound.to_string())
    }

    /// 判定某一侧能否对指定终端执行指定操作。REST / WebSocket / Tauri command 一律
    /// 走这里，不允许各自硬编码 owner 比较（权限矩阵见 `models::terminal_access`）。
    pub fn authorize(
        &self,
        id: &str,
        actor: TerminalActor,
        action: TerminalAction,
    ) -> Result<(), TerminalAccessError> {
        let owner = {
            let instances = self.lock_instances();
            instances
                .get(id)
                .map(|instance| instance.owner.clone())
                .ok_or(TerminalAccessError::NotFound)?
        };
        // 每次都读一遍设置：共享开关在运行中被改动后，下一次操作立即生效。
        if is_terminal_action_allowed(
            actor,
            &owner,
            action,
            SettingsService::share_sessions_enabled(),
        ) {
            Ok(())
        } else {
            Err(TerminalAccessError::Denied { actor, action })
        }
    }

    /// 读取终端归属。仅供已经通过 `authorize` 的调用方判断「是否算接管 PC 终端」，
    /// 不要用它自己拼权限判断。
    pub fn terminal_owner(&self, id: &str) -> Option<TerminalOwner> {
        self.lock_instances()
            .get(id)
            .map(|instance| instance.owner.clone())
    }

    /// 更新会话当前目录（前端检测到 cd 后上报）并广播给所有端。
    /// 目录未变化时不广播，避免各端相互上报形成事件风暴。
    pub fn set_session_directory(
        &self,
        app: &AppHandle,
        id: &str,
        directory: &str,
        actor: TerminalActor,
    ) -> Result<(), String> {
        self.authorize(id, actor, TerminalAction::View)
            .map_err(|e| e.to_string())?;
        let directory = directory.trim();
        if directory.is_empty() {
            return Ok(());
        }
        {
            let mut instances = self.lock_instances();
            let Some(instance) = instances.get_mut(id) else {
                return Err("终端已不存在".to_string());
            };
            if instance.current_directory.as_deref() == Some(directory) {
                return Ok(());
            }
            instance.current_directory = Some(directory.to_string());
        }
        // 桌面 Tauri 事件与 /ws/events 广播一次发出；events 通道按 terminalId
        // 复查 View 权限，非共享模式下 Web 端自然收不到 PC 终端的目录变化。
        let _ = app.emit(
            "session-directory-changed",
            serde_json::json!({ "terminalId": id, "directory": directory }),
        );
        crate::services::terminal_task_service::update_cwd(id, directory);
        Ok(())
    }

    /// 构建当前存活终端的列表（供 REST `GET /api/terminals`、Tauri 命令、meta WS 共用）。
    /// 用 ProfileService 补全 profile 元数据。不做权限过滤，调用方按需使用
    /// `list_terminals_info_for`。
    pub fn list_terminals_info(&self) -> Vec<TerminalInfo> {
        struct InstanceSnapshot {
            id: String,
            profile_id: String,
            display_name: String,
            loading_mode: String,
            owner: TerminalOwner,
            creator: TerminalCreator,
            terminal_type: String,
            group_override: Option<String>,
            extra_startup_params: Option<String>,
            extra_startup_mode: Option<String>,
            current_directory: Option<String>,
        }
        let entries: Vec<InstanceSnapshot> = {
            let instances = self.lock_instances();
            instances
                .values()
                .map(|inst| InstanceSnapshot {
                    id: inst.id.clone(),
                    profile_id: inst.profile_id.clone(),
                    display_name: inst.display_name.clone(),
                    loading_mode: inst.backend.loading_mode().to_string(),
                    owner: inst.owner.clone(),
                    creator: inst.creator,
                    terminal_type: inst.terminal_type.clone(),
                    group_override: inst.group_override.clone(),
                    extra_startup_params: inst.extra_startup_params.clone(),
                    extra_startup_mode: inst.extra_startup_mode.clone(),
                    current_directory: inst.current_directory.clone(),
                })
                .collect()
        };
        entries
            .into_iter()
            .map(
                |InstanceSnapshot {
                     id,
                     profile_id,
                     display_name,
                     loading_mode,
                     owner,
                     creator,
                     terminal_type,
                     group_override,
                     extra_startup_params,
                     extra_startup_mode,
                     current_directory,
                 }| {
                    let profile_meta = ProfileService::get_profile_terminal_meta(&profile_id);
                    TerminalInfo {
                        id,
                        group: group_override.unwrap_or_else(|| {
                            profile_meta
                                .as_ref()
                                .map(|(group, _)| group.clone())
                                .unwrap_or_default()
                        }),
                        profile_name: display_name,
                        // 空白终端没有 profile，类型只能取实例；实例缺值时回退
                        // profile 类型，避免旧行为把空白终端广播成空串。
                        terminal_type: if terminal_type.is_empty() {
                            profile_meta
                                .map(|(_, p_type)| p_type)
                                .unwrap_or_default()
                        } else {
                            terminal_type
                        },
                        loading_mode,
                        profile_id,
                        owner,
                        creator,
                        extra_startup_params,
                        extra_startup_mode,
                        directory: current_directory,
                    }
                },
            )
            .collect()
    }

    /// 按发起方过滤后的终端列表：非共享模式下 Web 端拿不到 PC-owned terminal，
    /// 直接用已知 id 连 WS 也会被 `authorize` 拦下，两处规则同源。
    pub fn list_terminals_info_for(&self, actor: TerminalActor) -> Vec<TerminalInfo> {
        let share_sessions = SettingsService::share_sessions_enabled();
        self.list_terminals_info()
            .into_iter()
            .filter(|info| {
                is_terminal_action_allowed(actor, &info.owner, TerminalAction::View, share_sessions)
            })
            .collect()
    }

    /// 终端创建的唯一事务入口。
    ///
    /// 任一步失败都由 `TerminalCreation` 守卫回滚：关闭已 spawn 的后端、丢弃
    /// reader、从实例表移除、注销 Claude hook token，并且不发送任何创建成功
    /// 事件。只有全部步骤成功后的 `commit()` 才提交。
    fn spawn_terminal(&self, spec: NewTerminalSpec, app: AppHandle) -> Result<String, String> {
        let NewTerminalSpec {
            terminal_id,
            profile_id,
            display_name,
            group_override,
            owner,
            creator,
            extra_startup_params,
            extra_startup_mode,
            terminal_type,
            startup_path,
            profile_env,
            init_commands,
            init_rows,
            init_cols,
            log_prefix,
            boot_prefix,
        } = spec;
        // 没有显式启动目录时（空白终端、未绑定项目的配置等），Windows 回落用户主目录：
        // PTY 会继承桌面进程 cwd，而开机自启/无起始位置的快捷方式会把它设成
        // C:\Windows\System32。解析放在这里，让启动、目录上报与任务跟踪保持一致。
        // 同时还原 `\\?\` / `//?/` 前缀，避免 cmd 把它当成 UNC 后回落到系统目录。
        let startup_path = startup_path
            .map(|path| PathService::normalize_child_process_path_str(path.trim()))
            .filter(|path| !path.is_empty())
            .or_else(|| {
                default_terminal_cwd().map(|path| path.to_string_lossy().into_owned())
            });
        let mut creation = TerminalCreation::new(
            &terminal_id,
            &terminal_type,
            self.instances.clone(),
            app.clone(),
        );

        // 注册 hook token 之后就必须由守卫负责注销。
        creation.stage = "register-hook";
        let env_vars = build_terminal_env(&terminal_id, Some(&profile_env));
        creation.hook_registered = true;

        let init_commands = crate::services::terminal_task_service::prepare_launch(
            &terminal_id, &terminal_type, startup_path.as_deref(), &env_vars, init_commands,
        );

        creation.stage = "spawn-backend";
        let loading_mode = SettingsService::get_settings().terminal_loading_mode;
        log_debug(&format!(
            "[{}] spawning, id={}, type={}, path={:?}, commands={}, envs={}",
            log_prefix,
            terminal_id,
            terminal_type,
            startup_path,
            init_commands.len(),
            env_vars.len()
        ));
        let (backend, backend_reader, output_buffer_mode) = spawn_terminal_backend(
            &app,
            &loading_mode,
            init_rows,
            init_cols,
            startup_path.as_deref(),
            &env_vars,
        )
        .map_err(|error| creation.fail(&error))?;
        crate::boot_log(format!("[terminal] backend ready mode={:?}", loading_mode));
        creation.backend = Some(backend);
        creation.reader = Some(backend_reader);

        creation.stage = "insert-instance";
        let output_buffer = Arc::new(Mutex::new(TerminalOutputBuffer::new(init_rows, init_cols)));
        let output_flow = Arc::new(OutputFlowControl::new());
        let backend = creation.backend.take().expect("backend 刚刚存入守卫");
        self.insert_instance(TerminalInstance {
            id: terminal_id.clone(),
            profile_id,
            display_name,
            group_override,
            owner,
            creator,
            terminal_type,
            extra_startup_params,
            extra_startup_mode,
            current_directory: startup_path.clone(),
            backend,
            output_buffer: output_buffer.clone(),
            output_flow: output_flow.clone(),
            current_rows: init_rows,
            current_cols: init_cols,
            takeover: Default::default(),
        });
        creation.inserted = true;
        creation.stage = "init-commands";
        schedule_delayed_input(
            self.instances.clone(),
            terminal_id.clone(),
            init_commands,
            log_prefix,
        );

        creation.stage = "start-forwarder";
        let backend_reader = creation.reader.take().expect("reader 刚刚存入守卫");
        finalize_terminal_creation(
            self,
            backend_reader,
            &terminal_id,
            app,
            output_buffer,
            output_flow,
            output_buffer_mode,
            log_prefix,
            boot_prefix,
        );
        creation.commit();
        Ok(terminal_id)
    }

    pub fn create_terminal(
        &self,
        profile_id: &str,
        display_name: Option<&str>,
        extra_startup_params: Option<&str>,
        extra_startup_mode: Option<&str>,
        initial_rows: u16,
        initial_cols: u16,
        startup_path_override: Option<&str>,
        // 历史会话恢复：命令没有模型引用时补一份只含 hooks 的临时 `--settings`。
        // 普通新建终端不传，行为保持不变。
        inject_claude_hooks: bool,
        app: AppHandle,
        owner: TerminalOwner,
        creator: TerminalCreator,
    ) -> Result<String, String> {
        let terminal_id = Uuid::new_v4().to_string();
        log_debug(&format!(
            "[create] start, id={}, profile_id={}",
            terminal_id, profile_id
        ));

        // Load profile settings
        let profile = ProfileService::get_profile(profile_id).ok();
        let display_name = display_name
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
            .or_else(|| profile.as_ref().map(|p| p.name.clone()))
            .unwrap_or_default();
        let terminal_type = profile
            .as_ref()
            .map_or(default_terminal_type(), |p| p.terminal_type.as_str());
        let terminal_type = if !cfg!(windows) && matches!(terminal_type, "powershell" | "cmd") { "bash" } else { terminal_type };
        let profile_startup_path = profile.as_ref().and_then(ProfileService::effective_startup_path);
        let startup_path_override = startup_path_override
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .filter(|path| std::path::Path::new(path).is_dir())
            .map(str::to_string);
        let startup_path = startup_path_override.or(profile_startup_path);
        let startup_commands: Vec<String> = profile
            .as_ref()
            .map(|p| p.startup_commands.clone())
            .unwrap_or_default();
        let startup_commands =
            apply_extra_startup_params(startup_commands, extra_startup_params, extra_startup_mode);
        // 引用展开（apply 后 / build 前）：`__TB_CLAUDE_REF__` 开头的命令在这里
        // 生成一次性临时 --settings 文件并替换为新路径。不含引用的命令原样返回。
        // 展开失败即拒绝启动，并清理本 terminal_id 已登记的临时文件。
        let startup_commands = match crate::services::llm_provider_service::expand_claude_refs_in_commands_with_cwd(
            startup_commands,
            &terminal_id,
            startup_path.as_deref(),
        ) {
            Ok(commands) => commands,
            Err(error) => {
                crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(&terminal_id);
                log_debug(&format!(
                    "[create] FAILED, id={}, type={}, stage=expand-claude-ref, error={}",
                    terminal_id, terminal_type, error
                ));
                return Err(error);
            }
        };
        // 历史会话恢复的命令没有模型引用，按调用方要求补一份只含 hooks 的
        // 临时 settings，否则恢复出来的会话收不到 Hook 桥接的事件。
        let startup_commands = if inject_claude_hooks {
            match crate::services::llm_provider_service::inject_managed_hooks_in_commands(
                startup_commands,
                &terminal_id,
                terminal_type,
            ) {
                Ok(commands) => commands,
                Err(error) => {
                    crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(&terminal_id);
                    log_debug(&format!(
                        "[create] FAILED, id={}, type={}, stage=inject-hooks, error={}",
                        terminal_id, terminal_type, error
                    ));
                    return Err(error);
                }
            }
        } else {
            startup_commands
        };
        let profile_env: Vec<(String, String)> = profile
            .as_ref()
            .map(|p| {
                p.environment_variables
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            })
            .unwrap_or_default();
        crate::boot_log(format!(
            "[create_terminal] start type={} profile={}",
            terminal_type, profile_id
        ));
        let (init_rows, init_cols) = resolve_terminal_size(initial_rows, initial_cols);
        // 先把可能失败的启动命令构造做完，再进入创建事务：失败时不存在已 spawn
        // 的 PTY 或已插入的实例需要回滚。
        let init_commands = build_init_commands(terminal_type, startup_commands, profile.as_ref())
            .map_err(|error| {
                log_debug(&format!(
                    "[create] FAILED, id={}, type={}, stage=build-init-commands, error={}",
                    terminal_id, terminal_type, error
                ));
                error
            })?;

        self.spawn_terminal(
            NewTerminalSpec {
                terminal_id,
                profile_id: profile_id.to_string(),
                display_name,
                group_override: None,
                owner,
                creator,
                extra_startup_params: extra_startup_params.map(str::to_string),
                extra_startup_mode: extra_startup_mode.map(str::to_string),
                terminal_type: terminal_type.to_string(),
                startup_path,
                profile_env,
                init_commands,
                init_rows,
                init_cols,
                log_prefix: "create",
                boot_prefix: "create_terminal",
            },
            app,
        )
    }

    pub fn write_to_terminal(
        &self,
        id: &str,
        data: &str,
        actor: TerminalActor,
    ) -> Result<(), String> {
        self.authorize(id, actor, TerminalAction::Input)
            .map_err(|error| error.to_string())?;
        // 旧页面或共享会话的其他客户端仍可能发送 XTVERSION 回包，在写入 PTY 前兜底。
        if is_xterm_version_reply(data)
            && (actor == TerminalActor::Web || SettingsService::share_sessions_enabled())
        {
            return Ok(());
        }
        // 全局锁内只取共享写句柄；可能无限阻塞的 write_all 必须在锁外执行，
        // 否则单终端输入管道堵塞会冻结全部终端（审查 H-2）。
        let handle = {
            let instances = self.lock_instances();
            instances
                .get(id)
                .ok_or_else(|| TerminalAccessError::NotFound.to_string())?
                .backend
                .input_handle()
                .ok_or_else(|| "Terminal writer not available".to_string())?
        };
        handle.write_input(data.as_bytes())
    }

    pub fn update_terminal_display_name(
        &self,
        id: &str,
        display_name: &str,
        actor: TerminalActor,
    ) -> Result<(), String> {
        let display_name = display_name.trim();
        if display_name.is_empty() {
            return Err("终端名称不能为空".to_string());
        }
        self.authorize(id, actor, TerminalAction::RenameMetadata)
            .map_err(|error| error.to_string())?;

        let changed = {
            let mut instances = self.lock_instances();
            let instance = instances
                .get_mut(id)
                .ok_or_else(|| TerminalAccessError::NotFound.to_string())?;
            if instance.display_name == display_name {
                false
            } else {
                instance.display_name = display_name.to_string();
                true
            }
        };
        if changed {
            self.notify_sessions_changed();
        }
        Ok(())
    }

    pub fn resize_terminal(
        &self,
        id: &str,
        rows: u16,
        cols: u16,
        allow_shrink: bool,
        actor: TerminalActor,
    ) -> Result<(), String> {
        self.authorize(id, actor, TerminalAction::Resize)
            .map_err(|error| error.to_string())?;
        // 与 web/ws.rs 的 Resize 处理对齐：clamp 到 1..=500，避免 0 或异常尺寸
        // 传入 ConPTY 触发底层异常（前端在布局过渡帧可能短暂算出 0）。
        let rows = rows.clamp(1, 500);
        let cols = cols.clamp(1, 500);
        let mut instances = self.lock_instances();
        let instance = instances
            .get_mut(id)
            .ok_or_else(|| TerminalAccessError::NotFound.to_string())?;
        let requested = crate::models::TerminalSize::new(rows, cols);
        if instance.takeover.desktop_resize(requested).is_none() {
            return Ok(());
        }
        let (new_rows, new_cols) = if allow_shrink {
            (rows, cols)
        } else {
            // Only grow — prevents a small web/mobile client from shrinking
            // the PTY and affecting the desktop viewer.
            (
                std::cmp::max(instance.current_rows, rows),
                std::cmp::max(instance.current_cols, cols),
            )
        };
        instance.resize_viewport(crate::models::TerminalSize::new(new_rows, new_cols), None)
    }

    /// 手机连接在首次 resize 时取得尺寸控制权；电脑连接只登记恢复尺寸。
    pub fn resize_web_terminal(
        &self, app: &AppHandle, id: &str, connection: &str,
        rows: u16, cols: u16, mobile: bool,
    ) -> Result<(), String> {
        if !mobile {
            return self.resize_terminal(id, rows, cols, true, TerminalActor::Web);
        }
        self.authorize(id, TerminalActor::Web, TerminalAction::Resize)
            .map_err(|error| error.to_string())?;
        let mut instances = self.lock_instances();
        let instance = instances.get_mut(id).ok_or_else(|| TerminalAccessError::NotFound.to_string())?;
        let size = crate::models::TerminalSize::new(rows, cols);
        let current = crate::models::TerminalSize::new(instance.current_rows, instance.current_cols);
        let mut takeover = instance.takeover.clone();
        takeover.mobile_resize(connection, size, current);
        instance.resize_viewport(size, Some((crate::models::TerminalViewport { size, takeover: true }, app)))?;
        instance.takeover = takeover;
        Ok(())
    }

    /// 与普通输出订阅数量无关：电脑仍在查看时，最后一个手机离开也必须恢复。
    pub fn release_web_takeover(&self, app: &AppHandle, id: &str, connection: &str) {
        let mut instances = self.lock_instances();
        let Some(instance) = instances.get_mut(id) else { return; };
        let Some(viewport) = instance.takeover.release(connection) else { return; };
        if let Err(error) = instance.resize_viewport(viewport.size, Some((viewport, app))) {
            eprintln!("[terminal] Failed to restore viewport for {}: {}", id, error);
        }
    }

    /// 渲染流控回执。桌面端流控仅追踪桌面 WebView2 消费进度；非 Pc 发起的回执
    /// 经授权校验后直接返回 `Ok(())`，避免影响桌面流控状态。
    pub fn acknowledge_terminal_output(
        &self,
        app: &AppHandle,
        id: &str,
        char_count: u32,
        actor: TerminalActor,
    ) -> Result<(), String> {
        self.authorize(id, actor, TerminalAction::View)
            .map_err(|error| error.to_string())?;
        if actor != TerminalActor::Pc {
            return Ok(());
        }
        let output_flow = {
            let instances = self.lock_instances();
            instances
                .get(id)
                .ok_or_else(|| TerminalAccessError::NotFound.to_string())?
                .output_flow
                .clone()
        };
        if output_flow.acknowledge(char_count as usize) {
            let _ = app.emit(&format!("terminal_output_resync_{}", id), ());
        }
        Ok(())
    }

    pub fn terminal_loading_mode(
        &self,
        id: &str,
        actor: TerminalActor,
    ) -> Result<&'static str, String> {
        self.authorize(id, actor, TerminalAction::View)
            .map_err(|error| error.to_string())?;
        let instances = self.lock_instances();
        let instance = instances
            .get(id)
            .ok_or_else(|| TerminalAccessError::NotFound.to_string())?;
        Ok(instance.backend.loading_mode())
    }

    pub fn drain_terminal_output(&self, id: &str, actor: TerminalActor) -> Result<String, String> {
        self.authorize(id, actor, TerminalAction::View)
            .map_err(|error| error.to_string())?;
        let (buf_arc, output_flow) = {
            let instances = self.lock_instances();
            let instance = instances
                .get(id)
                .ok_or_else(|| TerminalAccessError::NotFound.to_string())?;
            (instance.output_buffer.clone(), instance.output_flow.clone())
        };
        let mut buffer = buf_arc.lock().unwrap_or_else(|e| e.into_inner());
        // This command is the desktop attachment handshake: the lock makes the
        // returned startup snapshot and all later live events mutually exclusive.
        let snapshot = buffer.snapshot_and_attach();
        output_flow.reset();
        Ok(snapshot)
    }

    pub fn peek_terminal_output(&self, id: &str, actor: TerminalActor) -> Result<String, String> {
        self.authorize(id, actor, TerminalAction::View)
            .map_err(|error| error.to_string())?;
        let buf_arc = self.output_buffer_arc(id)?;
        let buffer = buf_arc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(buffer.collect())
    }

    pub fn subscribe_web_output(
        &self, id: &str, web: &WebServiceState, limit: usize,
    ) -> Result<Option<(String, tokio::sync::mpsc::Receiver<crate::services::web_service::WebTerminalEvent>, Vec<TerminalReplayFrame>, crate::models::TerminalViewport, std::sync::Arc<std::sync::atomic::AtomicBool>)>, TerminalAccessError> {
        self.authorize(id, TerminalActor::Web, TerminalAction::View)?;
        let instances = self.lock_instances();
        let instance = instances.get(id).ok_or(TerminalAccessError::NotFound)?;
        let buffer = instance.output_buffer.lock().unwrap_or_else(|e| e.into_inner());
        let viewport = instance.takeover.viewport(crate::models::TerminalSize::new(instance.current_rows, instance.current_cols));
        Ok(web.subscribe_within_limit(id, limit).map(|(subscription, receiver, overflowed)| (subscription, receiver, buffer.replay_frames(), viewport, overflowed)))
    }

    /// 关闭终端的唯一入口（含授权）。成功后由 `teardown_terminal` 释放资源，
    /// 并对每个终端恰好发送一次 `terminal-closed` 与 session change。
    ///
    /// `NotFound` 的呈现由调用方决定：桌面端视为幂等成功，REST 映射为 404。
    pub fn close_terminal(
        &self,
        app: &AppHandle,
        id: &str,
        actor: TerminalActor,
        reason: TerminalCloseReason,
    ) -> Result<(), TerminalAccessError> {
        self.authorize(id, actor, TerminalAction::Close)?;
        // teardown 幂等：并发的自然退出可能已经先收尾，那同样算关闭成功。
        teardown_terminal(app, id, reason);
        Ok(())
    }

    /// 应用退出：原子取走全部实例，随后在锁外只发终止信号而不 wait，
    /// 保证退出流程不会被 `child.wait()` 阻塞。
    ///
    /// 窗口即将销毁，因此不发送 `terminal-closed` / session change。
    pub fn shutdown_all_terminals(&self, app: &AppHandle) {
        let instances: Vec<TerminalInstance> = {
            let mut map = self.lock_instances();
            map.drain().map(|(_, instance)| instance).collect()
        };
        if instances.is_empty() {
            return;
        }
        log_debug(&format!(
            "[teardown] start, count={}, reason={}",
            instances.len(),
            TerminalCloseReason::AppShutdown.as_str()
        ));
        let web_state = app.state::<WebServiceState>();
        let ssh_service = app.state::<SshSessionService>();
        for mut instance in instances {
            ClaudeHookService::unregister_terminal(&instance.id);
            crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(&instance.id);
            ssh_service.close_session(&instance.id);
            web_state.close_all(&instance.id);
            instance.output_flow.close();
            instance.backend.kill_without_wait();
        }
    }

    pub fn create_blank_terminal(
        &self,
        terminal_type: &str,
        display_name: Option<&str>,
        group_override: Option<&str>,
        initial_rows: u16,
        initial_cols: u16,
        startup_path: Option<&str>,
        // 排在 shell 启动命令之后、同一批次写入的额外命令（如 `claude --resume`）。
        initial_command: Option<&str>,
        // 历史会话恢复：没有模型引用的 Claude 命令补一份只含 hooks 的临时
        // `--settings`。普通空白终端不传，行为保持不变。
        inject_claude_hooks: bool,
        app: AppHandle,
        owner: TerminalOwner,
        creator: TerminalCreator,
    ) -> Result<String, String> {
        let terminal_id = Uuid::new_v4().to_string();
        log_debug(&format!(
            "[create-blank] start, id={}, type={}",
            terminal_id, terminal_type
        ));
        crate::boot_log(format!(
            "[create_blank_terminal] start type={}",
            terminal_type
        ));
        let startup_path = startup_path
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .filter(|path| std::path::Path::new(path).is_dir())
            .map(str::to_string);

        // Blank terminals only support cmd and powershell;
        // ssh/docker/k8s require connection parameters from a profile
        let effective_type = match terminal_type {
            "bash" => "bash",
            "sh" => "sh",
            "zsh" => "zsh",
            "cmd" if cfg!(windows) => "cmd",
            "powershell" => "powershell",
            "pwsh" => "pwsh",
            _ => default_terminal_type(),
        };
        let display_name = display_name
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| match effective_type {
                "cmd" => "CMD".to_string(),
                "pwsh" => "PowerShell 7".to_string(),
                _ => "PowerShell".to_string(),
            });
        let (init_rows, init_cols) = resolve_terminal_size(initial_rows, initial_cols);
        // For "cmd" type: cmd.exe is already the base shell, no command needed.
        // For "powershell" type: start powershell.exe (Windows PowerShell 5.x).
        // For "pwsh" type: need to start pwsh.exe (PowerShell 7.x) — 定位可能失败，
        // 因此必须在进入创建事务之前完成，避免回滚已 spawn 的 PTY。
        let mut init_commands = match effective_type {
            "cmd" => Vec::new(),
            "bash" | "sh" | "zsh" => vec![local_shell_command(effective_type)],
            "pwsh" => vec![resolve_pwsh_exe().map_err(|error| {
                log_debug(&format!(
                    "[create-blank] FAILED, id={}, type={}, stage=resolve-pwsh, error={}",
                    terminal_id, effective_type, error
                ));
                error
            })?],
            _ => vec![local_shell_command(default_shell_command())],
        };
        // 额外命令与 shell 启动命令走同一批次延迟写入：单独 writeToTerminal 会抢在
        // powershell.exe 之前落到 cmd 基座上，等 TUI 接管后残余文本就打进输入框了。
        if let Some(command) = initial_command
            .map(str::trim)
            .filter(|command| !command.is_empty())
        {
            // 引用展开先于校验：展开后的最终命令再过 reject，防注入。
            let command = match crate::services::llm_provider_service::expand_leading_claude_ref_with_cwd(
                command,
                &terminal_id,
                startup_path.as_deref(),
            ) {
                Ok(expanded) => expanded,
                Err(error) => {
                    crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(&terminal_id);
                    log_debug(&format!(
                        "[create-blank] FAILED, id={}, type={}, stage=expand-claude-ref, error={}",
                        terminal_id, effective_type, error
                    ));
                    return Err(error);
                }
            };
            // 历史会话恢复（`claude ... --resume`）按调用方要求补一份只含 hooks
            // 的临时 settings，让会话事件能回到 TerminalBuddy。
            let command = if inject_claude_hooks {
                match crate::services::llm_provider_service::inject_managed_hooks(
                    command,
                    &terminal_id,
                    effective_type,
                ) {
                    Ok(injected) => injected,
                    Err(error) => {
                        crate::services::llm_provider_service::cleanup_temp_settings_for_terminal(&terminal_id);
                        log_debug(&format!(
                            "[create-blank] FAILED, id={}, type={}, stage=inject-hooks, error={}",
                            terminal_id, effective_type, error
                        ));
                        return Err(error);
                    }
                }
            } else {
                command
            };
            reject_control_chars("启动命令", &command)?;
            init_commands.push(command);
        }

        self.spawn_terminal(
            NewTerminalSpec {
                terminal_id,
                profile_id: String::new(),
                display_name,
                group_override: group_override
                    .map(str::trim)
                    .filter(|group| !group.is_empty())
                    .map(str::to_string),
                owner,
                creator,
                // 保留原始启动命令，摘要生成前及刷新页面后也能识别工具和模型。
                extra_startup_params: initial_command
                    .map(str::trim)
                    .filter(|command| !command.is_empty())
                    .map(str::to_string),
                extra_startup_mode: initial_command
                    .filter(|command| !command.trim().is_empty())
                    .map(|_| "independent".to_string()),
                terminal_type: effective_type.to_string(),
                startup_path,
                profile_env: Vec::new(),
                init_commands,
                init_rows,
                init_cols,
                log_prefix: "create-blank",
                boot_prefix: "create_blank_terminal",
            },
            app,
        )
    }

    /// 默认终端 handoff 会话的唯一创建入口（`EstablishPtyHandoff` 回调进）。
    ///
    /// 后端管道/句柄已就绪，无 profile、无 init_commands、不注册 Claude hook
    /// （客户端不是我们 spawn 的）。创建路径只剩 insert + 起转发，无 spawn 失败点，
    /// 不再走 `TerminalCreation` 守卫。
    #[cfg(feature = "desktop")]
    pub fn create_handoff_terminal(
        &self,
        mut handoff: HandoffPty,
        reader: Box<dyn Read + Send>,
        display_name: &str,
        init_rows: u16,
        init_cols: u16,
        app: AppHandle,
    ) -> Result<String, String> {
        let terminal_id = Uuid::new_v4().to_string();
        log_debug(&format!(
            "[create-handoff] start, id={}, name={}, size={}x{}",
            terminal_id, display_name, init_cols, init_rows
        ));
        let output_buffer = Arc::new(Mutex::new(TerminalOutputBuffer::new(init_rows, init_cols)));
        let output_flow = Arc::new(OutputFlowControl::new());
        crate::services::terminal_task_service::prepare_launch(
            &terminal_id, default_terminal_type(), None, &[], Vec::new(),
        );
        // 会话管道已就绪，立刻放掉 reference 保活句柄（等价于 Windows Terminal
        // 的 ConptyReleasePseudoConsole）：否则 conhost 在最后一个客户端断开后
        // 仍不退出，输出管道不 EOF，`.bat` 末尾 `pause` 按任意键后页签会一直挂着。
        // 客户端（cmd.exe 等）退出后 conhost 自行退出 → 读取线程 EOF → 走统一
        // teardown，tab 随之关闭。
        handoff.release_reference();
        self.insert_instance(TerminalInstance {
            id: terminal_id.clone(),
            profile_id: String::new(),
            display_name: display_name.to_string(),
            group_override: None,
            owner: TerminalOwner::Pc,
            creator: TerminalCreator::Desktop,
            // handoff 的基座是 cmd.exe，与下方 terminal-created 事件的 "cmd" 一致
            terminal_type: "cmd".to_string(),
            extra_startup_params: None,
            extra_startup_mode: None,
            // handoff 会话接管的是外部已运行的终端，无从得知其目录，等前端 cd 检测后上报。
            current_directory: None,
            backend: TerminalBackend::Handoff(handoff),
            output_buffer: output_buffer.clone(),
            output_flow: output_flow.clone(),
            current_rows: init_rows,
            current_cols: init_cols,
            takeover: Default::default(),
        });
        finalize_terminal_creation(
            self,
            reader,
            &terminal_id,
            app.clone(),
            output_buffer,
            output_flow,
            TerminalOutputBufferMode::Default,
            "create-handoff",
            "create_handoff_terminal",
        );
        // 唤起主窗口：双击 bat 等场景下窗口可能最小化、藏在托盘或被压在后台，
        // handoff 是用户刚发起的本地动作，必须把窗口带到前台，否则 bat 会在
        // 看不见的会话里跑（冷启动路径由 page load 后的 reveal_main_window 兜底）。
        crate::show_main_window(&app);
        // 通知前端建 tab 并激活（activate=true：handoff 是用户刚发起的本地动作，
        // 与 Web 端建终端「不抢焦点」的行为区分开）。
        let _ = app.emit(
            "terminal-created",
            serde_json::json!({
                "id": terminal_id,
                "profileId": "",
                "profileName": display_name,
                "terminalType": "cmd",
                "owner": "pc",
                "activate": true,
            }),
        );
        Ok(terminal_id)
    }
}

#[cfg(test)]
mod input_tests {
    use super::is_xterm_version_reply;

    #[test]
    fn recognizes_standalone_xterm_version_reply() {
        assert!(is_xterm_version_reply("\x1bP>|xterm.js(6.1.0-beta.337)\x1b\\"));
        assert!(is_xterm_version_reply("\x1bP>|xterm.js(6.1.0)\x1b\\"));
    }

    #[test]
    fn preserves_text_and_other_terminal_input() {
        for data in [
            ">|xterm.js(6.1.0-beta.337)",
            "\x1bP>|xterm.js(6.1.0-beta.337)",
            "\x1bP>|xterm.js(6.1.0-beta.337)\x1b\\\r",
            "\x1b[200~>|xterm.js(6.1.0-beta.337)\x1b[201~",
            "\x1bP>|tmux(3.5)\x1b\\",
            "\x1b[?0u",
        ] {
            assert!(!is_xterm_version_reply(data), "{data:?}");
        }
    }
}
