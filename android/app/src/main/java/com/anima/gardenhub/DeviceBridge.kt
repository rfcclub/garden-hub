package com.anima.gardenhub

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.Base64

/**
 * The Android device bridge: keeps this device's paired token in the operating
 * system's secure storage (EncryptedSharedPreferences, key held by the Android
 * Keystore) and forwards the page's hub calls.
 *
 * It is the same bridge as the desktop shell (tools/ghub-client.mjs): the page
 * never sees the token, only a small set of mail routes are forwarded, and a
 * redeem response's token is stripped before the page sees the body. Owner-only
 * pairing management is never forwarded because the app holds no owner
 * credential. The rules mirror the proven `proxyAllows`, `tokenVisible` and
 * `storeDecision` functions in tools/ghub-client-rules.ts.
 */
class DeviceBridge(
    context: Context,
    hubUrl: String,
    private val onHubChanged: (String) -> Unit = {},
) {
    // The hub this bridge talks to. The address rule (mirrors
    // tools/ghub-hub-address.mjs) runs at construction and on every change.
    @Volatile
    private var hubUrl: String = requireNotNull(normalizeHubAddress(hubUrl)) {
        "The hub address is not valid or is a public host over plain HTTP"
    }

    // Bumped on every address change; a reply that began under an older
    // generation is dropped (proven rule replyDelivered).
    @Volatile
    private var generation = 0

    private val prefs: SharedPreferences by lazy {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            context,
            "garden-hub-chat",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    @Volatile
    private var hubOrigin: String = originOf(this.hubUrl)

    fun paired(): Boolean = !prefs.getString(TOKEN_KEY, null).isNullOrEmpty()

    fun forget() {
        prefs.edit().remove(TOKEN_KEY).apply()
    }

    /** The hub address now in use. */
    fun hubUrl(): String = hubUrl

    /**
     * Point the app at another hub. With `apply = false` the address is only
     * validated and normalised, so the page can show it and ask first. A changed
     * address forgets the device token (it is never sent to the new address) and
     * drops replies still in flight; an unchanged address keeps both. Mirrors
     * the proven `hubChangeKeepsToken` rule. Returns null for a refused address.
     */
    @Synchronized
    fun setHubUrl(raw: String, apply: Boolean): Pair<String, Boolean>? {
        val next = normalizeHubAddress(raw) ?: return null
        val changed = next != hubUrl
        if (apply && changed) {
            forget()
            generation += 1
            hubUrl = next
            hubOrigin = originOf(next)
            onHubChanged(next)
        }
        return (if (apply) hubUrl else next) to changed
    }

    private fun token(): String? = prefs.getString(TOKEN_KEY, null)

    /**
     * Resolve a hub path the way the hub's URL parser will, and say whether the
     * path the bridge classifies is the path that gets sent. A dot segment, a
     * backslash, a fragment, a doubled slash or an encoded separator changes
     * meaning when resolved: `/api/mail/threads/../pairing/devices` classifies
     * as a mail read and arrives as pairing management. Mirrors the proven
     * `pathStable` rule in tools/ghub-client-rules.ts.
     */
    private fun pathStable(rawPath: String): Boolean = isPathStable(rawPath)

    /**
     * Mirrors the proven `approvalTransportAllowed` rule: an approval travels
     * over https, or over plain HTTP only to this machine, never a shared network.
     */
    private fun secureTransport(): Boolean = URL(hubUrl).let {
        it.protocol == "https" || isLoopbackHost(it.host)
    }

    private fun isLoopbackHost(host: String): Boolean {
        val lower = host.lowercase().trim('[', ']')
        return lower == "localhost" || lower.endsWith(".localhost") || lower == "::1" ||
            lower.startsWith("127.") || lower.startsWith("::ffff:127.")
    }

    /** May this request be forwarded? Mirrors the proven `proxyAllows` rule. */
    fun allows(method: String, path: String, hasToken: Boolean): Boolean {
        if (!pathStable(path)) return false
        val clean = path.substringBefore('?')
        if (method == "POST" && clean == "/api/pairing/redeem") return true
        if (method == "GET" && (READ_PATTERN.matches(clean) || isRoomRead(clean))) return hasToken
        if (method == "POST" && (SEND_PATHS.contains(clean) || isRoomSend(clean))) return hasToken
        // Approval list and approval: the device token and a secure transport are required.
        // Chat attachments (#364): exactly one upload and one read by id. Mirrors
        // pathKind 6 and 7 of the proven `proxyAllows` rule.
        if (isAttachmentRoute(method, clean) != 0) return hasToken
        // Lane and Forge status (#372): pathKind 8 of the proven rule.
        if (method == "GET" && (clean == "/api/device/lanes" || clean == "/api/device/forge" || clean == "/api/device/activity")) return hasToken
        if (method == "GET" && clean == "/api/device/approvals") return hasToken && secureTransport()
        if (method == "POST" && clean == "/api/device/approve") return hasToken && secureTransport()
        return false
    }

    /** The token in a redeem response never reaches the page (tokenVisible). */
    private fun redeemResponse(status: Int, text: String): JSONObject {
        val parsed = runCatching { JSONObject(text) }.getOrNull()
        val issued = parsed != null && status in 200..299
        val deviceToken = parsed?.optString("token", "")?.takeIf { it.isNotEmpty() }
        // storeDecision: only a successful redeem carrying a token stores it.
        if (issued && deviceToken != null) {
            prefs.edit().putString(TOKEN_KEY, deviceToken).apply()
        }
        val safe = JSONObject()
            .put("source", parsed?.optString("source", "available") ?: "available")
            .put("device", parsed?.opt("device") ?: JSONObject.NULL)
            .put("paired", issued && deviceToken != null)
        if (parsed == null) safe.put("reason", "pairing-refused")
        return envelope(status, safe)
    }

    /** Handle one page request; returns `{ status, body }` for the WebView. */
    fun handle(method: String, path: String, body: String?): JSONObject {
        // The shell's own two routes, the same ones the desktop host serves.
        if (path == "/api/client/status" && method == "GET") {
            return envelope(200, JSONObject().put("source", "available").put("paired", paired()).put("hub_url", hubUrl).put("scan", true))
        }
        if (path == "/api/client/hub" && method == "POST") {
            val input = runCatching { JSONObject(body ?: "{}") }.getOrElse { JSONObject() }
            val preview = input.optBoolean("preview", false)
            val result = setHubUrl(input.optString("hub_url", ""), !preview)
                ?: return error(400, "hub-url-invalid")
            return envelope(
                200,
                JSONObject()
                    .put("source", "available")
                    .put("hub_url", result.first)
                    .put("changed", result.second)
                    .put("paired", paired())
                    .put("preview", preview),
            )
        }
        if (path == "/api/client/unpair" && method == "POST") {
            forget()
            return envelope(200, JSONObject().put("source", "available").put("paired", false))
        }
        if (!path.startsWith("/api/")) return error(400, "invalid-path")

        if (path.startsWith("/api/hub/")) {
            val hubPath = path.removePrefix("/api/hub")
            if (!allows(method, hubPath, paired())) return error(403, "client-refused")
            if (method == "POST" && hubPath.substringBefore('?') == "/api/pairing/redeem") {
                val input = runCatching { JSONObject(body ?: "{}") }.getOrElse { JSONObject() }
                // A scanned payload may be `ghub:pair:CODE@ADDRESS`. Only the code is
                // sent: the address was shown to the user and set through
                // setHubUrl before this point.
                val code = parsePairingCode(input.optString("code", ""))
                val payload = JSONObject().put("code", code)
                if (input.has("label")) payload.put("label", input.optString("label"))
                val startedAt = generation
                val (status, text) = open("POST", "/api/pairing/redeem", payload.toString(), null)
                if (startedAt != generation) return staleReply()
                if (status == REDIRECTED) return error(502, "redirect-refused")
                return redeemResponse(status, text)
            }
            when (isAttachmentRoute(method, hubPath.substringBefore('?'))) {
                ATTACHMENT_UPLOAD -> return uploadAttachment(hubPath, body)
                ATTACHMENT_READ -> return readAttachment(hubPath)
            }
            val startedAt = generation
            val (status, text) = open(method, hubPath, body, token())
            if (startedAt != generation) return staleReply()
            if (status == REDIRECTED) return error(502, "redirect-refused")
            if (status == 401) {
                // Revoked or expired: drop the token so the page asks for a new code.
                forget()
                return envelope(
                    401,
                    JSONObject().put("error", "Pairing required").put("reason", "pairing-required"),
                )
            }
            val parsed = runCatching { JSONObject(text) }.getOrNull()
            return envelope(status, parsed ?: JSONObject.NULL)
        }
        return error(404, "not-found")
    }

    /**
     * Upload one file. The page sends `{ "data": "<base64>" }`; the bytes reach
     * the hub unchanged as an octet stream, up to the attachment limit.
     */
    private fun uploadAttachment(hubPath: String, body: String?): JSONObject {
        val encoded = runCatching { JSONObject(body ?: "").optString("data", "") }.getOrDefault("")
        val bytes = runCatching { Base64.getDecoder().decode(encoded) }.getOrNull()
            ?: return error(400, "invalid-body")
        if (bytes.size > MAX_ATTACHMENT_BYTES) return error(413, "attachment-too-large")
        val startedAt = generation
        val reply = fetchHubBytes(hubUrl, hubOrigin, "POST", hubPath, bytes, token(), MAX_ATTACHMENT_BYTES)
        if (startedAt != generation) return staleReply()
        if (reply.status == REDIRECTED) return error(502, "redirect-refused")
        if (reply.status == 401) return pairingRequired()
        val parsed = runCatching { JSONObject(String(reply.bytes, Charsets.UTF_8)) }.getOrNull()
        return envelope(reply.status, parsed ?: JSONObject.NULL)
    }

    /** Read one file: `{ "data": "<base64>", "type": "<image type or octet-stream>" }`. */
    private fun readAttachment(hubPath: String): JSONObject {
        val startedAt = generation
        val reply = fetchHubBytes(hubUrl, hubOrigin, "GET", hubPath, null, token(), MAX_ATTACHMENT_BYTES, accept = "*/*")
        if (startedAt != generation) return staleReply()
        if (reply.status == REDIRECTED) return error(502, "redirect-refused")
        if (reply.status == 401) return pairingRequired()
        if (reply.tooLarge) return error(502, "attachment-too-large")
        if (reply.status in 200..299) {
            return envelope(
                reply.status,
                JSONObject()
                    .put("data", Base64.getEncoder().encodeToString(reply.bytes))
                    .put("type", pageType(reply.contentType)),
            )
        }
        val parsed = runCatching { JSONObject(String(reply.bytes, Charsets.UTF_8)) }.getOrNull()
        return envelope(reply.status, parsed ?: JSONObject.NULL)
    }

    /** Revoked or expired: drop the token so the page asks for a new code. */
    private fun pairingRequired(): JSONObject {
        forget()
        return envelope(401, JSONObject().put("error", "Pairing required").put("reason", "pairing-required"))
    }

    private fun staleReply(): JSONObject = error(409, "hub-changed")

    private fun open(method: String, path: String, body: String?, bearer: String?): Pair<Int, String> =
        fetchHub(hubUrl, hubOrigin, method, path, body, bearer)

    private fun envelope(status: Int, body: Any): JSONObject =
        JSONObject().put("status", status).put("body", body)

    private fun error(status: Int, reason: String): JSONObject =
        envelope(status, JSONObject().put("error", reason).put("reason", reason))

    // Room paths are matched by segment, without a regex. Mirrors MAIL_ROOM_SEND in tools/ghub-client.mjs (#334).
    private fun isRoomRead(clean: String): Boolean {
        if (clean == ROOMS) return true
        if (!clean.startsWith("$ROOMS/")) return false
        val id = clean.removePrefix("$ROOMS/")
        return id.isNotEmpty() && !id.contains('/')
    }

    private fun isRoomSend(clean: String): Boolean {
        if (clean == ROOMS) return true
        if (!clean.startsWith("$ROOMS/")) return false
        val rest = clean.removePrefix("$ROOMS/")
        val slash = rest.indexOf('/')
        return slash > 0 && ROOM_ACTIONS.contains(rest.substring(slash + 1))
    }

    companion object {
        private const val TOKEN_KEY = "device-token"
        internal const val REDIRECTED = -300
        private const val MAX_ADDRESS_LENGTH = 200

        private fun originOf(url: String): String = URL(url).let { "${it.protocol}://${it.authority}" }

        /** HTTP redirect statuses must be refused instead of followed. */
        internal fun isRedirectStatus(status: Int): Boolean = status in 300..399

        /**
         * Resolve a hub path the way the hub's URL parser will, and say whether the
         * path the bridge classifies is the path that gets sent. Mirrors the proven
         * `pathStable` rule in tools/ghub-client-rules.ts.
         */
        internal fun isPathStable(rawPath: String): Boolean {
            if (!rawPath.startsWith("/api/")) return false
            val pathPart = rawPath.substringBefore('?')
            if (UNSAFE_PATH.containsMatchIn(pathPart)) return false
            val resolved = runCatching { URL(URL(PATH_BASE), rawPath) }.getOrNull() ?: return false
            if ("${resolved.protocol}://${resolved.authority}" != PATH_BASE) return false
            val rebuilt = resolved.path + (if (resolved.query == null) "" else "?${resolved.query}")
            return rebuilt == rawPath
        }

        /** Attachment route kinds; mirrors classifyPath in tools/ghub-client.mjs. */
        internal const val ATTACHMENT_UPLOAD = 6
        internal const val ATTACHMENT_READ = 7

        /** Most bytes one attachment carries; the hub's own default limit. */
        internal const val MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

        /**
         * 6 for the attachment upload (`POST /api/mail/attachments`), 7 for an
         * attachment read (`GET /api/mail/attachments/<32 hex>`), 0 for anything
         * else: the list and every neighbouring path stay owner-only.
         */
        internal fun isAttachmentRoute(method: String, cleanPath: String): Int = when {
            method == "POST" && cleanPath == "/api/mail/attachments" -> ATTACHMENT_UPLOAD
            method == "GET" && ATTACHMENT_READ_PATTERN.matches(cleanPath) -> ATTACHMENT_READ
            else -> 0
        }

        /** Only an image the page can draw keeps its type; anything else is opaque. */
        internal fun pageType(contentType: String?): String {
            val type = contentType?.substringBefore(';')?.trim()?.lowercase() ?: ""
            return if (type in INLINE_IMAGE_TYPES) type else "application/octet-stream"
        }

        /** A hub reply whose body is kept as bytes. `tooLarge` means the body passed the limit and was cut. */
        internal class HubReply(val status: Int, val bytes: ByteArray, val contentType: String?, val tooLarge: Boolean = false)

        internal fun fetchHub(
            hubUrl: String,
            hubOrigin: String,
            method: String,
            path: String,
            body: String?,
            bearer: String?,
        ): Pair<Int, String> {
            val reply = fetchHubBytes(
                hubUrl, hubOrigin, method, path, body?.toByteArray(Charsets.UTF_8), bearer, Int.MAX_VALUE - 8,
                contentType = "application/json",
            )
            return reply.status to String(reply.bytes, Charsets.UTF_8)
        }

        /**
         * One hub call that carries bytes unchanged in both directions. A request
         * body is sent as is; a response is read up to `maxResponse` bytes.
         */
        internal fun fetchHubBytes(
            hubUrl: String,
            hubOrigin: String,
            method: String,
            path: String,
            body: ByteArray?,
            bearer: String?,
            maxResponse: Int,
            contentType: String = "application/octet-stream",
            accept: String = "application/json",
        ): HubReply {
            val connection = (URL("$hubUrl$path").openConnection() as HttpURLConnection).apply {
                requestMethod = method
                // A redirect could carry the token or the code to another host.
                instanceFollowRedirects = false
                connectTimeout = 15_000
                readTimeout = 15_000
                setRequestProperty("accept", accept)
                if (bearer != null) setRequestProperty("authorization", "Bearer $bearer")
                // The hub requires the exact Origin for a browser-style request.
                setRequestProperty("origin", hubOrigin)
                if (body != null) {
                    doOutput = true
                    setRequestProperty("content-type", contentType)
                    setFixedLengthStreamingMode(body.size)
                    outputStream.use { it.write(body) }
                }
            }
            val status = connection.responseCode
            if (isRedirectStatus(status)) {
                connection.disconnect()
                return HubReply(REDIRECTED, ByteArray(0), null)
            }
            val type = connection.contentType
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val out = java.io.ByteArrayOutputStream()
            var tooLarge = false
            stream?.use { input ->
                val buffer = ByteArray(8192)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (out.size().toLong() + read > maxResponse) {
                        tooLarge = true
                        break
                    }
                    out.write(buffer, 0, read)
                }
            }
            connection.disconnect()
            return HubReply(status, out.toByteArray(), type, tooLarge)
        }

        /** `ghub:pair:CODE@ADDRESS`, `ghub:pair:CODE` or a bare code: the code. */
        fun parsePairingCode(raw: String): String {
            var text = raw.trim()
            if (text.lowercase().startsWith("ghub:pair:")) text = text.substring("ghub:pair:".length)
            return text.substringBefore('@').trim()
        }

        /**
         * Validate and normalise a hub address; null when refused. Mirrors
         * normalizeHubAddress in tools/ghub-hub-address.mjs: http or https only,
         * no user info, query or fragment, trailing slash removed, and plain
         * http only to a loopback or private-network host.
         */
        fun normalizeHubAddress(raw: String): String? {
            val text = raw.trim()
            if (text.isEmpty() || text.length > MAX_ADDRESS_LENGTH) return null
            if (Regex("[?#\\\\\\s]").containsMatchIn(text)) return null
            // Parsed by hand: java.net.URI returns a null host for a name the
            // URL standard accepts (an underscore, for example), which refused a
            // valid address as hub-url-invalid (#361).
            val match = ADDRESS_PATTERN.matchEntire(text) ?: return null
            val scheme = match.groupValues[1].lowercase()
            val authority = match.groupValues[2]
            if (authority.isEmpty() || authority.contains('@')) return null
            val hostPort = HOST_PORT_PATTERN.matchEntire(authority) ?: return null
            val host = hostPort.groupValues[1].lowercase()
            val portText = hostPort.groupValues[2]
            if (scheme != "https" && !isPrivateHost(host)) return null
            val port = if (portText.isEmpty()) -1 else portText.toIntOrNull() ?: return null
            if (port != -1 && port !in 0..65535) return null
            val defaultPort = if (scheme == "https") 443 else 80
            val portPart = if (port == -1 || port == defaultPort) "" else ":$port"
            val path = runCatching { URI("http://hub.invalid" + match.groupValues[3]).normalize().rawPath }
                .getOrNull()?.trimEnd('/') ?: return null
            return "$scheme://$host$portPart$path"
        }

        /**
         * Loopback or private-network host, where plain HTTP is allowed:
         * 127/8, 10/8, 172.16/12, 192.168/16, the tailnet range 100.64/10, ::1,
         * fc00::/7 (which holds the tailnet IPv6 range), localhost names and
         * bare single-label names.
         */
        fun isPrivateHost(host: String): Boolean {
            val lower = host.lowercase().trim('[', ']')
            if (lower == "localhost" || lower.endsWith(".localhost")) return true
            if (lower == "::1") return true
            if (!lower.contains('.') && !lower.contains(':')) return true
            if (lower.startsWith("127.") || lower.startsWith("10.") || lower.startsWith("192.168.")) return true
            if (lower.startsWith("172.")) {
                val second = lower.split('.').getOrNull(1)?.toIntOrNull() ?: return false
                return second in 16..31
            }
            if (lower.startsWith("100.")) {
                val second = lower.split('.').getOrNull(1)?.toIntOrNull() ?: return false
                return second in 64..127
            }
            if (Regex("^f[cd][0-9a-f]{2}:").containsMatchIn(lower)) return true
            return lower.startsWith("::ffff:127.")
        }

        private val ADDRESS_PATTERN = Regex("^(https?)://([^/]*)(/.*)?$", RegexOption.IGNORE_CASE)
        private val HOST_PORT_PATTERN = Regex("^(\\[[0-9a-fA-F:.]+\\]|[A-Za-z0-9._-]+)(?::([0-9]*))?$")
        private const val PATH_BASE = "http://hub.invalid"
        // Mirrors UNSAFE_PATH in tools/ghub-client.mjs.
        private val UNSAFE_PATH = Regex("\\\\|#|(^|/)\\.\\.?(/|$)|//|%(2f|5c)", RegexOption.IGNORE_CASE)
        private val READ_PATTERN = Regex("^/api/mail/(peers|recipients|mesh|threads(/[^/]+)?|commands/[^/]+)$")
        private val SEND_PATHS = setOf("/api/mail/messages", "/api/mail/mesh/sync")
        private val ATTACHMENT_READ_PATTERN = Regex("^/api/mail/attachments/[a-f0-9]{32}$")
        private val INLINE_IMAGE_TYPES = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
        private const val ROOMS = "/api/mail/rooms"
        private val ROOM_ACTIONS = setOf("rename", "delete", "messages", "read", "members/add", "members/remove")
    }
}
