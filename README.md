# TerminalBuddy

Windows 多终端工作台，提供完整网页界面、Linux 无头服务和 Android 原生客户端。可在同一工作台使用终端与分屏、SSH、文件与 Git、AI 会话及定时任务。

| 要做什么 | 从这里开始 |
| --- | --- |
| 在本仓库开发（含 AI 代理） | [AGENTS.md](AGENTS.md)：规则、代码入口、验证命令 |
| 安装或部署服务 | [部署与发布](DEPLOY_README.md) · [Android 构建](android/README.md) |
| 预览 PC 界面（无需后端） | [Mock 演示与功能截图](docs/guides/完整使用与配置指南.md#pc-演示与功能截图) |
| 使用桌面或网页工作台 | [使用与配置](docs/guides/完整使用与配置指南.md) |
| 查架构、接口和行为约束 | [文档索引](docs/README.md) |
| 查版本变化 | [更新日志](CHANGELOG.md) |

已有 Windows 安装包时，安装后在「项目与命令」添加项目或连接即可开始；从源码开发运行 `cd terminal-buddy`、`npm install`、`npm run tauri dev`。Linux 容器使用仓库根目录的 `compose.yaml`，启动前先检查挂载与权限；部署后的页面会引导首次初始化。

## 快速上手（PC）

1. 在左侧打开「项目与命令」，点击「+ 项目」添加工作目录，然后给项目添加 PowerShell、SSH 等连接配置。
2. 在列表打开连接启动终端。右键项目名称可选择启动方式或编辑项目；右键顶部会话标签可重命名或批量关闭，右键终端输出区则是复制、粘贴菜单。
3. 点击标题栏的分屏按钮可切换布局；分屏为空时，点击顶部会话标签把对应终端放入分屏。在左侧「文件与 Git」可浏览文件，在底部状态栏可打开 Git 历史和定时任务。

**先看演示？** 在仓库根目录运行以下命令，然后用桌面浏览器打开 `http://127.0.0.1:1450/`。这是桌面界面的 Mock 预览，无需启动 Tauri 或后端，所有示例均不连接真实服务。端口已被占用时，请先停止占用该端口的开发实例。

```bash
cd terminal-buddy
npm install
npm run dev:web:demo
```

![TerminalBuddy PC 主界面：项目与命令、会话标签和终端（Mock）](docs/images/desktop/01-overview.png)

[查看右键菜单、分屏、Git 和定时任务截图 →](docs/guides/完整使用与配置指南.md#pc-演示与功能截图)

[MIT 许可证](LICENSE)
