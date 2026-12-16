package com.terminalbuddy.android.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

internal data class AiTurnDiffLine(val kind: Char, val text: String)

internal data class AiTurnFileChange(
    val path: String,
    val additions: Int,
    val deletions: Int,
    val diffLines: List<AiTurnDiffLine>,
)

private val DIFF_ADD_COLOR = Color(0xFF16A34A)
private val DIFF_DEL_COLOR = Color(0xFFDC2626)

/**
 * 从本轮工具调用消息中提取文件改动汇总（支持 Claude Edit/MultiEdit/Write 与 Codex 文件变更）。
 * 同一文件在单轮内多次编辑时自动合并统计与差异行。
 */
internal fun extractTurnFileChanges(messages: List<AiAnimatedMessage>): List<AiTurnFileChange> {
    val byPath = LinkedHashMap<String, Triple<Int, Int, MutableList<AiTurnDiffLine>>>()

    fun record(path: String, add: Int, del: Int, lines: List<AiTurnDiffLine>) {
        val clean = path.trim()
        if (clean.isEmpty()) return
        val existing = byPath[clean]
        if (existing == null) {
            byPath[clean] = Triple(add, del, lines.toMutableList())
        } else {
            existing.third.addAll(lines)
            byPath[clean] = Triple(existing.first + add, existing.second + del, existing.third)
        }
    }

    for (msg in messages) {
        if (msg.role != "tool" || msg.subagent != null) continue
        val text = msg.text.trim()
        if (text.isEmpty()) continue
        val lines = text.lines()
        val header = lines.firstOrNull()?.trim().orEmpty()
        when {
            header.startsWith("Edit ") || header.startsWith("MultiEdit ") || header.startsWith("Write ") -> {
                val path = header.substringAfter(' ').trim()
                val diffLines = mutableListOf<AiTurnDiffLine>()
                var add = 0
                var del = 0
                val body = lines.drop(1)
                var hasUnified = false
                for (line in body) {
                    when {
                        line.startsWith("+++") || line.startsWith("---") -> continue
                        line.startsWith("+") -> { hasUnified = true; add++; diffLines.add(AiTurnDiffLine('+', line)) }
                        line.startsWith("-") -> { hasUnified = true; del++; diffLines.add(AiTurnDiffLine('-', line)) }
                        line.startsWith("@@") -> { hasUnified = true; diffLines.add(AiTurnDiffLine('@', line)) }
                    }
                }
                if (!hasUnified && header.startsWith("Write ") && body.isNotEmpty()) {
                    add = body.size
                    body.take(80).forEach { diffLines.add(AiTurnDiffLine('+', "+$it")) }
                }
                record(path, add, del, diffLines)
            }
            header.startsWith("文件变更") -> {
                var currentPath = ""
                var add = 0
                var del = 0
                val currentDiff = mutableListOf<AiTurnDiffLine>()
                fun flush() {
                    if (currentPath.isNotEmpty()) {
                        record(currentPath, add, del, currentDiff.toList())
                    }
                    currentPath = ""
                    add = 0
                    del = 0
                    currentDiff.clear()
                }
                for (line in lines.drop(1)) {
                    val trimmed = line.trim()
                    when {
                        trimmed.startsWith("+++ b/") || trimmed.startsWith("+++ ") -> {
                            val nextPath = trimmed.removePrefix("+++ b/").removePrefix("+++ ").trim()
                            if (nextPath.isNotEmpty() && nextPath != "/dev/null") {
                                if (currentPath.isNotEmpty() && currentPath != nextPath) flush()
                                currentPath = nextPath
                            }
                        }
                        trimmed.startsWith("diff --git ") -> {
                            flush()
                            val part = trimmed.substringAfter(" b/", "").trim()
                            if (part.isNotEmpty()) currentPath = part
                        }
                        trimmed.startsWith("---") -> continue
                        line.startsWith("+") -> { add++; currentDiff.add(AiTurnDiffLine('+', line)) }
                        line.startsWith("-") -> { del++; currentDiff.add(AiTurnDiffLine('-', line)) }
                        line.startsWith("@@") -> currentDiff.add(AiTurnDiffLine('@', line))
                        currentPath.isEmpty() && trimmed.isNotEmpty() && !trimmed.startsWith("index ") -> {
                            currentPath = trimmed.substringBefore(' ')
                        }
                    }
                }
                flush()
            }
        }
    }

    return byPath.entries.map { (path, stats) ->
        AiTurnFileChange(path = path, additions = stats.first, deletions = stats.second, diffLines = stats.third)
    }
}

/** 单轮文件改动汇总卡：展示文件数与 +A / -D，点击可展开逐文件红绿 Diff 并一键复制补丁。 */
@Composable
internal fun AiTurnDiffCard(
    turnKey: String,
    changes: List<AiTurnFileChange>,
    modifier: Modifier = Modifier,
) {
    if (changes.isEmpty()) return
    var expanded by rememberSaveable("diff:$turnKey") { mutableStateOf(false) }
    var expandedFiles by remember(turnKey) { mutableStateOf(setOf<String>()) }
    var copiedPath by remember { mutableStateOf<String?>(null) }
    val clipboard = LocalClipboardManager.current
    val totalAdd = remember(changes) { changes.sumOf { it.additions } }
    val totalDel = remember(changes) { changes.sumOf { it.deletions } }

    LaunchedEffect(copiedPath) {
        if (copiedPath != null) {
            delay(1500)
            copiedPath = null
        }
    }

    Surface(
        modifier = modifier.fillMaxWidth().padding(start = 38.dp)
            .animateContentSize(tween(160, easing = LinearOutSlowInEasing)),
        color = TbColors.CanvasSoft,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, TbColors.Border),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth()
                    .clickable(role = Role.Button) { expanded = !expanded }
                    .heightIn(min = 42.dp)
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Difference, null, Modifier.size(16.dp), tint = TbColors.Accent)
                Text(
                    "本轮改动 ${changes.size} 个文件",
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.labelLarge,
                    color = TbColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (totalAdd > 0) {
                    Text(
                        "+$totalAdd",
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold),
                        color = DIFF_ADD_COLOR,
                    )
                }
                if (totalDel > 0) {
                    Text(
                        "-$totalDel",
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold),
                        color = DIFF_DEL_COLOR,
                    )
                }
                Icon(
                    if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    if (expanded) "收起文件改动" else "展开文件改动",
                    Modifier.size(16.dp),
                    tint = TbColors.TextMuted,
                )
            }
            if (expanded) {
                AiDivider()
                changes.forEachIndexed { idx, file ->
                    val fileOpen = file.path in expandedFiles
                    val hasDiff = file.diffLines.isNotEmpty()
                    if (idx > 0) AiDivider()
                    Column(Modifier.fillMaxWidth()) {
                        Row(
                            Modifier.fillMaxWidth()
                                .clickable(enabled = hasDiff, role = Role.Button) {
                                    expandedFiles = if (fileOpen) expandedFiles - file.path else expandedFiles + file.path
                                }
                                .heightIn(min = 38.dp)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(Icons.Outlined.Description, null, Modifier.size(14.dp), tint = TbColors.TextMuted)
                            Text(
                                file.path,
                                Modifier.weight(1f),
                                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                color = TbColors.TextSoft,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (file.additions > 0) {
                                Text("+${file.additions}", style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace), color = DIFF_ADD_COLOR)
                            }
                            if (file.deletions > 0) {
                                Text("-${file.deletions}", style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace), color = DIFF_DEL_COLOR)
                            }
                            if (hasDiff) {
                                IconButton(
                                    onClick = {
                                        val patch = buildString {
                                            appendLine("--- a/${file.path}")
                                            appendLine("+++ b/${file.path}")
                                            file.diffLines.forEach { appendLine(it.text) }
                                        }
                                        clipboard.setText(AnnotatedString(patch))
                                        copiedPath = file.path
                                    },
                                    modifier = Modifier.size(28.dp),
                                ) {
                                    Icon(
                                        if (copiedPath == file.path) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                                        "复制补丁",
                                        Modifier.size(14.dp),
                                        tint = if (copiedPath == file.path) DIFF_ADD_COLOR else TbColors.TextMuted,
                                    )
                                }
                            }
                        }
                        if (fileOpen && hasDiff) {
                            Box(
                                Modifier.fillMaxWidth()
                                    .background(TbColors.Surface)
                                    .horizontalScroll(rememberScrollState())
                                    .padding(vertical = 6.dp),
                            ) {
                                Column {
                                    file.diffLines.take(120).forEach { line ->
                                        val bg = when (line.kind) {
                                            '+' -> DIFF_ADD_COLOR.copy(alpha = 0.12f)
                                            '-' -> DIFF_DEL_COLOR.copy(alpha = 0.12f)
                                            '@' -> TbColors.Accent.copy(alpha = 0.08f)
                                            else -> Color.Transparent
                                        }
                                        val fg = when (line.kind) {
                                            '+' -> DIFF_ADD_COLOR
                                            '-' -> DIFF_DEL_COLOR
                                            '@' -> TbColors.Accent
                                            else -> TbColors.TextSoft
                                        }
                                        Text(
                                            line.text,
                                            Modifier.background(bg).padding(horizontal = 10.dp, vertical = 1.dp),
                                            style = MaterialTheme.typography.bodySmall.copy(
                                                fontFamily = FontFamily.Monospace,
                                                fontSize = 11.sp,
                                                lineHeight = 16.sp,
                                            ),
                                            color = fg,
                                            softWrap = false,
                                        )
                                    }
                                    if (file.diffLines.size > 120) {
                                        Text(
                                            "… 其余 ${file.diffLines.size - 120} 行已省略（可点击复制完整补丁）",
                                            Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = TbColors.TextMuted,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
