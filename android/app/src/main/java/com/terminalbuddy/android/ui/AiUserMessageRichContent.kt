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
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.terminalbuddy.android.data.*

/** 与 PC 端 `AgentChat-messages.css` 一致的富文本标签配色（区分浅色/深色主题）。 */
internal data class RichTagPalette(
    val skillFg: Color,
    val skillBg: Color,
    val goalFg: Color,
    val goalBg: Color,
    val goalBorder: Color,
    val cmdFg: Color,
    val cmdBg: Color,
    val fileFg: Color,
    val fileBg: Color,
    val claudeFg: Color,
    val codexFg: Color,
    val antigravityFg: Color,
)

@Composable
internal fun rememberRichTagPalette(): RichTagPalette {
    val dark = LocalThemeControls.current.darkTheme
    val accent = TbColors.Accent
    return remember(dark, accent) {
        if (dark) {
            RichTagPalette(
                skillFg = Color(0xFFC084FC),
                skillBg = Color(0xFF9333EA).copy(alpha = 0.20f),
                goalFg = Color(0xFFFBBF24),
                goalBg = Color(0xFFD97706).copy(alpha = 0.20f),
                goalBorder = Color(0xFFD97706).copy(alpha = 0.42f),
                cmdFg = accent,
                cmdBg = accent.copy(alpha = 0.18f),
                fileFg = Color(0xFF2DD4BF),
                fileBg = Color(0xFF0D9488).copy(alpha = 0.18f),
                claudeFg = Color(0xFFD97757),
                codexFg = Color(0xFF4ADE80),
                antigravityFg = Color(0xFF60A5FA),
            )
        } else {
            RichTagPalette(
                skillFg = Color(0xFF7E22CE),
                skillBg = Color(0xFF9333EA).copy(alpha = 0.12f),
                goalFg = Color(0xFFB45309),
                goalBg = Color(0xFFD97706).copy(alpha = 0.14f),
                goalBorder = Color(0xFFD97706).copy(alpha = 0.34f),
                cmdFg = accent,
                cmdBg = accent.copy(alpha = 0.12f),
                fileFg = Color(0xFF0F766E),
                fileBg = Color(0xFF0D9488).copy(alpha = 0.13f),
                claudeFg = Color(0xFFC25E3C),
                codexFg = Color(0xFF15803D),
                antigravityFg = Color(0xFF2563EB),
            )
        }
    }
}

private fun RichTagPalette.agentColor(agent: String): Color = when (agent.lowercase()) {
    "claude" -> claudeFg
    "codex" -> codexFg
    "antigravity", "agy" -> antigravityFg
    else -> cmdFg
}

/** 输入框富文本着色：对齐 PC 端 `ChatComposer.tsx` 的 skill / goal / command / @agent / @file 高亮。 */
internal fun composerRichVisualTransformation(
    slashCatalog: AiSlashCatalog?,
    agentMentionsEnabled: Boolean,
    palette: RichTagPalette,
): VisualTransformation = VisualTransformation { raw ->
    val tokens = tokenizeUserBodyText(raw.text, slashCatalog)
    if (tokens.joinToString("") { it.rawText } != raw.text) {
        return@VisualTransformation TransformedText(raw, OffsetMapping.Identity)
    }
    val styled = AnnotatedString.Builder(raw).apply {
        var offset = 0
        for (token in tokens) {
            val start = offset
            val end = offset + token.rawText.length
            offset = end
            when (token) {
                is UserBodySegment.Text -> Unit
                is UserBodySegment.Skill -> addStyle(
                    SpanStyle(color = palette.skillFg, background = palette.skillBg, fontWeight = FontWeight.Medium),
                    start, end,
                )
                is UserBodySegment.Goal -> addStyle(
                    SpanStyle(color = palette.goalFg, background = palette.goalBg, fontWeight = FontWeight.SemiBold),
                    start, end,
                )
                is UserBodySegment.Command -> addStyle(
                    SpanStyle(color = palette.cmdFg, background = palette.cmdBg, fontWeight = FontWeight.Medium),
                    start, end,
                )
                is UserBodySegment.File -> addStyle(
                    SpanStyle(color = palette.fileFg, background = palette.fileBg),
                    start, end,
                )
                is UserBodySegment.Agent -> if (agentMentionsEnabled) {
                    val fg = palette.agentColor(token.agent)
                    addStyle(
                        SpanStyle(color = fg, background = fg.copy(alpha = 0.14f), fontWeight = FontWeight.SemiBold),
                        start, end,
                    )
                }
            }
        }
    }.toAnnotatedString()
    TransformedText(styled, OffsetMapping.Identity)
}

/** 对齐 PC 端 `SkillEntry.tsx`：Skill 注入消息默认折叠为紧凑卡片，点击可展开查看全文。 */
@Composable
internal fun AiSkillEntryCard(
    name: String,
    text: String,
    description: String?,
    modifier: Modifier = Modifier,
) {
    var open by remember(name, text) { mutableStateOf(false) }
    val palette = rememberRichTagPalette()
    val sizeLabel = remember(text) { formatByteSize(text.toByteArray(Charsets.UTF_8).size) }
    val clipboard = LocalClipboardManager.current

    Surface(
        modifier = modifier.fillMaxWidth().animateContentSize(tween(160, easing = LinearOutSlowInEasing)),
        color = TbColors.CanvasSoft,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, TbColors.Border),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(enabled = text.isNotBlank(), role = Role.Button) { open = !open }
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    if (text.isBlank()) Icons.Outlined.AutoAwesome else if (open) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown,
                    contentDescription = if (open) "收起 Skill" else "展开 Skill",
                    modifier = Modifier.size(16.dp),
                    tint = palette.skillFg,
                )
                Surface(
                    color = palette.skillBg,
                    shape = RoundedCornerShape(999.dp),
                ) {
                    Text(
                        "SKILL",
                        Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp, fontWeight = FontWeight.SemiBold),
                        color = palette.skillFg,
                    )
                }
                Text(
                    "skill:$name",
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = TbColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!description.isNullOrBlank()) {
                    Text(
                        description,
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.labelSmall,
                        color = TbColors.TextMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                if (text.isNotBlank()) {
                    Text(sizeLabel, style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                }
            }
            if (open && text.isNotBlank()) {
                HorizontalDivider(color = TbColors.BorderSoft)
                Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(
                            onClick = { clipboard.setText(AnnotatedString(text)) },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                            modifier = Modifier.height(28.dp),
                        ) {
                            Icon(Icons.Outlined.ContentCopy, null, Modifier.size(13.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("复制内容", style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    SelectionContainer {
                        Text(
                            text,
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                            ),
                            color = TbColors.TextSoft,
                        )
                    }
                }
            }
        }
    }
}

private data class RichTagDetail(
    val badge: String,
    val title: String,
    val description: String,
)

/**
 * 对齐 PC 端 `UserBubble` + `UserMessageRichContent.tsx` 的用户消息富内容展示：
 * 引用回复条、/goal 目标模式横幅、图片缩略图、文件/内联附件卡片、富文本正文（Skill/Goal/Command/Agent/File 标签）及长消息 3 行折叠。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AiUserRichBubbleContent(
    text: String,
    images: List<AiChatImage>,
    slashCatalog: AiSlashCatalog?,
    imageUrl: (String) -> String,
    modifier: Modifier = Modifier,
) {
    val palette = rememberRichTagPalette()
    val delegationParts = remember(text) { parseDelegationMessage(text) }
    val parsed = remember(text, slashCatalog, delegationParts) {
        parseUserMessageContent(if (delegationParts != null) "" else text, slashCatalog)
    }
    var textExpanded by remember(text) { mutableStateOf(false) }
    var textOverflows by remember(text) { mutableStateOf(false) }
    var expandedInlineKeys by remember(text) { mutableStateOf(setOf<String>()) }
    var activeDetail by remember { mutableStateOf<RichTagDetail?>(null) }

    activeDetail?.let { detail ->
        AlertDialog(
            onDismissRequest = { activeDetail = null },
            title = {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Surface(color = TbColors.Accent.copy(alpha = 0.14f), shape = RoundedCornerShape(999.dp)) {
                        Text(
                            detail.badge,
                            Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = TbColors.Accent,
                        )
                    }
                    Text(detail.title, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            },
            text = {
                SelectionContainer {
                    Text(detail.description, style = MaterialTheme.typography.bodySmall, color = TbColors.TextSoft)
                }
            },
            confirmButton = {
                TextButton(onClick = { activeDetail = null }) { Text("关闭") }
            },
        )
    }

    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        // 1. 引用回复条
        parsed.replyQuote?.let { quote ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(6.dp))
                    .background(TbColors.Text.copy(alpha = 0.06f))
                    .padding(horizontal = 8.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    Modifier
                        .width(2.dp)
                        .height(14.dp)
                        .background(TbColors.Accent, RoundedCornerShape(2.dp)),
                )
                Icon(Icons.Outlined.Reply, null, Modifier.size(13.dp), tint = TbColors.TextMuted)
                Text(
                    quote,
                    style = MaterialTheme.typography.bodySmall,
                    color = TbColors.TextSoft,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // 2. 句首 /goal 目标模式横幅
        parsed.goalInfo?.let { goalInfo ->
            Surface(
                modifier = Modifier.clickable(role = Role.Button) {
                    activeDetail = RichTagDetail("GOAL · 目标模式", "/goal", goalInfo.description)
                },
                color = palette.goalBg,
                shape = RoundedCornerShape(999.dp),
                border = BorderStroke(1.dp, palette.goalBorder),
            ) {
                Row(
                    Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(Icons.Outlined.TrackChanges, null, Modifier.size(13.dp), tint = palette.goalFg)
                    Text(
                        "目标模式",
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.goalFg,
                    )
                }
            }
        }

        // 3. 图片缩略图（带格式角标）
        if (images.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                images.forEach { image ->
                    val badge = remember(image.mediaType, image.name) { formatImageFormatBadge(image.mediaType, image.name) }
                    Box(Modifier.size(if (images.size > 1) 116.dp else 160.dp)) {
                        AiImageThumb(imageUrl(image.path), Modifier.fillMaxSize())
                        Surface(
                            Modifier.align(Alignment.BottomEnd).padding(4.dp),
                            color = Color.Black.copy(alpha = 0.62f),
                            shape = RoundedCornerShape(4.dp),
                        ) {
                            Text(
                                badge,
                                Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                                style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                                color = Color.White,
                            )
                        }
                    }
                }
            }
        }

        // 4. 文件引用与内联文本附件卡片
        if (parsed.files.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                parsed.files.forEach { file ->
                    val isInline = file.inlineText != null
                    val isExpanded = isInline && file.key in expandedInlineKeys
                    val displayTitle = if (file.line != null) "${file.name}:L${file.line}" else file.name
                    val subMeta = if (isInline) {
                        listOfNotNull(file.lineCount?.let { "$it 行" }, file.sizeLabel).joinToString(" · ")
                    } else {
                        file.extBadge
                    }
                    Surface(
                        modifier = Modifier.clickable(role = Role.Button) {
                            if (isInline) {
                                expandedInlineKeys = if (isExpanded) expandedInlineKeys - file.key else expandedInlineKeys + file.key
                            } else {
                                activeDetail = RichTagDetail(
                                    badge = if (file.extBadge.isNotEmpty()) "文件 · ${file.extBadge}" else "文件引用",
                                    title = displayTitle,
                                    description = "路径：${file.path}${file.line?.let { " (第 $it 行)" } ?: ""}",
                                )
                            }
                        },
                        color = if (isExpanded) TbColors.Accent.copy(alpha = 0.14f) else TbColors.Surface.copy(alpha = 0.72f),
                        shape = RoundedCornerShape(8.dp),
                        border = BorderStroke(1.dp, if (isExpanded) TbColors.Accent.copy(alpha = 0.45f) else TbColors.Border),
                    ) {
                        Row(
                            Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                if (file.isCode) Icons.Outlined.Code else Icons.Outlined.Description,
                                null,
                                Modifier.size(13.dp),
                                tint = palette.fileFg,
                            )
                            Text(
                                displayTitle,
                                style = MaterialTheme.typography.labelMedium,
                                color = TbColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (subMeta.isNotEmpty()) {
                                Text(
                                    subMeta,
                                    style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                                    color = TbColors.TextMuted,
                                )
                            }
                            if (isInline) {
                                Icon(
                                    if (isExpanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown,
                                    null,
                                    Modifier.size(14.dp),
                                    tint = TbColors.TextMuted,
                                )
                            }
                        }
                    }
                }
            }
            val clipboard = LocalClipboardManager.current
            parsed.files.filter { it.inlineText != null && it.key in expandedInlineKeys }.forEach { file ->
                Surface(
                    Modifier.fillMaxWidth(),
                    color = TbColors.Surface.copy(alpha = 0.85f),
                    shape = RoundedCornerShape(8.dp),
                    border = BorderStroke(1.dp, TbColors.Border),
                ) {
                    Column(Modifier.fillMaxWidth().padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                file.name,
                                Modifier.weight(1f),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = TbColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            TextButton(
                                onClick = { file.inlineText?.let { clipboard.setText(AnnotatedString(it)) } },
                                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                                modifier = Modifier.height(24.dp),
                            ) {
                                Icon(Icons.Outlined.ContentCopy, null, Modifier.size(12.dp))
                                Spacer(Modifier.width(3.dp))
                                Text("复制", style = MaterialTheme.typography.labelSmall)
                            }
                        }
                        Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                            SelectionContainer {
                                Text(
                                    file.inlineText.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 11.sp,
                                        lineHeight = 16.sp,
                                    ),
                                    color = TbColors.TextSoft,
                                )
                            }
                        }
                    }
                }
            }
        }

        if (delegationParts != null) AiDelegationResultContent(delegationParts) { ordinaryText ->
            AiUserRichBubbleContent(ordinaryText, emptyList(), slashCatalog, imageUrl)
        }

        // 5. 富文本正文（Skill / Goal / Command / Agent / File 内联标签 + 3 行折叠）
        val bodySegments = remember(parsed.bodyText, slashCatalog) { tokenizeUserBodyText(parsed.bodyText, slashCatalog) }
        if (parsed.bodyText.isNotEmpty() && hasMarkdownFormatting(parsed.bodyText) && (hasMarkdownCode(parsed.bodyText) || bodySegments.all { it is UserBodySegment.Text })) {
            AiUserMarkdownBody(parsed.bodyText)
        } else if (parsed.bodyText.isNotEmpty()) {
            val segments = remember(parsed.bodyText, slashCatalog) {
                tokenizeUserBodyText(parsed.bodyText, slashCatalog)
            }
            val inlineContent = remember(segments, palette) {
                val map = LinkedHashMap<String, InlineTextContent>()
                segments.forEachIndexed { idx, seg ->
                    if (seg is UserBodySegment.Agent) {
                        val key = "agent-icon-$idx"
                        val fg = palette.agentColor(seg.agent)
                        map[key] = InlineTextContent(
                            Placeholder(15.sp, 15.sp, PlaceholderVerticalAlign.TextCenter),
                        ) {
                            AiAgentLogo(seg.agent, Modifier.size(13.dp), tint = fg)
                        }
                    }
                }
                map
            }
            val annotated = remember(segments, palette) {
                buildAnnotatedString {
                    segments.forEachIndexed { idx, seg ->
                        when (seg) {
                            is UserBodySegment.Text -> append(seg.text)
                            is UserBodySegment.Skill -> withStyle(
                                SpanStyle(color = palette.skillFg, background = palette.skillBg, fontWeight = FontWeight.Medium),
                            ) { append(" ${seg.raw} ") }
                            is UserBodySegment.Goal -> withStyle(
                                SpanStyle(color = palette.goalFg, background = palette.goalBg, fontWeight = FontWeight.SemiBold),
                            ) { append(" ${seg.raw} ") }
                            is UserBodySegment.Command -> withStyle(
                                SpanStyle(color = palette.cmdFg, background = palette.cmdBg, fontWeight = FontWeight.Medium),
                            ) { append(" ${seg.raw} ") }
                            is UserBodySegment.Agent -> {
                                val fg = palette.agentColor(seg.agent)
                                withStyle(SpanStyle(color = fg, background = fg.copy(alpha = 0.14f), fontWeight = FontWeight.SemiBold)) {
                                    append(" ")
                                    appendInlineContent("agent-icon-$idx", "[agent]")
                                    append(" ${seg.label} ")
                                }
                            }
                            is UserBodySegment.File -> {
                                val display = if (seg.line != null) "${seg.name}:L${seg.line}" else seg.name
                                withStyle(SpanStyle(color = palette.fileFg, background = palette.fileBg)) {
                                    append(" @$display ")
                                }
                            }
                        }
                    }
                }
            }
            SelectionContainer {
                Text(
                    text = annotated,
                    inlineContent = inlineContent,
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = 14.sp, lineHeight = 20.sp),
                    maxLines = if (textExpanded) Int.MAX_VALUE else 3,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = { layout ->
                        if (!textExpanded) {
                            textOverflows = layout.hasVisualOverflow
                        } else if (layout.lineCount <= 3) {
                            textOverflows = false
                        }
                    },
                )
            }
            if (textOverflows || textExpanded) {
                Row(
                    Modifier
                        .clickable(role = Role.Button) { textExpanded = !textExpanded }
                        .padding(top = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Icon(
                        if (textExpanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown,
                        null,
                        Modifier.size(14.dp),
                        tint = TbColors.Accent,
                    )
                    Text(
                        if (textExpanded) "收起" else "展开全部",
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                        color = TbColors.Accent,
                    )
                }
            }
        }
    }
}
