package com.anima.gardenhub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The scanner path (#354): accepted and refused payloads. */
class ScanRulesTest {
    @Test
    fun acceptsTheHubPairingText() {
        val text = "ghub:pair:ABCD-EFGH-JKLM@https://hub.example.com"
        assertEquals(text, ScanRules.accept(text))
        assertEquals(text, ScanRules.accept("  $text\n"))
        assertEquals("ghub:pair:ABCD-EFGH-JKLM", ScanRules.accept("ghub:pair:ABCD-EFGH-JKLM"))
        assertEquals("GHUB:PAIR:ABCD@http://192.168.1.5:47820", ScanRules.accept("GHUB:PAIR:ABCD@http://192.168.1.5:47820"))
    }

    @Test
    fun refusesEverythingElse() {
        assertNull(ScanRules.accept(null))
        assertNull(ScanRules.accept(""))
        assertNull(ScanRules.accept("ghub:pair:"))
        assertNull(ScanRules.accept("https://example.com"))
        assertNull(ScanRules.accept("ABCD-EFGH-JKLM"))
        assertNull(ScanRules.accept("WIFI:S:net;T:WPA;P:pw;;"))
        assertNull(ScanRules.accept("ghub:pair:ABCD@https://a.example.com\nhttps://b.example.com"))
        assertNull(ScanRules.accept("ghub:pair:AB CD@https://a.example.com"))
        assertNull(ScanRules.accept("ghub:pair:" + "A".repeat(ScanRules.MAX_LENGTH)))
    }
}
