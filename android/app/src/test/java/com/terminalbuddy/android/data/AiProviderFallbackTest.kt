package com.terminalbuddy.android.data

import com.terminalbuddy.android.AiUiState
import org.junit.Assert.*
import org.junit.Test

/** 服务端 catalog 缺少某助手供应商时，只要项目启用了该助手，客户端仍需给出可选入口。 */
class AiProviderFallbackTest {
    @Test
    fun `enabled agent without provider falls back to server default`() {
        val project = AiProject("项目", "/p", AiAgents(claude = true, codex = true, antigravity = true))
        val state = AiUiState(
            projects = listOf(project), projectPath = project.path,
            providers = listOf(AiProvider("claude", "claude", "Claude", models = listOf(AiModel("m1")))),
        )
        assertEquals(listOf("claude", "codex", "antigravity"), state.availableAgents)
        val codex = state.availableProviders.single { it.agent == "codex" }
        assertTrue(codex.localDefault)
        assertEquals("default:codex", codex.id)
        assertEquals("服务端默认配置", codex.name)
        assertEquals(listOf(""), codex.models.map { it.id })
    }

    @Test
    fun `disabled agent does not get a fallback provider`() {
        val project = AiProject("项目", "/p", AiAgents(claude = true, codex = false, antigravity = false))
        val state = AiUiState(
            projects = listOf(project), projectPath = project.path,
            providers = listOf(AiProvider("claude", "claude", "Claude", models = listOf(AiModel("m1")))),
        )
        assertEquals(listOf("claude"), state.availableAgents)
        assertNull(state.availableProviders.find { it.agent == "codex" })
    }

    @Test
    fun `server provided codex provider is never replaced by fallback`() {
        val project = AiProject("项目", "/p", AiAgents(claude = true, codex = true, antigravity = true))
        val state = AiUiState(
            projects = listOf(project), projectPath = project.path,
            providers = listOf(
                AiProvider("claude", "claude", "Claude", models = listOf(AiModel("m1"))),
                AiProvider("codex:real", "codex", "真实供应商", models = listOf(AiModel("gpt"))),
            ),
        )
        val codex = state.availableProviders.single { it.agent == "codex" }
        assertEquals("codex:real", codex.id)
        assertFalse(codex.localDefault)
    }

    @Test
    fun `codex options keep separate effort variants and restore the selected one`() {
        val project = AiProject("项目", "/p", AiAgents(codex = true))
        val variants = listOf(
            AiModel("m1", effort = "xhigh"), AiModel("m1", effort = "max"),
            AiModel("m2", effort = "xhigh"), AiModel("m2", effort = "max"),
        )
        val provider = AiProvider("codex:test", "codex", "测试供应商",
            models = listOf(variants[1], variants[2]), modelVariants = variants,
        )
        val state = AiUiState(
            projects = listOf(project), projectPath = project.path, providers = listOf(provider),
            providerId = provider.id, modelId = "m1", modelEffort = "xhigh",
        )
        assertEquals(4, state.availableModels.map { it.key }.toSet().size)
        assertEquals(variants[0], state.launchModel)
        assertEquals(state.availableModels[0].key, state.launchModelKey)
        assertEquals("xhigh", provider.reasoningEffortFor(variants[0]))
        // 升级前只保存模型 ID，仍选旧目录中的默认档位，而不是第一条启动项。
        assertEquals(variants[1], state.copy(modelEffort = null).launchModel)
        assertEquals(variants[1], state.copy(modelEffort = "low").launchModel)
    }

    @Test
    fun `old catalogs do not send an explicit effort and empty effort remains selectable in new catalogs`() {
        val max = AiModel("m1", effort = "max")
        val followModel = AiModel("m1", effort = "")
        val legacy = AiProvider("codex:test", "codex", "测试供应商", models = listOf(max))
        assertEquals(listOf(max), legacy.launchModels)
        assertNull(legacy.reasoningEffortFor(max))
        val updated = legacy.copy(modelVariants = listOf(max, followModel))
        assertEquals(followModel, updated.findLaunchModel("m1", ""))
        assertEquals("", updated.reasoningEffortFor(followModel))
    }
}
