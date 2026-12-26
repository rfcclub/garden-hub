package com.anima.gardenhub

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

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
    private val hubUrl: String,
) {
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

    private val hubOrigin: String = URL(hubUrl).let { "${it.protocol}://${it.authority}" }

    init {
        // Mirrors the proven hubUrlAllowed rule: https anywhere, plain http
        // only to a loopback or private-network host, so the device token
        // never travels in the clear across the public internet.
        val parsed = URL(hubUrl)
        if (parsed.protocol != "https" && !isPrivateHost(parsed.host)) {
            throw IllegalArgumentException("A public hub over plain HTTP is refused")
        }
    }

    private fun isPrivateHost(host: String): Boolean {
        val lower = host.lowercase().trim('[', ']')
        if (lower == "localhost" || lower.endsWith(".localhost")) return true
        if (lower == "::1") return true
        if (!lower.contains('.') && !lower.contains(':')) return true
        if (lower.startsWith("127.") || lower.startsWith("10.") || lower.startsWith("192.168.")) return true
        if (lower.startsWith("172.")) {
            val second = lower.split('.').getOrNull(1)?.toIntOrNull() ?: return false
            return second in 16..31
        }
        if (Regex("^f[cd][0-9a-f]{2}:").containsMatchIn(lower)) return true
        return lower.startsWith("::ffff:127.")
    }

    fun paired(): Boolean = !prefs.getString(TOKEN_KEY, null).isNullOrEmpty()

    fun forget() {
        prefs.edit().remove(TOKEN_KEY).apply()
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
    private fun pathStable(rawPath: String): Boolean {
        if (!rawPath.startsWith("/api/")) return false
        val pathPart = rawPath.substringBefore('?')
        if (UNSAFE_PATH.containsMatchIn(pathPart)) return false
        val resolved = runCatching { URL(URL(PATH_BASE), rawPath) }.getOrNull() ?: return false
        if ("${resolved.protocol}://${resolved.authority}" != PATH_BASE) return false
        val rebuilt = resolved.path + (if (resolved.query == null) "" else "?${resolved.query}")
        return rebuilt == rawPath
    }

    /**
     * Mirrors the proven `approvalTransportAllowed` rule: an approval travels
     * over https, or over plain HTTP only to this machine, never a shared network.
     */
    private val secureTransport: Boolean = URL(hubUrl).let {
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
        if (method == "GET" && READ_PATTERN.matches(clean)) return hasToken
        if (method == "POST" && SEND_PATHS.contains(clean)) return hasToken
        // Approval list and approval: the device token and a secure transport are required.
        if (method == "GET" && clean == "/api/device/approvals") return hasToken && secureTransport
        if (method == "POST" && clean == "/api/device/approve") return hasToken && secureTransport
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
            return envelope(200, JSONObject().put("source", "available").put("paired", paired()).put("hub_url", hubUrl))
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
                var code = input.optString("code", "").trim()
                if (code.lowercase().startsWith("ghub:pair:")) code = code.substring("ghub:pair:".length)
                val payload = JSONObject().put("code", code)
                if (input.has("label")) payload.put("label", input.optString("label"))
                val (status, text) = open("POST", "/api/pairing/redeem", payload.toString(), null)
                return redeemResponse(status, text)
            }
            val (status, text) = open(method, hubPath, body, token())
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

    private fun open(method: String, path: String, body: String?, bearer: String?): Pair<Int, String> {
        val connection = (URL("$hubUrl$path").openConnection() as HttpURLConnection).apply {
            requestMethod = method
            // A redirect would carry the bearer token to another place.
            instanceFollowRedirects = false
            connectTimeout = 15_000
            readTimeout = 15_000
            setRequestProperty("accept", "application/json")
            if (bearer != null) setRequestProperty("authorization", "Bearer $bearer")
            // The hub requires the exact Origin for a browser-style request.
            setRequestProperty("origin", hubOrigin)
            if (body != null) {
                doOutput = true
                setRequestProperty("content-type", "application/json")
                outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
        }
        val status = connection.responseCode
        if (status in 300..399) {
            connection.disconnect()
            return 502 to "{\"error\":\"redirect-refused\",\"reason\":\"redirect-refused\"}"
        }
        val stream = if (status in 200..299) connection.inputStream else connection.errorStream
        val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        connection.disconnect()
        return status to text
    }

    private fun envelope(status: Int, body: JSONObject): JSONObject =
        JSONObject().put("status", status).put("body", body)

    private fun error(status: Int, reason: String): JSONObject =
        envelope(status, JSONObject().put("error", reason).put("reason", reason))

    private companion object {
        const val TOKEN_KEY = "device-token"
        const val PATH_BASE = "http://hub.invalid"
        // Mirrors UNSAFE_PATH in tools/ghub-client.mjs.
        val UNSAFE_PATH = Regex("\\\\|#|(^|/)\\.\\.?(/|$)|//|%(2f|5c)", RegexOption.IGNORE_CASE)
        val READ_PATTERN = Regex("^/api/mail/(peers|recipients|mesh|threads(/[^/]+)?|commands/[^/]+)$")
        val SEND_PATHS = setOf("/api/mail/messages", "/api/mail/mesh/sync")
    }
}
