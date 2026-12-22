# 原生 AI 会话 API

原生会话通过结构化协议执行，不解析 PTY。Claude 用驻留 `stream-json`，Codex 用 `app-server`，Antigravity 用 `agy acp`（可在会话内更新 ACP 配置）。它和[终端接力](../specs/2026-11-01--terminal-agent-chat-relay.md)有不同的 ID、提交与审批渠道。

**源码权威**：[所有路由](../../terminal-buddy/src-tauri/src/web/server.rs) · [请求与响应结构](../../terminal-buddy/src-tauri/src/models/ai_chat.rs) · [HTTP/WS handler](../../terminal-buddy/src-tauri/src/web/handlers/ai_chat_handler.rs) · [会话服务](../../terminal-buddy/src-tauri/src/services/ai_chat_service/) · [Android 客户端](../../android/README.md)。REST 使用现有 Web API 的 Bearer JWT；WS 查询参数 `token` 同样是凭据，勿记录其值。创建或恢复受已登记项目范围约束。

## 典型流程

| 操作 | 路由 |
| --- | --- |
| 选 Agent / 供应商 / 模型 | `GET /api/ai/catalog`，仅返回客户端可展示的目录，不返回密钥 |
| 查找 CLI 历史 | `GET /api/ai/history`；需要更新索引时调用 `POST /api/ai/history/rescan` |
| 列表、新建或恢复 | `GET` / `POST /api/ai/sessions`（新建指定 `provider`、`projectPath`，可选 `providerId`、`model`；历史恢复检查 `resumeSessionId` 与专用 Codex 恢复路由） |
| 完整快照与实时流 | `GET /api/ai/sessions/{id}`；`/ws/ai/{id}` 跟踪单会话，`/ws/ai` 跟踪全局会话通知 |

以下路径相对 `/api/ai/sessions/{id}`：

| 操作 | 请求与语义 |
| --- | --- |
| 发送 | `POST /messages`，`{text, requestId, steer?}`；默认排队，`steer` 请求原生插话 |
| 插话指定排队消息 | `POST /flush`，可指定 `requestId`；如果 worker 已退出，可从所选消息启动下一回合 |
| 修改 / 删除队列 | `PATCH /pending/{requestId}`（`{text}`）或 `DELETE /pending/{requestId}`；只允许未出队项 |
| 中断 / 强制结束 | `POST /stop` 请求停止后等待收尾；`POST /force-stop` 摘除旧 worker、清队列和审批，旧 worker 的晚到事件不得覆盖新状态 |
| 切换模型 / ACP 配置 | `POST /model` 或 `POST /config`；ACP 配置使用 `{configId, value}` |
| 答复审批 | `POST /approvals`，按 `approvalId` 回答；枚举和答案结构以 `AnswerAiApproval` 为准 |
| 删除会话 | `DELETE` 会话资源；迟到的 worker 事件不能重建已删会话 |

## 会话一致性

- `requestId` 持久化去重。删除队列项不销毁其去重记录；队列编辑必须与出队串行。普通中断与强制结束不可混用：前者可以保留待发项，后者清理它们。
- Codex 预热创建的空线程在首轮前没有可恢复的 rollout：首条消息直接调用 `turn/start`，收到 `turn/started` 确认后才持久化 thread ID；未发送消息就回收或重启时重新创建空线程。已有历史恢复失败时保留原 ID 与错误，不自动新建线程丢弃上下文。
- Claude/Codex 后续消息通常复用同一 worker；Codex 主回合完成不代表后台工具或子代理停止。要区分主回合、后台活动与真正空闲，不从文本猜测状态。
- 实时 `update` 帧的 `messages` 只包含新增或变化的正文；`removedMessageIds` 列出回溯或历史替换后已删除的消息 ID。客户端按 `revision` 丢弃旧帧，再应用删除与新增，不能只追加消息。旧服务端省略删除字段时按空列表兼容；HTTP 完整快照和操作响应也不能覆盖已收到的更高版本流式状态。
- 列表与完整会话是不同投影。客户端以服务端 `revision` 协调缓存、实时更新与重连快照，避免丢正文或用旧快照覆盖新状态。`desktopOpen` 只是进程内的桌面标签状态，不是持久字段。
- `todos`、`agents`、`usage` 是独立投影。`TodoWrite` 是整表快照，`Task*` 会增量维护或校准；`todo` 工具消息仍保留供恢复、正文不重复渲染。用量缺失不要用零冒充，区分本回合、会话累计和上下文窗口。
- 权限参数来源在 [ai_permission_service.rs](../../terminal-buddy/src-tauri/src/services/ai_permission_service.rs)；新增 Agent 或配置不要复制其他 Agent 的权限参数，也不要把实际供应商密钥放进目录或快照。

## 通知与决策

- 原生对话审批随会话同步并通过 `/approvals` 回答。服务端终端任务完成、失败及待确认决策走 App 通知，不要把终端决策提交到原生审批接口。
- `GET /api/notifications/decisions` 获取待决策快照；`POST /api/notifications/decisions/{id}/answer` 提交 `{answers}`。`/ws/notifications` 首帧为 `snapshot`（`decisions`），后续是 `event` 或 `heartbeat`，断线后以快照重新同步。见 [app_notification_handler.rs](../../terminal-buddy/src-tauri/src/web/handlers/app_notification_handler.rs)。
- WebSocket 掉线不等于任务停止。Android 用前台连接与 WorkManager 补偿，诊断从 `notifications/AiTaskMonitorService.kt`、`AiTaskSyncWorker.kt`、`AiNotificationDiagnostics.kt` 入手。

## 回归测试

原生 Agent 的范围以服务端目录为准，目前为 Claude、Codex、Antigravity。验证分两层，不能用协议夹具代替真实模型调用：

- `src-tauri/src/services/ai_chat_service/` 的测试覆盖结构化事件、预热/恢复、用量与任务投影，以及三种 Agent 共用的排队、去重、编辑/删除队列、插话、审批答复、停止/强制结束、旧 worker 隔离、权限归属、重启恢复、Plan 模式、清空上下文和分叉/回溯的数据投影。分叉/回溯的投影测试不等于验证模型侧上下文或 Git 文件恢复。
- `scripts/test-native-ai-session.mjs` 验证三种 Agent 的前端命令参数和流式消息合并（旧版本丢弃、重复帧、正文保留、尾部与非尾部消息更新）；配合现有 `test-session-history.mjs`、`test-subagent-drawer.mjs`、`test-tool-grouping.mjs` 等脚本使用。
- `scripts/smoke-ai-session-sync.mjs` 使用同样的本机隔离服务和密码文件，只需 `--url`、`--username`、`--workspace`、`--password-file` 参数；通过 Plan 模式生成消息后回溯，验证被动 WS 客户端无需重连即可删除旧消息并与完整快照一致，不启动 CLI、不消耗模型额度。
- `scripts/smoke-ai-chat.mjs` 是显式启用的真实 HTTP/WS 联调：预热后首条消息、请求去重、精简响应、流式增量、断线继续执行、重连完整快照、强制结束后新 worker 恢复上下文、普通中断、删除和 404。脚本使用随机标记检验模型是否保留上下文，同时只读隔离数据目录中的会话文件，确认原生 thread ID 保持不变且没有经 HTTP 泄漏。它不点击桌面或 Android 界面，不验证所有模型/账号组合，也不发起真实工具审批、子代理任务或 Git 文件回滚。

在 `terminal-buddy/` 执行前端测试和 `npx tsc --noEmit`；在 `terminal-buddy/src-tauri/` 分别执行 `cargo test --lib` 和 `cargo test --no-default-features --features server --lib`。Android 验证入口见 [Android 本地构建](../../android/README.md#本地构建与安装)。

### 真实 CLI 联调必须隔离

先创建全新的测试数据目录、空测试工作区和测试管理员密码文件，然后用独立服务启动（不要使用部署/发布脚本）：

- `TERMINAL_BUDDY_DATA_DIR`：测试数据目录的绝对路径。
- `TERMINAL_BUDDY_WORKSPACE_DIR`：空测试工作区的绝对路径，由服务端登记为项目。
- `TERMINAL_BUDDY_PASSWORD_FILE`：测试管理员密码文件的绝对路径；不要使用生产密码。
- `TERMINAL_BUDDY_USERNAME=native-test`、`TERMINAL_BUDDY_PORT=19610`。
- `TERMINAL_BUDDY_CLAUDE_HOOK_PORT=0`：由操作系统分配独立的回环监听端口，临时 Hook 配置会使用实际端口。不设时仍默认监听 `127.0.0.1:19601`；也可显式指定其他空闲端口。这样可与正在使用的桌面实例共存，无需关闭用户会话。

启动方式为 `npm run server:dev`。另开终端，在 `terminal-buddy/` 执行（路径替换为上面的隔离路径）：

```powershell
node scripts/smoke-ai-chat.mjs --allow-live `
  --url http://127.0.0.1:19610 --username native-test `
  --workspace <测试工作区绝对路径> --data-dir <测试数据目录绝对路径> `
  --password-file <测试密码文件绝对路径> --report <结果JSON绝对路径>
```

CLI 必须已安装且对应账号可用；`--allow-live` 明确允许使用现有 CLI 账号并消耗模型额度。默认验证全部三种 Agent，可用 `--agents claude,codex,antigravity` 选择子集，`--timeout-ms` 调整每轮等待上限。脚本只连接本机隔离端口，只清理自己新建的应用会话，不删除 CLI 自己保存的历史文件，不输出登录令牌。退出码非零表示至少一个 Agent 未通过，JSON 中保留已通过检查与失败阶段；测试完成后关闭独立服务，勿影响原桌面实例。
