# 架构地图

## 运行形态

- Windows 桌面：`desktop` feature → [desktop.rs](../terminal-buddy/src-tauri/src/desktop.rs)，Tauri/WebView2，托盘、DPAPI、WinRT 通知和默认终端 COM Handoff。
- Linux 无头：`--no-default-features --features server` → [server_main.rs](../terminal-buddy/src-tauri/src/server_main.rs)，经 [runtime.rs](../terminal-buddy/src-tauri/src/runtime.rs) 提供无头 `AppHandle` 与 `EventBus`，使用 AES-GCM 和 `/api/auth/setup`。
- 前端：同一套 React 代码，`npm run build` 产出 `dist/`，`npm run build:web:desktop` 产出 `dist-web/`。桌面 Release 内嵌完整网页；服务端和容器直接托管目录。[Vite 配置](../terminal-buddy/vite.config.ts)为 browser 模式将 Tauri API 切到 `services/browser/`。
- 浏览器桥接：`POST /api/desktop/invoke/{command}`；长任务返回 `$jobId` 再轮询 `/api/desktop/jobs/{id}`。`/ws/events` 推送事件，`/ws/terminal/{id}` 传输终端数据。Android 按 [Web 路由表](../terminal-buddy/src-tauri/src/web/server.rs) 使用 REST/WS，不依赖浏览器桥接运行原生聊天。

## 任务定位

下列 Rust 路径相对 [`terminal-buddy/src-tauri/src/`](../terminal-buddy/src-tauri/src/)；前端路径相对 [`terminal-buddy/src/`](../terminal-buddy/src/)。

| 域 | Rust | 前端 |
| --- | --- | --- |
| 终端与权限 | `commands/terminal.rs`、`models/terminal_access.rs`、`services/vscode_terminal_service.rs` | `stores/slices/{sessions,tabs}Slice.ts` |
| Web 文件 / 桌面命令 | `web/handlers/desktop_handler.rs`、`desktop_dispatch.rs`（同目录） | `services/browser/`、`components/remote/` |
| Git / 项目范围 | `web/handlers/mod.rs::ensure_project_scope`；REST 与浏览器 Git 共用仓库互斥锁（忙返回 409） | `services/tauri/` |
| 原生对话 | `models/ai_chat.rs`、`services/ai_chat_service/`、`services/ai_chat_acp.rs` | `components/agent-chat/`、`stores/slices/agentChatSlice.ts` |
| 接力 / 通知 / 调度 | `services/terminal_agent_relay/`、`services/app_notification_service.rs`、`web/claude_hook_server.rs`、`services/scheduled_task_service/` | `components/scheduled-tasks/`、`components/shell/ScheduledTasksStatusEntry.tsx` |
| 主题与模板 | `services/settings_service.rs`、`models/settings.rs` | `data/commandTemplates.ts`、`data/terminalSuggestions.ts`；主题为 `<html>` 的 `data-theme` / `data-skin` |

## Web 与权限

- [服务启动、路由与中间件](../terminal-buddy/src-tauri/src/web/server.rs) 是 JWT、登录限流及超时行为的入口。主页和 SPA 路由 `Cache-Control: no-store`，避免回滚后加载旧入口。
- [终端权限矩阵](../terminal-buddy/src-tauri/src/models/terminal_access.rs) 统一判断 PC 与 Web；共享关闭时 Web 仅能访问 Web 终端，PC 可只读查看 Web 终端。Web 无论是否共享均不能关闭 PC 终端。WS 在升级前校验并在连接期间复查。
- 项目 Git、原生 AI、历史导出受已登记项目范围约束；文件管理器可以访问服务进程有权访问的目录，不是项目沙箱。Web 保存项目时不得把盘根、系统目录或用户家目录登记为项目。
- Claude HTTP Hook 监听本机，随终端启动注入临时 `--settings`，不会要求用户手工安装全局 Hook。通知渠道、决策与会话事件的区分见 [AI API](guides/原生AI会话API.md)。

## 数据定位

[路径解析](../terminal-buddy/src-tauri/src/services/path_service.rs)：基础目录优先 `$TERMINAL_BUDDY_DATA_DIR`，否则取系统配置目录下的 `TerminalBuddy/`。`settings.json` 固定在基础目录；其他应用数据跟随 `settings.dataPath`（未配置则使用基础目录）。

| 数据 | 位置 / 机制 |
| --- | --- |
| 项目、连接、模板与供应商 | `projects.json`、`Profiles/`、`command_templates.json`、`llm_providers.json`、`codex_providers.json`；字段以模型和各 service 为准 |
| 前端共享状态 | `ClientData/`；`saved_tabs` 在浏览器映射为 `web_saved_tabs`，另有 `file_nav`、`settings`、`theme`、`cmd_overrides`、`cmd_custom`；旧本地存储由 `utils/migration.ts` 一次性迁移 |
| 会话与调度 | `AiSessions/`、`ScheduledTasks/`、`TaskSessions/`、`agent_session_registry.json`（兼容旧 `claude_session_registry.json`） |
| 索引和应用文档 | `terminal_buddy.db`（SQLite WAL）：Claude/Codex 历史索引、`app_documents`（含命令历史）、Docker Claude 配置 |
| 认证与加密 | `jwt.key` 是签名密钥；`server.key` 用于本地 AES-GCM。Windows 桌面敏感字段使用 DPAPI，不能假定换机器后可解密。实现见 [crypto_service.rs](../terminal-buddy/src-tauri/src/services/crypto_service.rs) |
