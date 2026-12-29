package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.put

internal enum class AiUsageRange(val wireValue: String, val label: String) {
    Today("today", "今天"), Week("7d", "近 7 天"), Month("30d", "近 30 天"), All("all", "全部时间"),
}

internal enum class AiUsagePlatform(val wireValue: String, val label: String) {
    All("all", "全部引擎"), Claude("claude", "Claude"), Codex("codex", "Codex"),
    Antigravity("antigravity", "Antigravity"), DeepSeek("deepseek", "DeepSeek"),
}

/** 只解析移动端需要的聚合字段，不显示服务级报表中的项目路径或请求明细。 */
@Serializable
internal data class AiUsageReport(
    val generatedAt: Long,
    val summary: AiUsageSummary,
    val platforms: List<AiUsagePlatformRow>,
    val daily: List<AiUsageDay>,
)

@Serializable
internal data class AiUsageSummary(
    val totalTokens: Long,
    val requests: Long,
    val costUsd: Double,
    val inputTokens: Long,
    val outputTokens: Long,
    val cacheReadTokens: Long,
    val cacheWriteTokens: Long,
    val reasoningTokens: Long,
)

@Serializable
internal data class AiUsagePlatformRow(
    val platform: String,
    val label: String,
    val totalTokens: Long,
    val requests: Long,
    val costUsd: Double,
)

@Serializable
internal data class AiUsageDay(val date: String, val total: Long, val requests: Long)

/** 与桌面 / 完整网页共用服务端报表，不在 App 端重新归集历史。 */
internal class AiUsageAnalytics(private val invoke: suspend (List<String>, JsonObject) -> JsonElement) {
    suspend fun query(range: AiUsageRange, platform: AiUsagePlatform, forceRefresh: Boolean = false): AiUsageReport {
        val raw = try {
            invoke(listOf("desktop", "invoke", "usage_analytics_report"), jsonBody {
                put("range", range.wireValue)
                put("platform", platform.wireValue)
                put("forceRefresh", forceRefresh)
            })
        } catch (e: ApiException) {
            if (e.code == 404 || (e.code == 400 && e.message.contains("暂不支持此操作"))) {
                throw ApiException(e.code, "当前服务不支持 AI 用量统计，请更新 TerminalBuddy 服务端")
            }
            throw e
        }
        return try {
            ApiJson.decodeFromJsonElement(AiUsageReport.serializer(), raw)
        } catch (_: SerializationException) {
            throw ApiException(502, "服务返回的 AI 用量报表格式不正确")
        }
    }
}
