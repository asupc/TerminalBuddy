package com.terminalbuddy.android.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AiSessionConfigTest {

    private fun session(
        provider: String = "codex", status: String = "idle", providerId: String? = "codex:a", model: String? = "m1",
        configOptions: List<AiConfigOption> = emptyList(), effort: String? = null, delegated: Boolean = false,
    ) = AiSession(
        id = "s", title = "t", provider = provider, projectPath = "/p", providerId = providerId, model = model,
        status = status, configOptions = configOptions, reasoningEffort = effort,
        delegatedFrom = if (delegated) AiDelegationOrigin(parentSessionId = "p") else null,
    )

    private val providers = listOf(
        AiProvider("default:codex", "codex", "默认", models = listOf(AiModel(""))),
        AiProvider("codex:a", "codex", "供应商A", models = listOf(AiModel("m1", "M1"), AiModel("m2", "M2"))),
        AiProvider("default:claude", "claude", "默认", models = listOf(AiModel("sonnet", "Sonnet"))),
    )

    @Test
    fun effortFallbackPerAgentAndAcpOverride() {
        val codex = effortOptionsFor(session(provider = "codex", effort = "high"))!!
        assertEquals("reasoning_effort", codex.configId)
        assertEquals("high", codex.current)
        assertTrue(codex.choices.any { it.value == "ultra" })

        val claude = effortOptionsFor(session(provider = "claude"))!!
        assertEquals("default", claude.current)
        assertFalse(claude.choices.any { it.value == "ultra" })

        assertNull(effortOptionsFor(session(provider = "antigravity")))

        val acp = session(
            provider = "antigravity",
            configOptions = listOf(AiConfigOption("thought", "思考", "thought_level", "low",
                listOf(AiConfigOptionChoice("low", "低"), AiConfigOptionChoice("high", "高")))),
        )
        val options = effortOptionsFor(acp)!!
        assertEquals("thought", options.configId)
        assertEquals(listOf("low", "high"), options.choices.map { it.value })
    }

    @Test
    fun modelChoicesHideDefaultPlaceholderWhenCustomProviderExists() {
        val choices = modelChoicesFor(session(), providers, "codex")
        assertEquals(listOf("m1", "m2"), choices.map { it.modelId })
        assertTrue(choices.first { it.modelId == "m1" }.active)
        assertFalse(choices.first { it.modelId == "m2" }.active)

        val claude = modelChoicesFor(session(), providers, "claude")
        assertEquals(listOf("sonnet"), claude.map { it.modelId })
        assertTrue(claude.none { it.active })
    }

    @Test
    fun antigravityUsesAcpModelOptionForSameEngine() {
        val s = session(
            provider = "antigravity", providerId = "default:antigravity", model = null,
            configOptions = listOf(AiConfigOption("model", "模型", "model", "g2",
                listOf(AiConfigOptionChoice("g1", "G1"), AiConfigOptionChoice("g2", "G2")))),
        )
        val choices = modelChoicesFor(s, providers, "antigravity")
        assertEquals(listOf("g1", "g2"), choices.map { it.modelId })
        assertTrue(choices.all { it.configId == "model" })
        assertTrue(choices.first { it.modelId == "g2" }.active)
    }

    @Test
    fun handoffOnlyWhenIdleAndNotDelegated() {
        assertTrue(canHandoff(session(status = "idle")))
        assertNull(handoffBlockedReason(session(status = "error")))
        assertFalse(canHandoff(session(status = "running")))
        assertNotNull(handoffBlockedReason(session(status = "approval")))
        assertFalse(canHandoff(session(status = "idle", delegated = true)))
        assertNotNull(handoffBlockedReason(session(status = "idle", delegated = true)))
    }

    @Test
    fun runningSwitchTakesEffectNextTurn() {
        assertTrue(switchTakesEffectNextTurn(session(status = "running")))
        assertFalse(switchTakesEffectNextTurn(session(status = "idle")))
    }
    @Test fun nullProviderUsesDefaultSelectionWithoutSpuriousSwitch() {
        val choices = modelChoicesFor(session(providerId = null, model = null), providers.take(1), "codex")
        assertTrue(choices.single().active)
    }

    @Test fun draftModelEffortAndHandoffAreReflectedInCreationSnapshot() {
        val original = session().copy(id = "local-test", projectPath = "/original")
        val model = original.withDraftModelSelection(providers, "codex", "codex:a", "m2")
        val effort = model.withDraftConfigOption("reasoning_effort", "ultra")
        assertEquals("m2", effort.model)
        assertEquals("ultra", effort.reasoningEffort)
        assertEquals("终极", effortOptionsFor(effort)!!.choices.find { it.value == "ultra" }!!.label)
        assertEquals("终极", com.terminalbuddy.android.AiUiState(selected = effort).selectedEffortLabel)
        val handoff = effort.withDraftModelSelection(providers, "claude", "default:claude", "sonnet")
        assertEquals("claude", handoff.provider)
        assertEquals("default:claude", handoff.providerId)
        assertEquals("sonnet", handoff.model)
        assertEquals("local-test", handoff.id)
        assertEquals("/original", handoff.projectPath)
        assertNull(handoff.reasoningEffort)
        assertTrue(handoff.configOptions.isEmpty())
    }

    @Test fun localAntigravityWithoutAcpCanChooseCatalogModel() {
        val s = session(provider = "antigravity", providerId = "default:antigravity")
        val catalog = listOf(AiProvider("default:antigravity", "antigravity", "默认", models = listOf(AiModel("g"))))
        assertEquals("g", modelChoicesFor(s, catalog, "antigravity").single().modelId)
    }

    @Test fun acpEffortCurrentValueIsCanonicalAcrossUi() {
        val option = AiConfigOption("thought", "思考", "thought_level", "low", listOf(AiConfigOptionChoice("low", "低"), AiConfigOptionChoice("high", "高")))
        val s = session(provider = "antigravity", configOptions = listOf(option)).withDraftConfigOption("thought", "high")
        assertEquals("high", effortOptionsFor(s)!!.current)
        assertEquals("高", effortOptionsFor(s)!!.choices.find { it.value == "high" }!!.label)
        assertEquals("高", com.terminalbuddy.android.AiUiState(selected = s).selectedEffortLabel)
    }

}
