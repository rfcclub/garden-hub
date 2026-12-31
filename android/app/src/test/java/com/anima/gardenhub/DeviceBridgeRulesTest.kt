package com.anima.gardenhub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class DeviceBridgeRulesTest {
    @Test
    fun acceptsLoopbackPrivateAndTailnetPlainHttpAndNormalizes() {
        assertEquals("http://127.0.0.1:47820", DeviceBridge.normalizeHubAddress("  http://127.0.0.1:47820/  "))
        assertEquals("http://localhost:8080", DeviceBridge.normalizeHubAddress("http://localhost:8080///"))
        assertEquals("http://10.0.0.5", DeviceBridge.normalizeHubAddress("http://10.0.0.5:80/"))
        assertEquals("http://172.16.0.1", DeviceBridge.normalizeHubAddress("http://172.16.0.1"))
        assertEquals("http://172.31.255.1", DeviceBridge.normalizeHubAddress("http://172.31.255.1"))
        assertEquals("http://192.168.1.10:47820", DeviceBridge.normalizeHubAddress("http://192.168.1.10:47820/"))
        assertEquals("http://100.64.0.1:47820", DeviceBridge.normalizeHubAddress("http://100.64.0.1:47820/"))
        assertEquals("http://100.127.255.254:47820", DeviceBridge.normalizeHubAddress("http://100.127.255.254:47820"))
        assertEquals("http://[::1]:47820", DeviceBridge.normalizeHubAddress("http://[::1]:47820/"))
        assertEquals("http://[fd7a:115c:a1e0::1]:47820", DeviceBridge.normalizeHubAddress("http://[fd7a:115c:a1e0::1]:47820/"))
        assertEquals("http://hub", DeviceBridge.normalizeHubAddress("http://hub/"))
        assertEquals("https://hub.example.com", DeviceBridge.normalizeHubAddress("https://hub.example.com:443/"))
        assertEquals("https://hub.example.com/sub", DeviceBridge.normalizeHubAddress("https://hub.example.com/sub/"))
        // The hub's pairing QR carries https on a non-default port (#361).
        assertEquals("https://hub.example.com:47821", DeviceBridge.normalizeHubAddress("https://hub.example.com:47821"))
        assertEquals("https://hub.example.com:47821", DeviceBridge.normalizeHubAddress("https://hub.example.com:47821/"))
        assertEquals("https://my_hub.tail1234.ts.net:47821", DeviceBridge.normalizeHubAddress("https://my_hub.tail1234.ts.net:47821"))
        assertEquals("https://[fd7a:115c:a1e0::1]:47821", DeviceBridge.normalizeHubAddress("https://[fd7a:115c:a1e0::1]:47821"))
        assertEquals("https://hub.example.com", DeviceBridge.normalizeHubAddress("HTTPS://Hub.Example.com:443"))
    }

    @Test
    fun rejectsPublicPlainHttpAndUnsafeAddresses() {
        assertNull(DeviceBridge.normalizeHubAddress(""))
        assertNull(DeviceBridge.normalizeHubAddress("   "))
        assertNull(DeviceBridge.normalizeHubAddress("http://example.com"))
        assertNull(DeviceBridge.normalizeHubAddress("http://8.8.8.8:47820"))
        assertNull(DeviceBridge.normalizeHubAddress("http://172.15.0.1"))
        assertNull(DeviceBridge.normalizeHubAddress("http://172.32.0.1"))
        assertNull(DeviceBridge.normalizeHubAddress("http://100.63.0.1"))
        assertNull(DeviceBridge.normalizeHubAddress("http://100.128.0.1"))
        assertNull(DeviceBridge.normalizeHubAddress("ftp://127.0.0.1:47820"))
        assertNull(DeviceBridge.normalizeHubAddress("javascript:alert(1)"))
        assertNull(DeviceBridge.normalizeHubAddress("https://user:pass" + "@hub.example.com"))
        assertNull(DeviceBridge.normalizeHubAddress("http://127.0.0.1:47820/?a=1"))
        assertNull(DeviceBridge.normalizeHubAddress("http://127.0.0.1:47820/?"))
        assertNull(DeviceBridge.normalizeHubAddress("http://127.0.0.1:47820/#frag"))
        assertNull(DeviceBridge.normalizeHubAddress("http://127.0.0.1:47820\\evil"))
        assertNull(DeviceBridge.normalizeHubAddress("http://127.0.0.1:47820/a b"))
        assertNull(DeviceBridge.normalizeHubAddress("https://hub.example.com:99999"))
        assertNull(DeviceBridge.normalizeHubAddress("https://hub.example.com:abc"))
        assertNull(DeviceBridge.normalizeHubAddress("https://"))
        assertNull(DeviceBridge.normalizeHubAddress("https://" + "a".repeat(200) + ".example.com"))
    }

    @Test
    fun classifiesPrivateAndPublicHosts() {
        assertTrue(DeviceBridge.isPrivateHost("localhost"))
        assertTrue(DeviceBridge.isPrivateHost("hub.localhost"))
        assertTrue(DeviceBridge.isPrivateHost("::1"))
        assertTrue(DeviceBridge.isPrivateHost("[::1]"))
        assertTrue(DeviceBridge.isPrivateHost("::ffff:127.0.0.1"))
        assertTrue(DeviceBridge.isPrivateHost("100.64.1.2"))
        assertTrue(DeviceBridge.isPrivateHost("100.127.1.2"))
        assertTrue(DeviceBridge.isPrivateHost("fd7a:115c:a1e0::1"))
        assertFalse(DeviceBridge.isPrivateHost("100.63.1.2"))
        assertFalse(DeviceBridge.isPrivateHost("100.128.1.2"))
        assertFalse(DeviceBridge.isPrivateHost("172.15.0.1"))
        assertFalse(DeviceBridge.isPrivateHost("172.32.0.1"))
        assertFalse(DeviceBridge.isPrivateHost("example.com"))
    }

    @Test
    fun parsesPairingCodesWithOptionalAddress() {
        assertEquals("ABCD-1234", DeviceBridge.parsePairingCode("ghub:pair:ABCD-1234@http://100.64.0.1:47820"))
        assertEquals("ABCD-1234", DeviceBridge.parsePairingCode("GHUB:PAIR:ABCD-1234"))
        assertEquals("ABCD-1234", DeviceBridge.parsePairingCode("  ABCD-1234  "))
        assertEquals("ABCD-1234", DeviceBridge.parsePairingCode("ABCD-1234@https://hub.example.com"))
    }

    @Test
    fun acceptsOnlyStableApiPaths() {
        assertTrue(DeviceBridge.isPathStable("/api/mail/peers"))
        assertTrue(DeviceBridge.isPathStable("/api/mail/threads/t1?limit=20"))
        assertFalse(DeviceBridge.isPathStable("/api/mail/threads/../pairing/devices"))
        assertFalse(DeviceBridge.isPathStable("/api/mail//peers"))
        assertFalse(DeviceBridge.isPathStable("/api/mail/%2fpeers"))
        assertFalse(DeviceBridge.isPathStable("/api/mail/%5cpeers"))
        assertFalse(DeviceBridge.isPathStable("/api/mail/peers#frag"))
        assertFalse(DeviceBridge.isPathStable("/api/mail\\peers"))
        assertFalse(DeviceBridge.isPathStable("/other"))
    }

    @Test
    fun refusesRedirectStatusesAndDoesNotFollowRealHttpRedirect() {
        for (status in listOf(300, 301, 302, 303, 307, 308, 399)) {
            assertTrue("expected redirect status $status to be refused", DeviceBridge.isRedirectStatus(status))
        }
        for (status in listOf(200, 204, 299, 400, 401, 404, 500)) {
            assertFalse("expected non-redirect status $status to be allowed", DeviceBridge.isRedirectStatus(status))
        }

        val targetHits = AtomicInteger(0)
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val baseUrl = "http://127.0.0.1:${server.localPort}"
        val acceptThread = Thread {
            while (running.get()) {
                val socket = try {
                    server.accept()
                } catch (_: SocketException) {
                    break
                }
                socket.use { client ->
                    val reader = BufferedReader(InputStreamReader(client.getInputStream(), Charsets.UTF_8))
                    val requestLine = reader.readLine() ?: ""
                    // Drain request headers before writing the response.
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val path = requestLine.split(' ').getOrNull(1) ?: ""
                    val response = if (path.startsWith("/leaked")) {
                        targetHits.incrementAndGet()
                        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    } else {
                        "HTTP/1.1 302 Found\r\nLocation: $baseUrl/leaked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    client.getOutputStream().write(response.toByteArray(Charsets.US_ASCII))
                    client.getOutputStream().flush()
                }
            }
        }
        acceptThread.isDaemon = true
        acceptThread.start()
        try {
            val (status, _) = DeviceBridge.fetchHub(
                hubUrl = baseUrl,
                hubOrigin = baseUrl,
                method = "GET",
                path = "/api/mail/peers",
                body = null,
                bearer = "secret-device-token",
            )
            assertEquals(DeviceBridge.REDIRECTED, status)
            assertEquals(0, targetHits.get())
        } finally {
            running.set(false)
            server.close()
            acceptThread.join(2_000)
        }
    }
}
