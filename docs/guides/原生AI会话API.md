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
- Claude/Codex 后续消息通常复用同一 worker；Codex 主回合完成不代表后台工具或子代理停止。要区分主回合、后台活动与真正空闲，不从文本猜测状态。
- 列表与完整会话是不同投影。客户端以服务端 `revision` 协调缓存、实时更新与重连快照，避免丢正文或用旧快照覆盖新状态。`desktopOpen` 只是进程内的桌面标签状态，不是持久字段。
- `todos`、`agents`、`usage` 是独立投影。`TodoWrite` 是整表快照，`Task*` 会增量维护或校准；`todo` 工具消息仍保留供恢复、正文不重复渲染。用量缺失不要用零冒充，区分本回合、会话累计和上下文窗口。
- 权限参数来源在 [ai_permission_service.rs](../../terminal-buddy/src-tauri/src/services/ai_permission_service.rs)；新增 Agent 或配置不要复制其他 Agent 的权限参数，也不要把实际供应商密钥放进目录或快照。

## 通知与决策

- 原生对话审批随会话同步并通过 `/approvals` 回答。服务端终端任务完成、失败及待确认决策走 App 通知，不要把终端决策提交到原生审批接口。
- `GET /api/notifications/decisions` 获取待决策快照；`POST /api/notifications/decisions/{id}/answer` 提交 `{answers}`。`/ws/notifications` 首帧为 `snapshot`（`decisions`），后续是 `event` 或 `heartbeat`，断线后以快照重新同步。见 [app_notification_handler.rs](../../terminal-buddy/src-tauri/src/web/handlers/app_notification_handler.rs)。
- WebSocket 掉线不等于任务停止。Android 用前台连接与 WorkManager 补偿，诊断从 `notifications/AiTaskMonitorService.kt`、`AiTaskSyncWorker.kt`、`AiNotificationDiagnostics.kt` 入手。
