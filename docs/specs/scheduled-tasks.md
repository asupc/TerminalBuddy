# 定时任务

Web 与桌面共享调度实现。任务目标能是已登记项目的连接配置或 Agent Prompt；调度器随宿主进程运行，不依赖打开定时任务页面。Antigravity 可用于 Agent 任务，具体模型/供应商约束由 `TaskTarget` 校验。

## 任务入口与存储

| 查找 | 源码 |
| --- | --- |
| 任务、运行记录、Cron、时区校验 | [models/scheduled_task.rs](../../terminal-buddy/src-tauri/src/models/scheduled_task.rs) |
| 到期、并发、存储与执行 | [services/scheduled_task_service/](../../terminal-buddy/src-tauri/src/services/scheduled_task_service/)：`mod.rs`、`runner.rs`、`storage.rs`、`tests.rs` |
| 客户端调用 | [commands/scheduled_task.rs](../../terminal-buddy/src-tauri/src/commands/scheduled_task.rs) 的 `scheduled_task_*`；网页走 `desktop_dispatch.rs`，不是独立 REST 资源 |
| UI | [定时任务页面](../../terminal-buddy/src/components/scheduled-tasks/) · [状态栏入口](../../terminal-buddy/src/components/shell/ScheduledTasksStatusEntry.tsx) · [原型](../../design/scheduled-tasks/preview.html) |

任务定义在 `ScheduledTasks/tasks.json`，每任务运行记录在 `ScheduledTasks/runs/<taskId>.json`；锁与原子写入规则见 `AGENTS.md`。保存/编辑的是任务定义，不会改变已开始运行的执行快照。

## 到期语义

- Cron 是 5 段，在任务的 IANA 时区求值；运行时间戳按 UTC 存储/比较。单次任务使用指定时区解释本地计划时间，创建、预览和调度不得各自实现一套转换。
- 调度 tick 以 `lastScheduledAt`（否则 `createdAt`）为锚点，最多补最近一个在宽限窗口内的到期点（当前 5 分钟）。过期 Cron 不逐次回放；单次计划被消费后自动禁用，过期单次会记录跳过。
- 列表开关与编辑保存的启用语义一致：相同启用状态的重试不移动锚点，禁用后重新启用的 Cron 从当前时刻起算，不补禁用期间的计划。过期单次计划或已消费的单次计划不能直接重新启用，须修改计划时间或使用立即执行；尚未消费且仅落后当前时间一分钟以内的单次计划，沿用创建时的容差，并保留可消费的锚点。
- 先持久化到期锚点，再派发；不能依赖任务进程完成来推进锚点。手动执行走同一并发门槛，但不是一次计划消费，不移动 Cron 锚点。每任务最多一个活动运行，全局上限由 `MAX_CONCURRENT_RUNS` 控制。

## 执行与验收

- Agent Prompt 按 `nativeChatSessions` 选择原生会话或 PTY 执行；Profile 任务使用配置启动终端。停止应按实际执行宿主处理；任务结果从运行记录确认，不能用「终端已创建」或「主回合结束」代替成功。
- 用 `scheduled_task_*` 入口查任务/历史、执行、停止或预览。运行状态和最终通知走现有事件与 App 通知设施；权限询问仍走相应 Agent 的审批或终端决策，不应绕过。
- 修改后重点验证：时区与 DST、停机后的补跑与过期、单次禁用、手动执行不改变计划、并发门槛、停止与重启后运行记录，以及非登记项目被拒绝。
