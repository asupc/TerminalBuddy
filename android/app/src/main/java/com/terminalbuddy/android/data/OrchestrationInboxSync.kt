package com.terminalbuddy.android.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable

/**
 * 持久编排收件箱的本机同步 reducer：
 * - 以服务端授权快照为准，按条目 id / 回执 id 去重收敛，不写入旧 `/notifications/decisions` 决策集合；
 * - 同一账号重复重连不重复提醒（调用方配合 [takeUnnotifiedInboxItems] 去重键）；
 * - 请求失败保留已知条目；账号隔离由调用方连接校验 + [orchestrationInboxResponseAccepted] 保证。
 *
 * 纯逻辑不依赖 Android 运行时，便于单测覆盖离线新增、他端处理、切换账号与重复重连。
 */

/** 单账号编排收件箱的本机投影（最近一次成功授权的服务端快照）。 */
@Serializable
data class AiOrchestrationInboxState(
    val accountId: String = "",
    val revision: Long = 0,
    val items: List<AiInboxItem> = emptyList(),
    val receipts: List<AiInboxReceipt> = emptyList(),
    val syncedAt: Long = 0,
) {
    val openItems: List<AiInboxItem> get() = items.filter { !it.isResolved }
    fun item(id: String): AiInboxItem? = items.firstOrNull { it.id == id }
    fun receipt(receiptId: String): AiInboxReceipt? = receipts.firstOrNull { it.receiptId == receiptId }
}

/** 一次快照收敛的结果：需要新提醒的待办、已由他端/本端处理或消失的旧待办，以及合并后的状态。 */
data class OrchestrationInboxTransition(
    val state: AiOrchestrationInboxState,
    val newOpenItems: List<AiInboxItem>,
    val resolvedItems: List<AiInboxItem>,
)

private const val MAX_INBOX_RECEIPTS = 200

/** 收敛服务端授权快照：条目以快照为准（缺失即视为已不再待办），回执按 receiptId 去重并保留历史回执。 */
fun convergeOrchestrationInbox(
    accountId: String,
    previous: AiOrchestrationInboxState?,
    snapshot: AiInboxSnapshot,
    now: Long = System.currentTimeMillis(),
): OrchestrationInboxTransition {
    val prior = previous?.takeIf { it.accountId == accountId }
    val snapshotItems = LinkedHashMap<String, AiInboxItem>()
    snapshot.items.forEach { item -> if (item.id.isNotBlank()) snapshotItems[item.id] = item }
    val mergedReceipts = LinkedHashMap<String, AiInboxReceipt>()
    prior?.receipts.orEmpty().forEach { receipt -> if (receipt.receiptId.isNotBlank()) mergedReceipts[receipt.receiptId] = receipt }
    snapshot.receipts.forEach { receipt -> if (receipt.receiptId.isNotBlank()) mergedReceipts[receipt.receiptId] = receipt }
    val receipts = mergedReceipts.values.sortedByDescending { it.resolvedAt }.take(MAX_INBOX_RECEIPTS)
    val receiptsByItem = receipts.groupBy { it.itemId }
    // 条目与回执收敛：同一 itemId 若服务端只下发回执未内嵌，补齐为 resolved + 最新回执。
    val items = snapshotItems.values.map { item ->
        if (item.receipt != null) item else {
            val receipt = receiptsByItem[item.id].orEmpty().maxByOrNull { it.resolvedAt }
            if (receipt != null) item.copy(status = "resolved", receipt = receipt) else item
        }
    }
    val state = AiOrchestrationInboxState(accountId, snapshot.revision, items, receipts, now)
    val priorOpen = prior?.items.orEmpty().filter { !it.isResolved }
    val priorOpenIds = priorOpen.mapTo(HashSet()) { it.id }
    val currentById = items.associateBy { it.id }
    val newOpenItems = items.filter { !it.isResolved && it.id !in priorOpenIds }
    val resolvedItems = priorOpen.mapNotNull { old ->
        val current = currentById[old.id]
        when {
            current == null -> old // 他端处理后条目从快照消失（无论是否仍待办），需要撤销旧提醒。
            !current.isResolved -> null
            else -> current // 已解决：携带服务端最新回执。
        }
    }
    return OrchestrationInboxTransition(state, newOpenItems, resolvedItems)
}

/** 收敛一次收件箱请求结果：失败（离线/超时）绝不删除已知条目，仅返回原状态且不产生提醒/撤销。 */
fun applyOrchestrationInboxResult(
    accountId: String,
    previous: AiOrchestrationInboxState?,
    result: Result<AiInboxSnapshot>,
    now: Long = System.currentTimeMillis(),
): OrchestrationInboxTransition = result.fold(
    onSuccess = { snapshot -> convergeOrchestrationInbox(accountId, previous, snapshot, now) },
    onFailure = {
        val kept = previous?.takeIf { it.accountId == accountId }
            ?: AiOrchestrationInboxState(accountId = accountId)
        OrchestrationInboxTransition(kept, emptyList(), emptyList())
    },
)

/** 编排收件箱同步结果：Updated 已按最新请求收敛；Failed 最新请求失败（保留已知状态）；Ignored 旧连接/旧请求。 */
internal enum class OrchestrationInboxSyncResult {
    /** 已按当前账号连接成功收敛快照。 */
    Updated,
    /** 网络/超时/服务端错误：保留已知条目，等待下次重连或后台补偿重试。 */
    Failed,
    /** 账号已切换/登出、连接已替换、响应已被更新请求取代，或旧服务端无该接口（404）：忽略且不改动已知条目。 */
    Ignored,
}

/** 账号响应归属校验：请求连接必须仍是该账号当前连接，避免换号/登出后的迟到响应写入当前账号缓存。 */
internal fun orchestrationInboxResponseAccepted(
    requestedAccountId: String,
    requestedConnection: AiConnection,
    currentConnection: AiConnection?,
): Boolean = requestedAccountId.isNotBlank() && currentConnection != null && currentConnection == requestedConnection

/** 跨重连/进程重启的提醒去重键：同一账号同一条待办只提醒一次。 */
fun orchestrationInboxNoticeKey(accountId: String, itemId: String): String = "$accountId:inbox:$itemId"

fun orchestrationInboxEventId(accountId: String, itemId: String): String = "inbox:$accountId:$itemId"

fun orchestrationInboxNotificationTag(accountId: String, itemId: String): String =
    "server-result:${orchestrationInboxEventId(accountId, itemId)}"

/** 筛选尚未提醒过的待办条目并登记去重键（有界保留，避免无限增长）。 */
fun takeUnnotifiedInboxItems(
    accountId: String,
    items: List<AiInboxItem>,
    seenKeys: MutableSet<String>,
    maxSeen: Int = 500,
): List<AiInboxItem> {
    val result = ArrayList<AiInboxItem>()
    for (item in items) {
        if (item.id.isBlank() || item.isResolved) continue
        if (seenKeys.add(orchestrationInboxNoticeKey(accountId, item.id))) result.add(item)
    }
    while (seenKeys.size > maxSeen) {
        val iterator = seenKeys.iterator()
        if (iterator.hasNext()) { iterator.next(); iterator.remove() } else break
    }
    return result
}

/** 收件箱条目 → 编排通知事件：保留父会话、任务/尝试/门/交付与 focus 的精确深链，不进入旧决策协议。 */
fun AiInboxItem.toOrchestrationNotificationEvent(accountId: String): ServerNotificationEvent {
    val link = deepLink
    val effectiveReceipt = receipt
    val resolved = isResolved
    val fallbackSession = childSessionId ?: effectiveReceipt?.childSessionId
    val session = link.sessionId.ifBlank { fallbackSession.orEmpty() }.ifBlank { parentSessionId ?: effectiveReceipt?.parentSessionId.orEmpty() }
    return ServerNotificationEvent(
        id = orchestrationInboxEventId(accountId, id),
        kind = if (resolved && effectiveReceipt != null) "orchestration_receipt" else "orchestration_inbox",
        terminalId = "",
        terminalName = kindLabel,
        provider = null,
        title = title.ifBlank { kindLabel },
        summary = summary,
        occurredAt = updatedAt,
        sessionId = session.ifBlank { null },
        orchestrationId = orchestrationId,
        attemptId = attemptId ?: link.attemptId ?: effectiveReceipt?.attemptId,
        focus = link.focus?.takeIf(String::isNotBlank) ?: "task",
        parentSessionId = parentSessionId ?: effectiveReceipt?.parentSessionId,
        childSessionId = fallbackSession,
        logicalTaskId = link.taskId ?: taskId ?: effectiveReceipt?.taskId,
        gateId = link.gateId ?: gateId ?: effectiveReceipt?.gateId,
        deliveryId = link.deliveryId ?: deliveryId ?: effectiveReceipt?.deliveryId,
        receiptId = effectiveReceipt?.receiptId,
    )
}

/**
 * 编排收件箱同步协调器：账号就绪、前台/WS 重连与后台 WorkManager 三个入口共用同一实例。
 * - 按账号 + 连接分配单调代次；连接替换/账号移除会换 epoch，旧连接的所有在途响应一律忽略；
 * - 只有“最新发起”的请求可以写入状态、合并回执、撤销/发出通知；更早发起的响应晚到（无论成功失败）均忽略，
 *   防止同一账号同连接的旧快照在新快照之后覆盖投影或重新发出过期通知；
 * - 最新请求失败只返回 Failed，不改动已应用状态；状态写入/回执/通知入口都经由 [withLock] 同一保护。
 * 纯逻辑不依赖 Android 运行时，便于 JVM 夹具直接驱动生产同步入口。
 */
internal class OrchestrationInboxSynchronizer(
    private val currentConnection: (String) -> AiConnection?,
    private val applySnapshot: (String, AiInboxSnapshot) -> Unit,
) {
    private val lock = Any()
    private var epochSeed = 0L
    private val states = HashMap<String, ChannelState>()

    private data class ChannelState(
        val connection: AiConnection,
        val epoch: Long,
        var issued: Long = 0,
        var applied: Long = 0,
    )

    private data class Ticket(
        val accountId: String,
        val connection: AiConnection,
        val epoch: Long,
        val sequence: Long,
    )

    private sealed interface FetchOutcome {
        data class Snapshot(val snapshot: AiInboxSnapshot) : FetchOutcome
        data object Unsupported : FetchOutcome
        data object Failed : FetchOutcome
    }

    /** 状态写入、回执与通知入口统一使用的保护锁（同线程可重入）。 */
    fun <T> withLock(block: () -> T): T = synchronized(lock, block)

    /** 在保护锁内作废某账号的所有在途请求并执行清理（登出/换号）。 */
    fun removeAccount(accountId: String, onRemove: () -> Unit) {
        synchronized(lock) {
            states.remove(accountId)
            onRemove()
        }
    }

    private fun begin(accountId: String, connection: AiConnection): Ticket? = synchronized(lock) {
        if (!orchestrationInboxResponseAccepted(accountId, connection, currentConnection(accountId))) return null
        val existing = states[accountId]
        val state = if (existing != null && existing.connection == connection) existing else {
            epochSeed += 1
            ChannelState(connection, epochSeed).also { states[accountId] = it }
        }
        state.issued += 1
        Ticket(accountId, connection, state.epoch, state.issued)
    }

    private fun finish(ticket: Ticket, outcome: FetchOutcome): OrchestrationInboxSyncResult = synchronized(lock) {
        val state = states[ticket.accountId]
        if (state == null || state.epoch != ticket.epoch || state.connection != ticket.connection ||
            !orchestrationInboxResponseAccepted(ticket.accountId, ticket.connection, currentConnection(ticket.accountId))) {
            return OrchestrationInboxSyncResult.Ignored
        }
        // 已被更新发起的请求取代（或已应用）：旧响应晚到不改写投影、回执或通知。
        if (ticket.sequence != state.issued || ticket.sequence <= state.applied) {
            return OrchestrationInboxSyncResult.Ignored
        }
        return when (outcome) {
            FetchOutcome.Unsupported -> OrchestrationInboxSyncResult.Ignored
            FetchOutcome.Failed -> OrchestrationInboxSyncResult.Failed
            is FetchOutcome.Snapshot -> {
                state.applied = ticket.sequence
                applySnapshot(ticket.accountId, outcome.snapshot)
                OrchestrationInboxSyncResult.Updated
            }
        }
    }

    suspend fun sync(
        accountId: String,
        connection: AiConnection,
        timeoutMillis: Long = 25_000,
        fetch: suspend (AiConnection) -> AiInboxSnapshot,
    ): OrchestrationInboxSyncResult {
        val ticket = begin(accountId, connection) ?: return OrchestrationInboxSyncResult.Ignored
        val outcome = try {
            FetchOutcome.Snapshot(withTimeout(timeoutMillis) { fetch(connection) })
        } catch (_: TimeoutCancellationException) {
            FetchOutcome.Failed
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            // 旧服务端尚未提供编排收件箱接口：保留旧 decisions/通知行为，不删除已知编排条目。
            if (e.code == 404) FetchOutcome.Unsupported else FetchOutcome.Failed
        } catch (_: Exception) {
            FetchOutcome.Failed
        }
        return finish(ticket, outcome)
    }
}

/** 一次已通过代次校验的快照应用计划：投影/回执收敛、需撤销的通知标签与需新提醒的事件。 */
internal data class OrchestrationInboxApplyPlan(
    val transition: OrchestrationInboxTransition,
    val cancelNotificationTags: List<String>,
    val newNotificationEvents: List<ServerNotificationEvent>,
)

/** 生产通知层与测试夹具共用的应用计划：在同步锁内由调用方写入投影并执行通知动作。 */
internal fun planOrchestrationInboxApply(
    accountId: String,
    previous: AiOrchestrationInboxState?,
    snapshot: AiInboxSnapshot,
    seenKeys: MutableSet<String>,
    now: Long = System.currentTimeMillis(),
): OrchestrationInboxApplyPlan {
    val transition = convergeOrchestrationInbox(accountId, previous, snapshot, now)
    val stillOpenIds = transition.state.openItems.mapTo(mutableSetOf()) { it.id }
    val cancelTags = transition.resolvedItems
        .filter { it.id !in stillOpenIds }
        .map { orchestrationInboxNotificationTag(accountId, it.id) }
    val fresh = takeUnnotifiedInboxItems(accountId, transition.newOpenItems, seenKeys)
    return OrchestrationInboxApplyPlan(transition, cancelTags, fresh.map { it.toOrchestrationNotificationEvent(accountId) })
}
