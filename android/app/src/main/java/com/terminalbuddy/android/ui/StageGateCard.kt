package com.terminalbuddy.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.AiStageGate
import com.terminalbuddy.android.data.gateDecisionLabel
import com.terminalbuddy.android.data.gateStatusLabel

/**
 * 独立的阶段决策卡（与工具审批卡分离）：只对当前节点生效，用户可批准 / 拒绝 / 要求修改。
 * 决策提交由调用方携带幂等 requestId 与 expectedRevision 完成；卡片本身不触碰工具权限。
 */
@Composable
internal fun StageGateCard(
    gate: AiStageGate,
    busy: Boolean,
    error: String?,
    receiptText: String?,
    onAnswer: (decision: String, feedback: String?, modifiedBrief: String?) -> Unit,
    modifier: Modifier = Modifier,
    highlighted: Boolean = false,
) {
    var showFeedback by remember(gate.id) { mutableStateOf(false) }
    var feedback by remember(gate.id) { mutableStateOf("") }
    var modifiedBrief by remember(gate.id) { mutableStateOf("") }
    val open = gate.isOpen

    Surface(
        modifier = modifier.fillMaxWidth(),
        color = TbColors.CanvasSoft,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(
            if (highlighted) 2.dp else 1.dp,
            if (highlighted) TbColors.Accent else if (open) TbColors.Accent.copy(alpha = 0.55f) else TbColors.Border,
        ),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                "阶段决策 · ${gate.phaseLabel} · ${gate.statusLabel}",
                style = MaterialTheme.typography.labelMedium,
                color = if (open) TbColors.Accent else TbColors.TextMuted,
            )
            if (gate.prompt.isNotBlank()) {
                Text(gate.prompt, style = MaterialTheme.typography.bodySmall, color = TbColors.Text)
            }
            gate.decision?.let { decision ->
                val detail = listOfNotNull(
                    gateDecisionLabel(decision.decision),
                    decision.feedback?.takeIf(String::isNotBlank)?.let { "原因：$it" },
                    decision.modifiedBrief?.takeIf(String::isNotBlank)?.let { "修改说明：$it" },
                    receiptText ?: "回执 ${decision.receiptId.take(8)}",
                ).joinToString(" · ")
                Text(detail, style = MaterialTheme.typography.labelSmall, color = TbColors.TextSoft)
            }
            if (!open) {
                if (gate.decision == null && receiptText.isNullOrBlank()) {
                    Text("该决策门当前状态：${gateStatusLabel(gate.status)}", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                }
            } else {
                if (showFeedback) {
                    OutlinedTextField(
                        value = feedback,
                        onValueChange = { feedback = it },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !busy,
                        label = { Text("反馈 / 退回原因") },
                        minLines = 2,
                    )
                    OutlinedTextField(
                        value = modifiedBrief,
                        onValueChange = { modifiedBrief = it },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !busy,
                        label = { Text("修订后的任务说明（可选）") },
                        minLines = 2,
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = { onAnswer("approved", feedback.takeIf(String::isNotBlank), modifiedBrief.takeIf(String::isNotBlank)) },
                        enabled = !busy,
                    ) { Text(if (busy) "提交中…" else "批准") }
                    TextButton(
                        onClick = { showFeedback = true },
                        enabled = !busy,
                    ) { Text("要求修改…") }
                    OutlinedButton(
                        onClick = { showFeedback = true },
                        enabled = !busy,
                    ) { Text("拒绝…") }
                }
                if (showFeedback) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(
                            onClick = { onAnswer("changes_requested", feedback.trim().ifBlank { null }, modifiedBrief.trim().ifBlank { null }) },
                            enabled = !busy && feedback.isNotBlank(),
                        ) { Text("提交修改要求") }
                        OutlinedButton(
                            onClick = { onAnswer("rejected", feedback.trim().ifBlank { "阶段决策被拒绝" }, null) },
                            enabled = !busy,
                        ) { Text("确认拒绝") }
                        TextButton(onClick = { showFeedback = false }, enabled = !busy) { Text("收起") }
                    }
                }
            }
            error?.takeIf(String::isNotBlank)?.let {
                Text(it, style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
            }
        }
    }
}
