package com.terminalbuddy.android.data

import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.*
import org.junit.Test

class AiSessionUpdateTest {
    private fun session(revision: Long = 20) = AiSession(
        id = "s", title = "test", provider = "codex", projectPath = "/p", revision = revision,
        messages = listOf(AiMessage("keep", "user", "keep"), AiMessage("removed", "assistant", "obsolete")),
    )

    @Test
    fun `remote rewind removes obsolete messages and retains ordered prefix`() {
        val previous = session()
        val frame = AiSessionUpdate(previous.copy(revision = 21, messages = emptyList()),
            messages = listOf(AiMessage("rewind", "system", "rewound")), removedMessageIds = listOf("removed"))
        val updated = frame.merge(previous)
        assertEquals(listOf("keep", "rewind"), updated.messages.map { it.id })
        assertEquals(listOf("keep", "removed"), previous.messages.map { it.id })
        assertEquals(updated, frame.merge(updated))
    }

    @Test
    fun `old removal cannot overwrite a newer snapshot`() {
        val previous = session()
        val frame = AiSessionUpdate(previous.copy(revision = 19), removedMessageIds = listOf("keep"))
        assertSame(previous, frame.merge(previous))
    }

    @Test
    fun `old server delta without removals still decodes`() {
        val frame = ApiJson.decodeFromJsonElement<AiSessionUpdate>(ApiJson.parseToJsonElement(
            """{"type":"update","session":{"id":"s","title":"t","provider":"codex","projectPath":"/p","revision":21},"messages":[{"id":"new","role":"assistant","text":"new"}]}"""))
        assertTrue(frame.removedMessageIds.isEmpty())
        assertEquals(listOf("keep", "removed", "new"), frame.merge(session()).messages.map { it.id })
    }

    @Test
    fun `new delta decodes removals and supports an empty transcript`() {
        val frame = ApiJson.decodeFromJsonElement<AiSessionUpdate>(ApiJson.parseToJsonElement(
            """{"type":"update","session":{"id":"s","title":"t","provider":"codex","projectPath":"/p","revision":21},"messages":[],"removedMessageIds":["keep","removed"]}"""))
        assertTrue(frame.merge(session()).messages.isEmpty())
    }

    @Test(expected = IllegalArgumentException::class)
    fun `foreign session delta is rejected`() {
        val previous = session()
        AiSessionUpdate(previous.copy(id = "other", revision = 21)).merge(previous)
    }
}
