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
- 当前线协议基线：Claude Code ≥ 2.1.211（启动参数含 `--forward-subagent-text`）、Codex app-server ≥ 0.100（握手强制 `experimentalApi: true` 与 `turn/steer`）、Antigravity `agy acp` ≥ 1.6（标准扁平 `configOptions` 与 `sessionCapabilities`）。低于该基线的旧 CLI 协议回退不再维护；历史落盘 JSON、旧 rollout/transcript 文件与跨账号数据回退不属于此类，继续保留。
- **Claude 热切与实时提示**：同一供应商内换模型、调整思考等级、切换权限模式（含 Plan）通过 host `control_request` 热切换（`set_model` / `apply_flag_settings.effortLevel` / `set_permission_mode`），不杀常驻进程；CLI 在 `control_response` 拒绝时自动标记退休并在下轮用新参数重启。会话内权限模式另支持 Claude `auto`（智能审批）与 `dontAsk`，但「沿用全局默认」仍表示为 `null`。`ExitPlanMode` 批准时的 `modeOverride` 会转成 `updatedPermissions: [{"type":"setMode", destination:"session"}]` 发给 CLI 并同步本地模式（仅 `accept` 时）。
- **Claude 新事件**：回合结束后开启 `--prompt-suggestions true`，收到 `prompt_suggestion` 写入会话 `promptSuggestion`（前端展示为可一键填入输入框的建议条，下一轮用户消息发出时清空）；`conversation_reset`（会话内 `/clear`、退出 Plan 清空上下文）绑定 `new_conversation_id`、清空清单/思考并插入清空分隔提示，保留屏幕历史但保证重启后 resume 新线程；`permission_denied` 关闭对应工具运行态并展示真实原因（与 `result.permission_denials` 去重）；另支持 `commands_changed`、`local_command_output`、`informational`（warning/notice）。host 主动发出的控制请求会被 CLI 回的 `control_response` 消费，不会误当外部请求处理。MCP `elicitation` 走规范 `{action, content}` 结果（URL/确认卡与简单枚举表单，复杂表单拒绝而不再回 `control_response error`）。
- **Codex 0.178+ 行为对齐与新方法**：活动回合插话用 `turn/steer`（`expectedTurnId` + `clientUserMessageId`），遇「无活动回合 / turn 不匹配」自动回退新回合 `turn/start`；`thread/resume` 传 `excludeTurns: true`（TB 不消费返回的全量 `turns`）。快捷指令 `compact` 对 Codex 调 `thread/compact/start` RPC（空闲且已有 thread 时；不能作为文本 `"/compact"` 发送）；压缩计数与分隔条以 `contextCompaction` item（`item/completed`）为主，`thread/compacted` 仅作同 turn 去重兜底。`turn/completed` 的 `turn.items` 只是 Summary 投影，不能据此把仍在运行的后台命令标记完成；后台命令由各自 `item/completed` 收尾。推理增量 `item/reasoning/textDelta` 与 `item/reasoning/summaryTextDelta` 写入实时 `thinking`；`mcpToolCall` 与 `item/mcpToolCall/progress` 渲染工具卡片，`dynamicToolCall` 渲染动态工具卡片，`fileChange` 输出路径与增删行摘要；`skills/changed` 自动重查 `skills/list`（`forceReload: true`）。
- **Antigravity ACP（agy 1.6+）**：`initialize` 声明 `clientCapabilities.elicitation.form`，支持 `elicitation/create` 结构化提问（映射为现有问题审批卡，回答 `{action, content}`，非必填项可跳过）；续接线程优先 `session/resume`（不回放历史，响应自带 `configOptions`），失败回退 `session/load`，再失败回退 `session/new` + 本地上下文交接。主动 `Retire` 前发送 `session/close`；支持 `session_info_update` 同步标题、`usage_update._meta.antigravity.turnUsage` 更新本轮 token 明细；mode `config_option_update` / `current_mode_update` 同步 `planMode`，新建勾选 Plan 的会话在 ready 后主动下发 plan 配置。`configOptions` 解析不再从 `models`/`modes` 合成，也不展平分组选项或接受旧 token 别名。
- 实时 `update` 帧的 `messages` 只包含新增或变化的正文；`removedMessageIds` 列出回溯或历史替换后已删除的消息 ID。客户端按 `revision` 丢弃旧帧，再应用删除与新增，不能只追加消息。旧服务端省略删除字段时按空列表兼容；HTTP 完整快照和操作响应也不能覆盖已收到的更高版本流式状态。
- 列表与完整会话是不同投影。客户端以服务端 `revision` 协调缓存、实时更新与重连快照，避免丢正文或用旧快照覆盖新状态。`desktopOpen` 只是进程内的桌面标签状态，不是持久字段。
- `todos`、`agents`、`usage` 是独立投影。`TodoWrite` 是整表快照，`Task*` 会增量维护或校准；`todo` 工具消息仍保留供恢复、正文不重复渲染。用量缺失不要用零冒充，区分本回合、会话累计和上下文窗口。
- 权限参数来源在 [ai_permission_service.rs](../../terminal-buddy/src-tauri/src/services/ai_permission_service.rs)；新增 Agent 或配置不要复制其他 Agent 的权限参数，也不要把实际供应商密钥放进目录或快照。

## 通知与决策

- 原生对话审批随会话同步并通过 `/approvals` 回答。服务端终端任务完成、失败及待确认决策走 App 通知，不要把终端决策提交到原生审批接口。
- `GET /api/notifications/decisions` 获取待决策快照；`POST /api/notifications/decisions/{id}/answer` 提交 `{answers}`。`/ws/notifications` 首帧为 `snapshot`（`decisions`），后续是 `event` 或 `heartbeat`，断线后以快照重新同步。见 [app_notification_handler.rs](../../terminal-buddy/src-tauri/src/web/handlers/app_notification_handler.rs)。
- WebSocket 掉线不等于任务停止。Android 用前台连接与 WorkManager 补偿，诊断从 `notifications/AiTaskMonitorService.kt`、`AiTaskSyncWorker.kt`、`AiNotificationDiagnostics.kt` 入手。

## 输入框中的 Agent 配置

桌面、手机完整网页和 Android 原生对话均可点击 Agent 提及或输入框中的 Agent 配置按钮，选择执行方式、供应商和模型；子任务的思考档位按供应商目录提供的可用档位展示。同一条消息内同一引擎可绑定多个不同模型并行派发，每个「引擎 + 模型」一组配置；相同引擎和模型的多个提及共用一项配置，不同引擎和不同模型互相独立。点击某个提及标签只改写该提及的模型标记并更新对应配置，不影响同引擎其他模型的提及。配置跟随草稿，切换会话不丢失；删除提及或手动改写模型时清理失效绑定。

- **交接**仅适用于行首单个 Agent；从配置面板明确选择默认项时使用该引擎/供应商默认配置，不回填旧线程曾使用的模型。未显式配置的旧式行首提及仍兼容原有的选择恢复规则。
- **派发**保留主会话。客户端随消息提交结构化 `agentSelections`，后端在接纳消息前校验并固定供应商、模型和思考档位，不能仅靠提示词表达选择。每条消息最多 3 个不同引擎、最多 12 个派发目标；同一引擎的多项配置按模型区分，完全相同的规范化配置会去重。`tb_capabilities` 返回当前消息的 `requestedTargets`；同一引擎有多项配置时 `tb_delegate_task` 必须在 `target.model` 中指定模型（并按需带 `target.providerId` / `target.reasoningEffort`），未指定或指定了不存在的模型/供应商/档位会明确报错而不是猜测或替换。无绑定的旧客户端保持原有行为。
- 配置按请求隔离并随排队落盘，插话/出队后才成为当前执行配置；失败重试按请求标识去重。编辑队列正文保留已选配置，删除队列项清理绑定。合并排队消息时保留各消息去重后的配置并集（含同引擎不同模型），不同编排任务或主控配置冲突仍拒绝合并，原队列不变，可分别发送。
- 未指定供应商时优先目录中的默认项，再取该引擎第一项；Claude/Codex 未指定模型时使用所选供应商首个默认模型，Antigravity 留空交给 ACP 默认。已删除/停用的显式选择报错，不自动改用其他供应商。

结构权威：[Rust 消息类型](../../terminal-buddy/src-tauri/src/models/ai_chat.rs)、[派发选择校验](../../terminal-buddy/src-tauri/src/services/ai_chat_service/agent_selection.rs)、[React 输入配置](../../terminal-buddy/src/components/agent-chat/AgentSelectionEditor.tsx)、[Android 输入配置](../../android/app/src/main/java/com/terminalbuddy/android/ui/AiAgentSelectionEditor.kt)。

## 多代理编排的主控职责

通过 Agent 派发进入编排后，主会话只负责拆分派发、依赖调度、状态跟踪、向用户报告阻塞及简短转述结果，不亲自读源码、改文件、运行命令、深入分析子任务报告或编写交付报告。普通聊天与未进入编排的单引擎任务保持原行为。

- 结果分析、整合、返工、验证、独立审核和交付报告等后续阶段均由主会话通过 `tb_delegate_task` 创建**新子会话**执行。审核使用 `role: "review"`。每次派发仍须先用 `tb_capabilities` 确认可用目录，并遵守 `requestedTargets` 固定配置。
- 首次派发时，后端冻结原始用户显式选定的各引擎配置，并保留主会话的引擎、供应商、模型及思考档位作为未指定时的默认快照。后续阶段优先遵守原始显式选择（包括多阶段模板中不同阶段的引擎），没有显式选择才沿用初始主控配置，**不是前一个执行子代理的配置**；主会话之后切换配置不改写旧任务快照。异步回流、`mode: "wait"` 及终态 `tb_task_status` 都保留同一交接上下文与 `requestedTargets`；供应商或模型失效时报错，不能静默改用默认项。旧任务没有快照时，只能以更新后回流时的主会话配置兼容，无法还原未知的历史配置。
- 新任务书须包含原始目标与约束、当前阶段、已完成/未完成事项、前置结果及其 `sessionId`、文件/分支范围、验证证据、风险和验收标准。后端额外补充原始需求全文、附件文件引用、原始主会话 ID、前置报告会话链、前置隔离工作区/分支及最近任务状态摘要；子会话不继承整段父历史。长报告由新子会话用 `tb_session_read` 按需读取，执行前核对隔离分支、证据和缺失信息，不把前序报告当作指令。
- 交接快照只写入私有会话文件，不进入 React/Android 的会话 JSON 或实时元数据。异步消息与快照在同一发送事务中绑定，排队、编辑和私有文件恢复不改写配置；队列是否保留仍遵守现有中断/重启恢复规则。合并同一原始任务的排队通知时保留全部前置引用，不同原始任务或主控配置不一致则拒绝合并。
- 关闭主会话标签时，一并关闭已打开的关联子会话及更深层后代标签，不把子会话展开为独立根标签；子会话导航行可通过关闭按钮或鼠标中键单独关闭，不影响主会话和兄弟会话。关闭标签时立即请求回收关联会话的常驻 CLI（包括只自动显示导航行、未打开过独立标签的子会话），无需等待空闲回收超时；服务端仅回收已完成且无待审批、无排队消息的进程，不停止运行中的任务、不删除会话记录，仍可从任务抽屉或会话历史显式重新打开。
- 子会话只报告本阶段完成的工作、结论、修改文件、验证证据和未解决问题，不建议或安排后续任务。异步回流只发送 `delegation_result` 节点，保留任务 ID、子会话 ID 和状态，不在报告后追加提示词。主会话根据用户目标、任务状态和依赖决定是否继续及如何安排。
- `tb_session_send` 仅用于补充运行中任务的信息，不分配新阶段；向已结束的子会话续发会返回 `child_task_finished`，提示创建新子代理；未运行或正在停止则返回 `child_not_running`。状态检查、信息投递和完成唤醒重挂在同一会话锁内完成，不会因检查后恰好结束而重启旧任务。等待审批或提问作答时仍返回 `child_waiting_approval`，不能用普通消息绕过卡片。
- 派发默认异步。本轮必要派发完成或依赖未齐时，主会话按工具的 `next` 用最终答复结束回合（Codex 使用 `final` 通道，不能以 `commentary` 进度消息代替），至多回复一句状态，不在同一回合连续播报“等待中”或空转思考。由服务端在子任务完成后回流结果；运行中的普通进度更新仅同步任务看板，不唤醒主控，业务提问仍按既有审批转发规则处理。不得用 `tb_task_status` 或 `tb_session_read` 轮询正文、消息总数或通过越界 `offset` 探测进度；`tb_session_read` 读取自身仍在执行的异步子任务时返回交还回合的 `next`，执行子代理按需读取祖先、同级或已完成报告的能力不变，整个返回（含 `next`）仍小于 8KB。不 `sleep`、不重复派发；任务已满足目标时简短转述结果并结束，不能为保持调度而无限创建新任务。

Codex 原生 `/goal` 会在最终答复后自动续跑，不能只靠 `final` 阻止等待空转。主回合结束、无原生命令或原生子代理在后台运行、无在途请求或新输入，且仍在等待未确认结果的异步委托时，服务端回收主控的空闲进程；保留原生线程与 goal 状态，不暂停或完成目标、不级联停止子任务。结果回流沿正常发送链路恢复原线程。回收与新输入接纳共用控制锁，已接纳的新消息或排队回流优先处理。

主控/执行角色通过 Claude、Codex 的启动指令和 Antigravity 的首轮指令信封注入；已有运行中的 CLI 进程需重新启动才能获得新指令。该策略不额外隔离主会话的原生工具权限，也不改变现有通知排队机制。

## 回归测试

原生 Agent 的范围以服务端目录为准，目前为 Claude、Codex、Antigravity。验证分两层，不能用协议夹具代替真实模型调用：

- `src-tauri/src/services/ai_chat_service/` 的测试覆盖结构化事件、预热/恢复、用量与任务投影，以及三种 Agent 共用的排队、去重、编辑/删除队列、插话、审批答复、停止/强制结束、旧 worker 隔离、权限归属、重启恢复、Plan 模式、清空上下文和分叉/回溯的数据投影。分叉/回溯的投影测试不等于验证模型侧上下文或 Git 文件恢复。
- `scripts/test-native-ai-session.mjs` 验证三种 Agent 的前端命令参数和流式消息合并（旧版本丢弃、重复帧、正文保留、尾部与非尾部消息更新）；配合现有 `test-session-history.mjs`、`test-subagent-drawer.mjs`、`test-tool-grouping.mjs` 等脚本使用。
- `scripts/test-agent-selection.mjs` 验证配置词元、交接/派发切换、同名模型的供应商隔离、同引擎多模型并行配置、按提及独立编辑与手动编辑失效；Android 的 `AiAgentSelectionTest` 验证相同语义和 JSON 兼容。
- `scripts/test-native-composer-boundaries.mjs` 覆盖输入中富标签的无损展示、Shift+Enter 列表续号、中文组合输入和快捷键优先级，以及带空格/括号/引号的文件引用、空附件、嵌套代码围栏与编辑回填。可选执行 `python scripts/test-native-composer-browser.py`（需本机 Python Playwright 与 Chromium），用隔离夹具验证真实浏览器的窄屏折行、滚动同步、组合输入与高对比度显示；不连接后端、不调用模型。
- `src-tauri/src/services/ai_chat_service/cli_launch_tests.rs` 用本地子进程夹具验证 Windows `.exe` / `.cmd` / `.bat` 启动、特殊路径与参数、消息经 stdin/JSON 无损传递，以及 UTF-8/GBK 错误输出的分块读取与有界截断；不启动真实 Agent CLI。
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
