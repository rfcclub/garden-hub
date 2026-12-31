package com.anima.gardenhub

import android.content.Context
import android.content.SharedPreferences

/**
 * What the notification feature keeps on the device (#335): the setting, the
 * muted conversations, the persisted cursor and the last known state. It holds
 * no message text and no device credential. The cursor is written before a
 * notification is posted, so a crash between the two can lose one notification
 * but never show one twice.
 */
class NotifyStore(context: Context) : NotifyRules.Prefs {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences("garden-hub-notify", Context.MODE_PRIVATE)

    /** The owner's setting. Off returns the client to showing messages only while open. */
    var enabledSetting: Boolean
        get() = prefs.getBoolean("enabled", false)
        set(value) { prefs.edit().putBoolean("enabled", value).commit() }

    /** Show message text on the lock screen. Off unless the owner turns it on. */
    var showText: Boolean
        get() = prefs.getBoolean("showText", false)
        set(value) { prefs.edit().putBoolean("showText", value).apply() }

    /** `connected`, or why not: `permission-denied`, `disconnected`, `revoked`, `not-paired`, `stopped`, `off`. */
    var state: String
        get() = prefs.getString("state", "off") ?: "off"
        set(value) { prefs.edit().putString("state", value).apply() }

    override fun enabled(): Boolean = enabledSetting

    override fun muted(): Set<String> = prefs.getStringSet("muted", emptySet())?.toSet() ?: emptySet()

    fun setMuted(threadId: String, muted: Boolean) {
        val next = muted().toMutableSet()
        if (muted) next.add(threadId) else next.remove(threadId)
        prefs.edit().putStringSet("muted", next).apply()
    }

    /** The cursor, or null when none is stored for this hub. */
    override fun cursor(hubUrl: String): NotifyRules.Cursor? {
        if (prefs.getString("cursorHub", null) != hubUrl) return null
        val at = prefs.getString("cursorAt", null) ?: return null
        val id = prefs.getString("cursorId", null) ?: return null
        return NotifyRules.Cursor(at, id)
    }

    override fun saveCursor(hubUrl: String, cursor: NotifyRules.Cursor) {
        prefs.edit()
            .putString("cursorHub", hubUrl)
            .putString("cursorAt", cursor.at)
            .putString("cursorId", cursor.id)
            .commit()
    }

    override fun clearCursor() {
        prefs.edit().remove("cursorHub").remove("cursorAt").remove("cursorId").commit()
    }
}
