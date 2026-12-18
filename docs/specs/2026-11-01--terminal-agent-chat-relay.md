# 终端 Agent 接力

接力是运行中 Claude/Codex 终端的聊天镜像：**只读 CLI 转录，回复只写现有 PTY**。不迁移进程、不创建原生会话，也不从屏幕文本重建对话。没有 `usage` 就不估算用量。原生对话见 [AI API](../guides/原生AI会话API.md)。

## 源码与传输

- [服务与数据结构](../../terminal-buddy/src-tauri/src/services/terminal_agent_relay/mod.rs)：`protocol.rs` 负责分页、订阅与回复，`session.rs` 定位/解析转录，`watcher.rs` 处理阶段、租约和回复闸门；相同目录内有单测。
- [Android REST/WS handler](../../terminal-buddy/src-tauri/src/web/handlers/terminal_agent_handler.rs)：`GET /api/terminal-agents` 列表，`GET /api/terminal-agents/{id}/messages` 分页（`afterSeq` / `revision` / `limit`），`POST /api/terminal-agents/{id}/reply` 提交 `{text, requestId}`，`/ws/terminal-agents/{id}` 接收实时镜像。`id` 是终端 ID，不是 CLI 会话 ID。
- React：`terminal_agent_*` + `terminal-agent-update`。桌面经 [Tauri 命令](../../terminal-buddy/src-tauri/src/commands/terminal_agent.rs) 使用 `Pc`；浏览器经 `desktop_dispatch.rs` 和 Android REST/WS 一样，显式使用 `Web`。握手前验证鉴权与 `View`，不能先升级再拒绝。

## 发现与镜像

1. 顺序固定：可见终端 → PID → `terminal_task_service::summaries` 补写转录路径 → `session_bindings()`。不能先读取绑定，也不能用 `showTaskSummary` 关闭接力发现。
2. 绑定按终端、供应商与 CLI 会话 ID 区分，切换绑定不能混用旧消息或旧回复权限。阶段优先用 Hook 上报；无 Hook 时可从转录推断，不把陈旧的推断运行状态当作永远存活。
3. 增量基于完整消息比较和 `revision`；解析器的 `seq` 不是稳定全局 ID。旧消息变更、重排或转录轮转发送完整尾页（`rotated`），不要原地 patch；revision 不符或游标落出保留窗口时客户端用服务端返回的尾页重置。
4. 每个终端只启一个 watcher，多客户端使用有身份与唯一 `subscriptionId` 的租约。最后一个租约释放后有短暂保留窗口；重连按新首帧重建，不能假定能接到断线期间的增量。

## 回复约束

写入前依次验证：**Input 授权 → 当前绑定与镜像身份 → 无待决策且非 `attention` → `requestId` 幂等 → 文本规则 → 终端冷却 → 阶段/存活**。`canReply` 是展示提示，不代替提交时的检查。`unknown` 不因缺少 Hook 一概拒绝，仍须通过其他闸门。需要确认时走[决策通道](../guides/原生AI会话API.md#通知与决策)，不要透传任意按键。

- 校验和写入按终端串行，文件扫描不进该临界区。多行正文用括号粘贴；Claude 和非 Windows 的 Codex 单行也显式粘贴，其余保留原有单行输入。正文写成功后等 500 毫秒，再确认会话绑定和决策状态未变为不可提交，最后单独写一次提交回车。首次校验拒绝时不调用 writer。
- 同一请求的已成功回复不再写；同 ID 换正文要拒绝。PTY 写入失败可能有部分内容已到达，结果未知；不自动重试，先让用户检查终端。不能把写入成功当作模型已读或任务已完成。
- 改动后重点验证：权限撤销、身份换绑/终端关闭、转录重排与重连、待确认时不写入、重复请求不重复提交、部分写入不盲重试。
