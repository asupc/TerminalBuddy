# TerminalBuddy

Windows 多终端工作台，提供完整网页界面、Linux 无头服务和 Android 原生客户端。可在同一工作台使用终端与分屏、SSH、文件与 Git、AI 会话及定时任务。

| 要做什么 | 从这里开始 |
| --- | --- |
| 在本仓库开发（含 AI 代理） | [AGENTS.md](AGENTS.md)：规则、代码入口、验证命令 |
| 安装或部署服务 | [部署与发布](DEPLOY_README.md) · [Android 构建](android/README.md) |
| 使用桌面或网页工作台 | [使用与配置](docs/guides/完整使用与配置指南.md) |
| 查架构、接口和行为约束 | [文档索引](docs/README.md) |
| 查版本变化 | [更新日志](CHANGELOG.md) |

已有 Windows 安装包时，安装后在「项目与命令」添加项目或连接即可开始；从源码开发运行 `cd terminal-buddy`、`npm install`、`npm run tauri dev`。Linux 容器使用仓库根目录的 `compose.yaml`，启动前先检查挂载与权限；部署后的页面会引导首次初始化。

![TerminalBuddy 主界面](docs/images/01-overview-main.png)

[MIT 许可证](LICENSE)
