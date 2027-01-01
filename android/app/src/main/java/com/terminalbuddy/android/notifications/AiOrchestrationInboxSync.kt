package com.terminalbuddy.android.notifications

import com.terminalbuddy.android.data.AiConnection
import com.terminalbuddy.android.data.AiRepository
import com.terminalbuddy.android.data.OrchestrationInboxSyncResult

/**
 * 账号就绪、前台重连与后台 WorkManager 共用的编排收件箱恢复入口：
 * 只读取当前账号连接下经服务端授权的 `/ai/orchestrations/inbox` 快照，交给同一账号连接上的
 * [com.terminalbuddy.android.data.OrchestrationInboxSynchronizer] 按请求代次收敛；
 * 不写入旧 `/notifications/decisions` 协议，也不在失败时删除已知条目。
 */
internal suspend fun syncOrchestrationInbox(
    repository: AiRepository,
    notifications: AiTaskNotifications,
    accountId: String,
    connection: AiConnection,
    timeoutMillis: Long = 25_000,
): OrchestrationInboxSyncResult =
    notifications.syncOrchestrationInbox(accountId, connection, timeoutMillis) { conn ->
        repository.orchestrationInbox(conn)
    }
