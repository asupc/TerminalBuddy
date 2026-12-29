package com.terminalbuddy.android.data

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test

class AiUsageAnalyticsTest {
    @Test
    fun `sends server filters and only forces refresh when requested`() = runBlocking {
        val calls = mutableListOf<JsonObject>()
        val analytics = AiUsageAnalytics { path, args ->
            assertEquals(listOf("desktop", "invoke", "usage_analytics_report"), path)
            calls += args
            ApiJson.parseToJsonElement(REPORT)
        }
        val report = analytics.query(AiUsageRange.Week, AiUsagePlatform.All)
        analytics.query(AiUsageRange.Today, AiUsagePlatform.DeepSeek, forceRefresh = true)
        assertEquals(buildJsonObject {
            put("range", "7d")
            put("platform", "all")
            put("forceRefresh", false)
        }, calls[0])
        assertEquals(JsonPrimitive("today"), calls[1]["range"])
        assertEquals(JsonPrimitive("deepseek"), calls[1]["platform"])
        assertEquals(JsonPrimitive(true), calls[1]["forceRefresh"])
        assertEquals(1789999999000L, report.generatedAt)
        assertEquals(4_500_000_002L, report.summary.totalTokens)
        assertEquals(41L, report.summary.requests)
        assertEquals(0.17, report.summary.costUsd, 0.0)
        assertEquals("codex", report.platforms.single().platform)
        assertEquals("2026-09-21", report.daily.single().date)
    }

    @Test
    fun `no history is distinct from a malformed response`() {
        val empty = AiUsageAnalytics { _, _ -> ApiJson.parseToJsonElement(EMPTY_REPORT) }
        val report = runBlocking { empty.query(AiUsageRange.All, AiUsagePlatform.All) }
        assertEquals(0L, report.summary.requests)
        assertTrue(report.daily.isEmpty())

        val malformed = AiUsageAnalytics { _, _ -> buildJsonObject { put("generatedAt", 0) } }
        val failure = assertThrows(ApiException::class.java) {
            runBlocking { malformed.query(AiUsageRange.Week, AiUsagePlatform.All) }
        }
        assertEquals(502, failure.code)
    }

    @Test
    fun `unsupported command prompts server update and auth failure is preserved`() {
        fun queryFailure(error: ApiException): ApiException {
            val analytics = AiUsageAnalytics { _, _ -> throw error }
            return assertThrows(ApiException::class.java) {
                runBlocking { analytics.query(AiUsageRange.Week, AiUsagePlatform.All) }
            }
        }
        val unsupported = queryFailure(ApiException(400, "网页端暂不支持此操作：usage_analytics_report"))
        assertTrue(unsupported.message.contains("请更新 TerminalBuddy 服务端"))
        assertTrue(queryFailure(ApiException(404, "未找到")).message.contains("请更新 TerminalBuddy 服务端"))
        val expired = ApiException(401, "登录已过期")
        assertSame(expired, queryFailure(expired))
    }

    private companion object {
        const val REPORT = """{
            "range":"7d","platform":"all","generatedAt":1789999999000,
            "summary":{"requests":41,"totalTokens":4500000002,"costUsd":0.17,"inputTokens":20,"outputTokens":2,
                "cacheReadTokens":4499999980,"cacheWriteTokens":0,"reasoningTokens":0,"todayTokens":22},
            "daily":[{"date":"2026-09-21","total":4500000002,"requests":41}],
            "platforms":[{"platform":"codex","label":"Codex","requests":41,"totalTokens":4500000002,"costUsd":0.17}],
            "projects":[{"path":"ignored"}],"recentRequests":[]
        }"""
        const val EMPTY_REPORT = """{
            "range":"all","platform":"all","generatedAt":1789999999000,
            "summary":{"requests":0,"totalTokens":0,"costUsd":0,"inputTokens":0,"outputTokens":0,
                "cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0},"daily":[],"platforms":[]
        }"""
    }
}
