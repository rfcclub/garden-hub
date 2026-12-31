package com.anima.gardenhub

/**
 * What the in-app QR scanner may hand to the page (#354).
 *
 * The scanner only filters out text that is clearly not a Garden Hub pairing
 * code. The address inside the text is not judged here: the page sends the
 * text through the same path as pasted text, where the client rules check the address (a camera scan then pairs without a confirm step, #357;
 * pasted text still asks first).
 */
object ScanRules {
    const val MAX_LENGTH = 512
    private const val PREFIX = "ghub:pair:"

    /** The pairing text to give the page, or null when the scan is not a pairing code. */
    fun accept(raw: String?): String? {
        val text = raw?.trim() ?: return null
        if (text.length <= PREFIX.length || text.length > MAX_LENGTH) return null
        if (!text.startsWith(PREFIX, ignoreCase = true)) return null
        if (text.any { it.isISOControl() || it.isWhitespace() }) return null
        return text
    }
}
