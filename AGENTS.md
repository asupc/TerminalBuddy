# AGENTS.md

先按任务定位源码，只读相关模块和契约；现行配置、路由、字段名以源码为准。规范描述的是应维持的行为：发现冲突时核对测试与调用方，不要把现状直接当作正确行为。文档入口：[docs/README.md](docs/README.md)。

## 代码地图

| 任务 | 入口（仓库相对路径） |
| --- | --- |
| 桌面 / 完整网页 UI | `terminal-buddy/src/`：React/TS；状态 `stores/appStore.ts`、`stores/slices/`；桥接 `services/tauri/`、`services/browser/` |
| Rust 桌面 / Linux 服务 | `terminal-buddy/src-tauri/src/`：入口 `desktop.rs` / `server_main.rs`；`commands/` → `services/` → `models/`；HTTP/WS 在 `web/` |
| Android | `android/`：Kotlin/Compose；[源码与构建入口](android/README.md) |
| 部署与打包 | `xcj/` 是日常入口，`scripts/` 存放 Windows 工具及部署辅助脚本；见[部署与发布](DEPLOY_README.md) |

**不要改动或重新接入 `terminal-buddy/web/`**：旧手机 SPA，已退役。手机浏览器用 `terminal-buddy/src/` 的完整网页构建；Rust 的 `src-tauri/src/web/` 仍在使用。`design/` 只存静态原型，不参与构建。

## 修改规则

- UI 文案用简体中文。TS 开启 strict、`noUnusedLocals`、`noUnusedParameters`。界面共享数据经 `readClientData` / `writeClientData` 持久化；不要新增用于存放共享数据的 `localStorage` 项。具体键与浏览器分流见[架构地图](docs/architecture.md)。
- Rust `desktop`（默认）与 `server` feature 互斥。共享模块使用 `crate::runtime` 的 `AppHandle` / `Manager` / `Emitter` / `async_runtime`；仅桌面命令加 `#[cfg(feature = "desktop")]`，通用命令用 `#[cfg_attr(feature = "desktop", tauri::command)]`。
- 新增或改名 Tauri 命令：`commands/` 定义 → `commands/mod.rs` 重导出 → `desktop.rs` 的 `generate_handler!` 注册；网页用到的还要同步 `web/handlers/desktop_dispatch.rs`（终端/权限敏感路径走 `desktop_handler.rs`）。`commands/workspace.rs` 的命令故意不注册桌面，保留浏览器兼容分支。Rust/TS JSON 用 camelCase，`commands/fs.rs::FileNode` 保持 snake_case。
- 终端权限统一用 `TerminalService::authorize(id, actor, action)`，禁止把按 `Pc` 身份实现的命令原样暴露给浏览器；浏览器显式使用 `TerminalActor::Web`。Git、原生 AI 会话和历史导出等项目操作走 `ensure_project_scope`；不要将其误用于替代文件管理器原有边界。
- 数据写入用 `PathService::require_data_dir()`，自定义目录不可用必须报错；不能用会回退的 `get_data_dir()` 写入。文件落盘用 `atomic_file::atomic_write`。阻塞 I/O、Git、历史扫描在命令侧用 `commands::claude_task` / `runtime::async_runtime::spawn_blocking`，在 axum handler 用 `tokio::task::spawn_blocking`。
- 不要未经补丁验证替换 `src-tauri/portable-pty-patched/`。Windows PTY 基座固定 `cmd.exe`，非 Windows 为 `$TERMINAL_BUDDY_SHELL`（默认 `/bin/bash`），所选 shell/SSH/Docker/K8s 命令通过 PTY writer 进入；RDP 是独立系统进程。
- 开发涉及时序、权限、持久化或跨端协议，先找现有测试，再改最小范围；协议改动检查 React 和 Android 消费端。文档只维护一个权威位置，往其他入口加链接，不粘贴副本。不要把部署、更新或发布脚本当成本地验证命令。

## 开发与验证

| 目录 | 命令 | 何时用 |
| --- | --- | --- |
| `terminal-buddy/` | `npm install`；`npm run tauri dev` | 初始化依赖；完整桌面开发 |
| 同上 | `npm run dev` / `npm run dev:web` | 仅 Vite / 完整网页模式；`127.0.0.1:1450`，后端代理 `TERMINAL_BUDDY_BACKEND`（默认 `http://127.0.0.1:9600`） |
| 同上 | `npm run dev:web:demo` / `npm run server:dev` | 网页演示 / 运行独立服务端（分别验证，不启动桌面） |
| 同上 | `npx tsc --noEmit`；`node scripts/test-*.mjs`（替换为实际文件） | 前端类型检查；按改动运行对应脚本 |
| 同上 | `python scripts/check-invoke-coverage.py` | 增删改命令或 `invoke()` |
| 同上 | `node scripts/smoke-web-server.mjs` | 对运行中的预览服务验证 HTTP/WS |
| `terminal-buddy/src-tauri/` | `cargo check`；`cargo test --lib` | Rust 改动；无关平台无法跑时说明限制 |
| 同上 | `cargo check --no-default-features --features server` | 共用模块、运行时、Web API 或服务端改动 |
| `android/` | `./gradlew :app:testDebugUnitTest :app:assembleDebug`（Windows 用 `.\gradlew.bat`） | Android 单测和构建 |

仅改文档时检查本地链接、锚点与命令是否和源码一致，运行 `git diff --check`；无需默认跑全量编译。
