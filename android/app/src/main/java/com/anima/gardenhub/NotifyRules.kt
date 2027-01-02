package com.anima.gardenhub

/**
 * The notification rules (#335), free of Android classes so a plain JVM test can
 * run them. They follow the proven functions in tools/ghub-notify-rules.ts one
 * for one: `notifyDecision`, `cursorNext` and `summaryCollapsed`.
 */
object NotifyRules {
    // A Mesh id is <agent>-<harness>-<8 hex>@<host>, or <agent>@<harness> for a
    // static endpoint; a notification names the agent and the harness only. Same
    // patterns as tools/ghub-notify-poll.mjs.
    private val MESH_ID_IN_TEXT = Regex("""[A-Za-z0-9_][A-Za-z0-9._-]*?-[a-z0-9]+-[0-9a-f]{8}@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*""")
    private val MESH_PEER = Regex("""^(.+?)-(claude-code|claude-cli|codex-cli|gemini-cli|oh-my-pi|mcp-bridge|[a-z0-9]+(?:-code|-cli)?)-[0-9a-f]{8}@[^@]+$""")
    private val TWIN_PEER = Regex("""^(.+)-(\1)-[0-9a-f]{8}@([^@]+)$""")
    private val STATIC_ID_IN_TEXT = Regex("""(?<![A-Za-z0-9._%+-])[A-Za-z0-9_][A-Za-z0-9._-]*@(?:claude-code|claude-cli|claude|codex-cli|codex|openclaw|anima|hermes|opencode|goose|agy|gemini-cli|gemini|oh-my-pi|pi|reasonix|mcp-bridge)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])""")

    private fun named(agent: String, harness: String) = "${agent.replaceFirstChar { it.uppercase() }} ($harness)"

    fun withoutMeshIds(text: String): String {
        val live = MESH_ID_IN_TEXT.replace(text) { found ->
            val parts = TWIN_PEER.find(found.value) ?: MESH_PEER.find(found.value)
            if (parts == null) found.value.substringBefore('@') else named(parts.groupValues[1], parts.groupValues[2])
        }
        return STATIC_ID_IN_TEXT.replace(live) { found ->
            named(found.value.substringBefore('@'), found.value.substringAfter('@'))
        }
    }

    /** A message position on the hub: creation time, then id, as the hub orders them. */
    data class Cursor(val at: String, val id: String) : Comparable<Cursor> {
        override fun compareTo(other: Cursor): Int {
            val byTime = at.compareTo(other.at)
            return if (byTime != 0) byTime else id.compareTo(other.id)
        }
    }

    /** The latest message of one conversation, as the hub's thread list shows it. */
    data class Latest(
        val threadId: String,
        val peer: String,
        val messageId: String,
        val createdAt: String,
        val incoming: Boolean,
        val body: String,
    ) {
        fun position(): Cursor = Cursor(createdAt, messageId)
    }

    /** The baseline cursor for a hub with no messages yet: it sorts before every real message. */
    val EMPTY_BASELINE = Cursor("", "")

    /** What one poll decides: which conversations notify, and the cursor to store. */
    data class Plan(val notify: List<Latest>, val summary: Boolean, val cursor: Cursor?)

    /** Mirrors `notifyDecision`. */
    fun notifyDecision(enabled: Boolean, paired: Boolean, incoming: Boolean, newer: Boolean, muted: Boolean): Boolean {
        if (!enabled) return false
        if (!paired) return false
        if (!incoming) return false
        if (!newer) return false
        if (muted) return false
        return true
    }

    /** Mirrors `cursorNext`: only forward, and past everything the poll saw. */
    fun cursorNext(cursor: Cursor?, seen: Cursor?): Cursor? {
        if (seen == null) return cursor
        if (cursor == null) return seen
        return if (seen > cursor) seen else cursor
    }

    /** Mirrors `summaryCollapsed`: two or more conversations become one summary. */
    fun summaryCollapsed(fresh: Int): Boolean = fresh >= 2

    /**
     * One poll. With no cursor yet (first run), nothing notifies and the cursor
     * is set to the newest message, so old history never floods the shade. A
     * poll with notifications off, or after the device was revoked, changes
     * nothing: the cursor stays where it was.
     */
    fun plan(
        cursor: Cursor?,
        latest: List<Latest>,
        muted: Set<String>,
        enabled: Boolean,
        paired: Boolean,
    ): Plan {
        if (!enabled || !paired) return Plan(emptyList(), false, cursor)
        val seen = latest.maxOfOrNull { it.position() }
        if (cursor == null) return Plan(emptyList(), false, seen ?: EMPTY_BASELINE)
        val fresh = latest
            .filter {
                notifyDecision(
                    enabled = enabled,
                    paired = paired,
                    incoming = it.incoming,
                    newer = it.position() > cursor,
                    muted = muted.contains(it.threadId),
                )
            }
            .sortedBy { it.position() }
        return Plan(fresh, summaryCollapsed(fresh.size), cursorNext(cursor, seen))
    }

    /** What the poller keeps between polls; [NotifyStore] is the device copy. */
    interface Prefs {
        fun enabled(): Boolean
        fun muted(): Set<String>
        fun cursor(hubUrl: String): Cursor?
        fun saveCursor(hubUrl: String, cursor: Cursor)
        fun clearCursor()
    }

    /** The hub's answer to one thread-list request; status 0 means no route to the hub. */
    data class Reply(val status: Int, val latest: List<Latest>)

    /** What one poll did: the notifications to post and the state to show the owner. */
    data class Outcome(val notify: List<Latest>, val summary: Boolean, val state: String)

    /**
     * Run one poll against the stored state. The cursor is saved here, before the
     * caller posts anything, so a notification is shown at most once. A refused
     * device credential (401) means the device was revoked: the cursor is dropped
     * and nothing notifies.
     */
    fun poll(hubUrl: String, paired: Boolean, prefs: Prefs, reply: Reply, canPost: Boolean = true): Outcome {
        if (!prefs.enabled()) return Outcome(emptyList(), false, "off")
        if (!paired) return Outcome(emptyList(), false, "not-paired")
        if (reply.status == 401) {
            prefs.clearCursor()
            return Outcome(emptyList(), false, "revoked")
        }
        if (reply.status != 200) return Outcome(emptyList(), false, "disconnected")
        // The system blocks our notifications: keep the cursor so the messages show once it is allowed.
        if (!canPost && prefs.cursor(hubUrl) != null) return Outcome(emptyList(), false, "blocked")
        val before = prefs.cursor(hubUrl)
        val planned = plan(before, reply.latest, prefs.muted(), prefs.enabled(), paired)
        val after = planned.cursor
        if (after != null && after != before) prefs.saveCursor(hubUrl, after)
        return Outcome(planned.notify, planned.summary, "connected")
    }
}
