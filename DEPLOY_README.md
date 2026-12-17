# 部署与发布

脚本命令在仓库根目录执行。先确认目标主机、目录、映射端口，备份数据后再更新；不要把脚本内的站点默认值当作其他实例的配置。常用部署入口在 `xcj/`；飞牛容器原地更新使用 `scripts/update.sh`。

## 选择服务端入口

| 场景 | 命令 / 配置 | 行为与前提 |
| --- | --- | --- |
| 通用 Docker | `docker compose up -d --build` · [compose.yaml](compose.yaml) | 先创建挂载目录（默认 `./workspace`）；检查目录所有权和 Docker socket 的 GID。默认发布 `127.0.0.1:9600`；需要局域网访问时显式调整绑定地址。 |
| CentOS | `bash xcj/deploy-centos.sh` · [入口脚本](xcj/deploy-centos.sh) | 默认同步源码到目标机构建；`--build-local` 改为本机构建同架构镜像后上传。默认端口 `9610`，目标机执行逻辑见 [deploy-centos-remote.sh](scripts/deploy-centos-remote.sh)。 |
| fnOS | `bash xcj/deploy-fnos.sh` · [入口脚本](xcj/deploy-fnos.sh) | 本机构建 → 对比镜像 ID → 传输、载入并重建。要求 SSH 非交互登录和远端已有 Compose，脚本不会生成或覆盖它。 |
| 已安装的本机 systemd 服务 | `bash xcj/update.sh local` · [更新脚本](xcj/update.sh) | 默认 `/opt/terminal-buddy`；只做更新，不做首次安装。 |

fnOS 首次部署：在目标机创建应用及 data/home 等挂载目录，用 [deploy-fnos-remote.sh](scripts/deploy-fnos-remote.sh) 的 Compose 段作参考，核对 UID/GID、端口、路径与卷后保存。通过 `TB_FNOS_SSH`、`TB_FNOS_APP_DIR`、`TB_FNOS_COMPOSE_FILE` 选中实际实例；`TB_FNOS_PORT` 只影响健康检查，发布端口由远端 Compose 决定。尚未拉取镜像时需走完整构建/传输，不要用 `--no-build`。

首次访问服务端页面时创建管理员密码；非交互初始化可用 `TERMINAL_BUDDY_PASSWORD_FILE`（首次初始化使用）。Web 登录、数据目录与用户操作见[使用与配置](docs/guides/完整使用与配置指南.md)。

## 更新、回滚与诊断

- `bash xcj/update.sh` 默认 `all`：先本机，健康后再部署 fnOS；`fnos` 单独更新容器。汇总入口默认会 `git pull --ff-only`，明确使用当前工作区时加 `--no-pull`。参数和默认值以对应脚本的 `--help` 为准。
- `local` 更新用健康检查判断是否回滚，`--keep-rollback` 保留回滚材料。在 TerminalBuddy 自己的网页终端执行时，重启会断开当前连接；脚本可把后续操作交给独立 systemd 后台任务。默认日志在 `/opt/terminal-buddy/data/.terminal-buddy-update/`。构建按源码属主执行，重启需 systemd 管理权限。
- 在飞牛本机或容器自己的网页终端内更新现有实例，可用 `bash scripts/update.sh`。镜像有变化且准备完成后倒计时 10 秒，停机后仅备份基础配置和密钥，再启动新版。备份采用明确的文件清单，包含设置、项目、命令模板、连接配置、供应商 JSON、定时任务定义、基础界面设置，以及 Claude/Codex 的配置与认证文件。数据库、会话历史、CLI 安装和缓存不备份，继续保留在原挂载目录；失败时仅恢复配置与旧容器，不回滚数据库及会话文件。持久日志在 `/data/.terminal-buddy-update/update.log`，包含配置备份与服务切换的耗时。
- fnOS 镜像更新可用 `bash xcj/deploy-fnos.sh --load <旧镜像归档>` 回滚。先检查 `docker compose ps`、容器日志和目标机本地端口，再排查反向代理或网络；不要用重建卷当修复手段。
- 数据与镜像分开备份。保存 `/data`（含 `jwt.key`、`server.key`）和实际使用的 home / workspace 卷。丢失 JWT 密钥会使旧登录失效，丢失加密密钥会影响已保存凭据。不要随手执行 `docker compose down -v`。
- **Docker socket 可提供近似宿主 root 权限。** 示例 Compose 挂载了 socket；不需要 Docker 管理就移除该挂载及相关配置。不要将带此能力的网页终端直接暴露公网；按需用受控网络、HTTPS 反代和强口令。

## 客户端打包

| 产物 | 入口 | 注意 |
| --- | --- | --- |
| Windows 安装包 | `terminal-buddy/build.bat` 或在 `terminal-buddy/` 执行 `npm run tauri build` | NSIS；构建前准备 VS Code 终端插件并构建两套前端 |
| Windows exe（Windows 主机） | `terminal-buddy/build-fast.bat` 或 `npx tauri build --no-bundle` | 不打安装包 |
| Windows exe（Linux 主机） | `bash xcj/build-windows-exe.sh` | `cargo-xwin` 本机交叉编译；需预装 Node，工具链和 SDK 缓存由脚本管理 |
| Android Release APK | `bash xcj/build-android.sh` | 本机 JDK 17 / Android SDK 36，签名校验；构建前自增版本，失败回退。Windows/Gradle 用法见 [Android](android/README.md) |
| 远程构建 | `bash xcj/remote-build.sh win`、`android` 或 `sync` | tar-over-SSH 同步；`sync` 只同步不构建 |

Linux 本机构建产物为 `dist/TerminalBuddy_x64.exe` / `dist/TerminalBuddy_android.apk`；默认尝试移到 `/mnt/fnos/code/`，不可用则留在 `dist/`。远程入口将 `DEPLOY_DIR` 置空，在远端原生构建后回传到本地 `dist/`，固定文件名会覆盖上次结果。

远程入口要求 `TERMINAL_BUDDY_REMOTE_HOST`（默认 `debian99`）可免密 SSH，`TERMINAL_BUDDY_REMOTE_DIR`（默认 `~/tb-build`）用于同步源码。先检查 SSH、构建用户权限及磁盘；`--clean-cache` 清理对应项目缓存，不清空系统全局依赖。Windows SDK 缓存在 `~/.cache/terminal-buddy/xwin`；Android SDK/Gradle 缓存在 `~/.android-sdk` 和 `~/.gradle`，可跨构建复用。
