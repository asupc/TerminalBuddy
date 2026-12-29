package com.terminalbuddy.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DataUsage
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.AiUsageAnalytics
import com.terminalbuddy.android.data.AiUsagePlatform
import com.terminalbuddy.android.data.AiUsageRange
import com.terminalbuddy.android.data.AiUsageReport
import com.terminalbuddy.android.data.userMessage
import kotlinx.coroutines.CancellationException
import java.text.DateFormat
import java.text.NumberFormat
import java.util.Currency
import java.util.Date

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AiUsageAnalyticsScreen(analytics: AiUsageAnalytics, back: () -> Unit) {
    var range by rememberSaveable { mutableStateOf(AiUsageRange.Week) }
    var platform by rememberSaveable { mutableStateOf(AiUsagePlatform.All) }
    var refresh by remember(range, platform) { mutableIntStateOf(0) }
    // 换筛选条件立即丢弃旧数据；同条件刷新时保留上次成功的报表。
    var report by remember(range, platform) { mutableStateOf<AiUsageReport?>(null) }
    var error by remember(range, platform) { mutableStateOf<String?>(null) }
    var loading by remember(range, platform) { mutableStateOf(true) }
    val retry: () -> Unit = {
        loading = true
        error = null
        refresh++
    }
    LaunchedEffect(analytics, range, platform, refresh) {
        try {
            report = analytics.query(range, platform, forceRefresh = refresh > 0)
            loading = false
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.userMessage()
            loading = false
        }
    }

    val integer = remember { NumberFormat.getIntegerInstance() }
    val dollars = remember {
        NumberFormat.getCurrencyInstance().apply {
            currency = Currency.getInstance("USD")
            minimumFractionDigits = 2
            maximumFractionDigits = 2
        }
    }
    val dateTime = remember { DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT) }
    val current = report
    val failure = error

    Column(Modifier.fillMaxSize().navigationBarsPadding()) {
        AiSubpageHeader("AI 用量统计", back) {
            IconButton(onClick = retry, enabled = !loading) {
                Icon(Icons.Outlined.Refresh, "刷新用量")
            }
        }
        if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (failure != null && current != null) {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("刷新失败：$failure", Modifier.weight(1f), color = TbColors.Danger, style = MaterialTheme.typography.bodySmall)
                TextButton(onClick = retry) { Text("重试") }
            }
        }
        LazyColumn(
            modifier = Modifier.fillMaxWidth().weight(1f),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "filters") {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        AiUsageRange.entries.forEach { option ->
                            FilterChip(selected = range == option, onClick = { range = option }, label = { Text(option.label) })
                        }
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        AiUsagePlatform.entries.forEach { option ->
                            FilterChip(selected = platform == option, onClick = { platform = option }, label = { Text(option.label) })
                        }
                    }
                    Text("统计当前服务可读取的历史记录，日期按服务端时区计算。估算费用不是实际账单。",
                        style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted)
                }
            }
            if (failure != null && current == null) item(key = "error") {
                AiEmptyState(Icons.Outlined.ErrorOutline, "用量查询失败", failure) {
                    TextButton(onClick = retry) { Text("重试") }
                }
            }
            if (current != null) {
                item(key = "generatedAt") {
                    Text("更新于 ${dateTime.format(Date(current.generatedAt))}" + if (failure != null) " · 上次成功结果" else "",
                        style = MaterialTheme.typography.labelMedium, color = TbColors.TextMuted)
                }
                val summary = current.summary
                if (summary.requests == 0L) {
                    item(key = "empty") {
                        AiEmptyState(Icons.Outlined.DataUsage, "暂无用量记录", "所选时间和引擎没有可统计的记录。")
                    }
                } else {
                    item(key = "summary") {
                        AiCard(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                AiSectionTitle("用量概览")
                                UsageMetric("总 Token", integer.format(summary.totalTokens))
                                UsageMetric("请求数", integer.format(summary.requests))
                                UsageMetric("估算费用（USD）", dollars.format(summary.costUsd))
                                HorizontalDivider(color = TbColors.Border)
                                UsageMetric("输入 Token", integer.format(summary.inputTokens))
                                UsageMetric("输出 Token", integer.format(summary.outputTokens))
                                UsageMetric("缓存读取 Token", integer.format(summary.cacheReadTokens))
                                UsageMetric("缓存写入 Token", integer.format(summary.cacheWriteTokens))
                                UsageMetric("推理 Token", integer.format(summary.reasoningTokens))
                            }
                        }
                    }
                    // 服务端的平台分布是跨引擎的，不随单引擎筛选变化。
                    if (platform == AiUsagePlatform.All) {
                        val engines = current.platforms.filter { it.requests > 0 }
                        if (engines.isNotEmpty()) {
                            item(key = "engines") {
                                AiCard(Modifier.fillMaxWidth()) {
                                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        AiSectionTitle("按引擎")
                                        engines.forEach { engine ->
                                            UsageMetric(engine.label, "${integer.format(engine.totalTokens)} Token")
                                            Text("${integer.format(engine.requests)} 次请求 · 约 ${dollars.format(engine.costUsd)}",
                                                style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    // “今天”的 daily 仍是最近 7 天，今天的数字以 summary 为准。
                    if (range != AiUsageRange.Today && current.daily.isNotEmpty()) {
                        item(key = "daily") { AiSectionTitle("每日用量") }
                        items(current.daily.asReversed(), key = { "day:${it.date}" }) { day ->
                            AiCard(Modifier.fillMaxWidth()) {
                                Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp)) {
                                    UsageMetric(day.date, "${integer.format(day.total)} Token")
                                    Text("${integer.format(day.requests)} 次请求",
                                        style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UsageMetric(label: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, color = TbColors.TextMuted)
        Text(value, style = MaterialTheme.typography.bodyMedium)
    }
}
