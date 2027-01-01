package com.anima.gardenhub

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest

/** Chat attachments through the Android bridge (#364). */
class AttachmentBridgeTest {
    private val id = "0123456789abcdef0123456789abcdef"

    @Test
    fun onlyTheUploadAndTheReadByIdAreAttachmentRoutes() {
        assertEquals(6, DeviceBridge.isAttachmentRoute("POST", "/api/mail/attachments"))
        assertEquals(7, DeviceBridge.isAttachmentRoute("GET", "/api/mail/attachments/$id"))
        // Neighbouring owner-only routes stay refused.
        assertEquals(0, DeviceBridge.isAttachmentRoute("GET", "/api/mail/attachments"))
        assertEquals(0, DeviceBridge.isAttachmentRoute("POST", "/api/mail/attachments/$id"))
        assertEquals(0, DeviceBridge.isAttachmentRoute("DELETE", "/api/mail/attachments/$id"))
        assertEquals(0, DeviceBridge.isAttachmentRoute("GET", "/api/mail/attachments/$id/x"))
        assertEquals(0, DeviceBridge.isAttachmentRoute("GET", "/api/mail/attachments/short"))
        assertEquals(0, DeviceBridge.isAttachmentRoute("GET", "/api/mail/attachments/${id.uppercase()}"))
        assertEquals(0, DeviceBridge.isAttachmentRoute("GET", "/api/pairing/devices"))
    }

    @Test
    fun theTypeTheParentPageSeesIsAnImageOrOpaque() {
        assertEquals("image/png", DeviceBridge.pageType("image/png"))
        assertEquals("image/jpeg", DeviceBridge.pageType("IMAGE/JPEG; charset=x"))
        assertEquals("application/octet-stream", DeviceBridge.pageType("text/html"))
        assertEquals("application/octet-stream", DeviceBridge.pageType("image/svg+xml"))
        assertEquals("application/octet-stream", DeviceBridge.pageType(null))
    }

    @Test
    fun fileBytesPassUnchangedInBothDirections() {
        val file = ByteArray(300_000) { (it * 31 + 7).toByte() }
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val baseUrl = "http://127.0.0.1:${server.localPort}"
        var stored: ByteArray? = null
        val thread = Thread {
            repeat(2) {
                server.accept().use { client ->
                    val input = client.getInputStream()
                    val head = readHead(input)
                    val length = Regex("(?i)content-length: (\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
                    val out = client.getOutputStream()
                    if (head.startsWith("POST")) {
                        stored = input.readNBytes(length)
                        val reply = "{\"attachment\":{\"id\":\"$id\"}}".toByteArray()
                        out.write("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${reply.size}\r\nConnection: close\r\n\r\n".toByteArray())
                        out.write(reply)
                    } else {
                        out.write("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: ${stored!!.size}\r\nConnection: close\r\n\r\n".toByteArray())
                        out.write(stored!!)
                    }
                    out.flush()
                }
            }
        }
        thread.isDaemon = true
        thread.start()
        try {
            val up = DeviceBridge.fetchHubBytes(baseUrl, baseUrl, "POST", "/api/mail/attachments?name=a.png", file, "t", DeviceBridge.MAX_ATTACHMENT_BYTES)
            assertEquals(201, up.status)
            assertArrayEquals(file, stored)
            val down = DeviceBridge.fetchHubBytes(baseUrl, baseUrl, "GET", "/api/mail/attachments/$id", null, "t", DeviceBridge.MAX_ATTACHMENT_BYTES, accept = "*/*")
            assertEquals(200, down.status)
            assertEquals(sha256(file), sha256(down.bytes))
            assertTrue(!down.tooLarge)
        } finally {
            server.close()
            thread.join(2_000)
        }
    }

    @Test
    fun aResponseOverTheLimitIsCutAndFlagged() {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val baseUrl = "http://127.0.0.1:${server.localPort}"
        val thread = Thread {
            server.accept().use { client ->
                readHead(client.getInputStream())
                val out = client.getOutputStream()
                out.write("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 5000\r\nConnection: close\r\n\r\n".toByteArray())
                out.write(ByteArray(5000))
                out.flush()
            }
        }
        thread.isDaemon = true
        thread.start()
        try {
            val reply = DeviceBridge.fetchHubBytes(baseUrl, baseUrl, "GET", "/api/mail/attachments/$id", null, "t", 1000)
            assertTrue(reply.tooLarge)
        } finally {
            server.close()
            thread.join(2_000)
        }
    }

    private fun readHead(input: InputStream): String {
        val head = ByteArrayOutputStream()
        while (!head.toString(Charsets.ISO_8859_1).endsWith("\r\n\r\n")) {
            val next = input.read()
            if (next < 0) break
            head.write(next)
        }
        return head.toString(Charsets.ISO_8859_1)
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
