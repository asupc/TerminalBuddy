# Android 客户端

Kotlin + Jetpack Compose，包名 `com.terminalbuddy.android`。同一 APK 默认简版，在「我的 → 界面模式」切换完整版。客户端连接 TerminalBuddy 服务端；原生对话、服务端终端和终端 Agent 接力是不同数据通道。

## 开发入口

文件相对 [`app/src/main/java/com/terminalbuddy/android/`](app/src/main/java/com/terminalbuddy/android/)：

| 任务 | 入口 |
| --- | --- |
| 导航与界面模式 | `MainActivity.kt`、`AppUiMode.kt`、`ui/` |
| 原生对话与缓存 | `AiViewModel*.kt`、`data/AiRepository.kt`、`data/AiSessionBodySync.kt`、`data/AiSessionCache.kt` |
| 终端、接力与审批 | `ServerTerminalViewModel.kt`、`TerminalAgentViewModel.kt`、`ServerDecisionViewModel.kt` |
| 在线更新 | `AppUpdateViewModel.kt`、`data/AppUpdateRepository.kt`、`data/AppUpdateDownloader.kt` |
| 后台能力与权限 | [AndroidManifest.xml](app/src/main/AndroidManifest.xml)；通知依赖前台连接与 WorkManager 补偿，不保证绕过系统或厂商的后台限制 |

协议见[原生会话与通知](../docs/guides/原生AI会话API.md)、[终端接力](../docs/specs/2026-11-01--terminal-agent-chat-relay.md)。改会话同步时核对 REST 快照、WS 更新、断线重连和磁盘缓存是否一致；终端接力不要复用原生会话的消息提交 API。

## Agent 供应商与模型

登录后进入「我的 → Agent 供应商与模型」（简版和完整版均可）。可新增、编辑、删除 Claude API 与 Codex 供应商，设置或取消默认供应商，并拉取或手动配置启动模型与推理档位。编辑时留空 API 密钥会沿用原密钥；配置保存在当前服务端，与桌面和网页共用。保存后 App 会刷新新会话使用的模型目录，不批量修改已有会话。

Antigravity 仅展示服务端账号与默认模型；实际可用模型由 CLI 提供。旧版 Docker 专用的 Claude 订阅配置不在此页面管理。

## AI 用量统计

登录后进入「我的 → AI 用量统计」（简版和完整版均可）。按时间和引擎查询当前连接服务的 Token、请求数及估算费用，支持手动刷新。统计以服务端可读取的历史记录为准，按服务端时区划分日期；不是厂商余额，也不是实际账单。单个对话的上下文与 Token 仍在会话详情中查看。

## 本地构建与安装

用 JDK 17 和 Android SDK（版本以 [app/build.gradle.kts](app/build.gradle.kts) 为准）；IDE 打开 `android/`，`local.properties` 配置 `sdk.dir`。在此目录运行：

```sh
./gradlew :app:testDebugUnitTest
./gradlew :app:assembleDebug
./gradlew :app:assembleRelease
```

Windows 用 `.\gradlew.bat`；仓库根目录的 `scripts\build-android.bat [设备序列号]` 可构建、adb 安装和启动。Gradle Release 产物在 `app/build/outputs/apk/release/app-release.apk`，使用现有 Release 签名；不要随意换证书，覆盖升级要求同包名和同签名。在线发布需要递增 `versionCode`，仅运行 Gradle 不会自动递增。Linux 与远程构建见[部署与发布](../DEPLOY_README.md#客户端打包)。
