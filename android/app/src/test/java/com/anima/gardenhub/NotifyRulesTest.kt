package com.anima.gardenhub

import com.anima.gardenhub.NotifyRules.Cursor
import com.anima.gardenhub.NotifyRules.Latest
import com.anima.gardenhub.NotifyRules.Reply
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Message notifications (#335): the rules proven in tools/ghub-notify-rules.ts, run on the real Kotlin functions. */
class NotifyRulesTest {
    @Test
    fun aNotificationNamesTheAgentAndHarnessNeverTheMeshId() {
        val at = 64.toChar()
        assertEquals("Alpha (claude)", NotifyRules.withoutMeshIds("alpha-claude-1111aaaa${at}host-a"))
        assertEquals("from Beta (claude-code).", NotifyRules.withoutMeshIds("from beta-claude-code-2222bbbb${at}host-a."))
        assertEquals("codex", NotifyRules.withoutMeshIds("codex"))
        assertEquals("ask Beta (openclaw).", NotifyRules.withoutMeshIds("ask beta${at}openclaw."))
        assertEquals("beta${at}hermes.example", NotifyRules.withoutMeshIds("beta${at}hermes.example"))
    }

    private class MemoryPrefs(
        var on: Boolean = true,
        var mutedIds: Set<String> = emptySet(),
    ) : NotifyRules.Prefs {
        var stored: Pair<String, Cursor>? = null
        override fun enabled() = on
        override fun muted() = mutedIds
        override fun cursor(hubUrl: String) = stored?.takeIf { it.first == hubUrl }?.second
        override fun saveCursor(hubUrl: String, cursor: Cursor) { stored = hubUrl to cursor }
        override fun clearCursor() { stored = null }
    }

    private fun msg(thread: String, n: Int, incoming: Boolean = true) = Latest(
        threadId = thread,
        peer = "agent-$thread",
        messageId = "m$n",
        createdAt = "2026-12-31T10:%02d:00.000Z".format(n),
        incoming = incoming,
        body = "text $n",
    )

    private fun ok(vararg items: Latest) = Reply(200, items.toList())
    private val hub = "http://127.0.0.1:47820"

    @Test
    fun decisionMatchesTheProvenTruthTable() {
        for (bits in 0 until 32) {
            val enabled = bits and 1 != 0
            val paired = bits and 2 != 0
            val incoming = bits and 4 != 0
            val newer = bits and 8 != 0
            val muted = bits and 16 != 0
            val expected = enabled && paired && incoming && newer && !muted
            assertEquals("bits $bits", expected, NotifyRules.notifyDecision(enabled, paired, incoming, newer, muted))
        }
    }

    @Test
    fun cursorOnlyMovesForwardAndSummaryNeedsTwo() {
        val low = Cursor("2026-12-31T10:01:00.000Z", "m1")
        val high = Cursor("2026-12-31T10:05:00.000Z", "m5")
        assertEquals(high, NotifyRules.cursorNext(low, high))
        assertEquals(high, NotifyRules.cursorNext(high, low))
        assertEquals(low, NotifyRules.cursorNext(low, null))
        assertEquals(high, NotifyRules.cursorNext(null, high))
        assertTrue(!NotifyRules.summaryCollapsed(0) && !NotifyRules.summaryCollapsed(1))
        assertTrue(NotifyRules.summaryCollapsed(2))
    }

    @Test
    fun firstRunNotifiesNothingAndSetsTheCursor() {
        val prefs = MemoryPrefs()
        val out = NotifyRules.poll(hub, true, prefs, ok(msg("a", 1), msg("b", 2)))
        assertTrue(out.notify.isEmpty())
        assertEquals("connected", out.state)
        assertEquals(msg("b", 2).position(), prefs.stored?.second)
    }

    @Test
    fun firstRunWithNoThreadsStillSetsABaselineSoTheFirstMessageNotifies() {
        val prefs = MemoryPrefs()
        val empty = NotifyRules.poll(hub, true, prefs, ok())
        assertTrue(empty.notify.isEmpty())
        assertEquals(NotifyRules.EMPTY_BASELINE, prefs.stored?.second)
        val first = NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        assertEquals(listOf(msg("a", 1)), first.notify)
    }

    @Test
    fun blockedNotificationsKeepTheCursorSoMessagesShowWhenAllowed() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        val blocked = NotifyRules.poll(hub, true, prefs, ok(msg("a", 2)), canPost = false)
        assertTrue(blocked.notify.isEmpty())
        assertEquals("blocked", blocked.state)
        assertEquals(msg("a", 1).position(), prefs.stored?.second)
        val later = NotifyRules.poll(hub, true, prefs, ok(msg("a", 2)))
        assertEquals(listOf(msg("a", 2)), later.notify)
    }

    @Test
    fun oneNotificationPerMessageAcrossReconnectAndRestart() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        val first = NotifyRules.poll(hub, true, prefs, ok(msg("a", 2)))
        assertEquals(listOf(msg("a", 2)), first.notify)
        // The same answer again (a reconnect) shows nothing.
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("a", 2))).notify.isEmpty())
        // A lost network is a disconnected state, then the same answer shows nothing.
        assertEquals("disconnected", NotifyRules.poll(hub, true, prefs, Reply(0, emptyList())).state)
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("a", 2))).notify.isEmpty())
        // A restart keeps only the stored cursor: a new poller object sees the same store.
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("a", 2))).notify.isEmpty())
        // A message that arrived while offline notifies once.
        val missed = NotifyRules.poll(hub, true, prefs, ok(msg("a", 3)))
        assertEquals(listOf(msg("a", 3)), missed.notify)
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("a", 3))).notify.isEmpty())
    }

    @Test
    fun ownerMessagesNeverNotify() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("a", 2, incoming = false))).notify.isEmpty())
    }

    @Test
    fun mutedConversationNeverNotifiesAndDoesNotReplayWhenUnmuted() {
        val prefs = MemoryPrefs(mutedIds = setOf("a"))
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1), msg("b", 1)))
        val out = NotifyRules.poll(hub, true, prefs, ok(msg("a", 2), msg("b", 1)))
        assertTrue(out.notify.isEmpty())
        prefs.mutedIds = emptySet()
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("a", 2), msg("b", 1))).notify.isEmpty())
        assertEquals(listOf(msg("a", 4)), NotifyRules.poll(hub, true, prefs, ok(msg("a", 4))).notify)
    }

    @Test
    fun nothingAfterTheDeviceIsRevoked() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        val refused = NotifyRules.poll(hub, true, prefs, Reply(401, emptyList()))
        assertEquals("revoked", refused.state)
        assertTrue(refused.notify.isEmpty())
        assertNull(prefs.stored)
        // The credential is gone: even a full answer notifies nothing.
        val gone = NotifyRules.poll(hub, false, prefs, ok(msg("a", 2)))
        assertEquals("not-paired", gone.state)
        assertTrue(gone.notify.isEmpty())
    }

    @Test
    fun switchedOffNotifiesNothingAndKeepsTheCursor() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        prefs.on = false
        val out = NotifyRules.poll(hub, true, prefs, ok(msg("a", 2)))
        assertEquals("off", out.state)
        assertTrue(out.notify.isEmpty())
        assertEquals(msg("a", 1).position(), prefs.stored?.second)
    }

    @Test
    fun aBacklogIsOneSummaryInOrder() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 1)))
        val out = NotifyRules.poll(hub, true, prefs, ok(msg("b", 4), msg("a", 2), msg("c", 3)))
        assertTrue(out.summary)
        assertEquals(listOf("a", "c", "b"), out.notify.map { it.threadId })
        assertTrue(NotifyRules.poll(hub, true, prefs, ok(msg("b", 4), msg("a", 2), msg("c", 3))).notify.isEmpty())
    }

    @Test
    fun aCursorFromAnotherHubIsNotReused() {
        val prefs = MemoryPrefs()
        NotifyRules.poll(hub, true, prefs, ok(msg("a", 9)))
        val other = NotifyRules.poll("https://other.example", true, prefs, ok(msg("a", 1)))
        assertTrue(other.notify.isEmpty())
        assertEquals(msg("a", 1).position(), prefs.stored?.second)
    }
}
