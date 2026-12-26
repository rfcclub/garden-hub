package com.anima.gardenhub

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.FrameLayout
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Garden Hub chat for Android (#236).
 *
 * The client page is served from the app's own assets under
 * `https://appassets.androidplatform.net/` (WebViewAssetLoader), so it is a
 * normal same-origin page with no file access. It never reaches the hub
 * directly: it talks to the shell over a WebMessage port named `ghubPort`, and
 * [DeviceBridge] forwards only the routes the proven client rule allows,
 * attaching the device token kept in Android Keystore-backed
 * EncryptedSharedPreferences. The token never reaches the page.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var bridge: DeviceBridge

    // DeviceBridge.handle does blocking HttpURLConnection I/O (15 s connect and
    // read timeouts), so it never runs on the WebView/main thread: Android
    // refuses network I/O there (NetworkOnMainThreadException / ANR) and a slow
    // hub would freeze the page. One worker serialises the calls; the reply is
    // posted back to the main thread with the request id it answers.
    private val worker: ExecutorService = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("garden-hub", MODE_PRIVATE)
        val savedHub = prefs.getString("hubUrl", null) ?: DEFAULT_HUB_URL
        // DeviceBridge refuses a malformed or public-plain-HTTP URL at
        // construction, so a value an older build accepted must not crash
        // onCreate: fall back to the default and reset the stored value.
        val storedBridge = runCatching { DeviceBridge(applicationContext, savedHub) }.getOrNull()
        val storedHub = if (storedBridge != null) savedHub else DEFAULT_HUB_URL
        // The token lives in one store whatever the hub URL, so a rejected
        // stored value is still judged by the same store: fall back to the
        // default bridge only to read whether this device is paired.
        val paired = (storedBridge ?: DeviceBridge(applicationContext, DEFAULT_HUB_URL)).paired()
        val requestedHub = intent?.getStringExtra("hubUrl")
        // Once this device holds a token, an external intent may never repoint
        // the app: the launcher activity is exported, so any installed app
        // could otherwise start it with a hostile hub URL and the stored device
        // token would travel there as a bearer credential. A launch intent may
        // only name the hub while the device is still unpaired.
        val requestedAllowed = requestedHub != null
            && !paired
            && runCatching { DeviceBridge(applicationContext, requestedHub) }.isSuccess
        val hubUrl = if (requestedAllowed) requestedHub!! else storedHub
        if (hubUrl != savedHub) prefs.edit().putString("hubUrl", hubUrl).apply()

        // A hub address the user sets in the page is saved here; the bridge has
        // already forgotten the device token for the old address.
        bridge = DeviceBridge(applicationContext, hubUrl) { changed ->
            prefs.edit().putString("hubUrl", changed).apply()
        }
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this)
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = false
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = false
        webView.settings.mediaPlaybackRequiresUserGesture = true
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                // Only the app's own asset origin is ever loaded.
                return !(request.url.scheme == "https" && request.url.host == "appassets.androidplatform.net")
            }
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                webView,
                "ghubPort",
                setOf("https://appassets.androidplatform.net"),
            ) { _, message, _, isMainFrame, replyProxy ->
                if (!isMainFrame) return@addWebMessageListener
                val data = message.data ?: return@addWebMessageListener
                worker.execute {
                    val reply = handleMessage(data)
                    mainHandler.post { replyProxy.postMessage(reply.toString()) }
                }
            }
        }

        // Android 16 (targetSdk 36) enforces edge-to-edge display: pad the root
        // container with system-bar, cutout, and IME insets so the chat page is
        // never drawn under the status or gesture bars.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0b0f14"))
            addView(webView, FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ))
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
        ViewCompat.requestApplyInsets(root)
        webView.loadUrl("https://appassets.androidplatform.net/index.html")
    }

    /** One message from the page: `{ id, method, path, body }`. */
    private fun handleMessage(data: String): JSONObject {
        val id = JSONObject().put("id", JSONObject.NULL)
        val parsed = runCatching { JSONObject(data) }.getOrNull()
            ?: return id.put("status", 400).put("body", JSONObject().put("error", "Invalid message"))
        val requestId = parsed.opt("id") ?: JSONObject.NULL
        val method = parsed.optString("method", "GET").uppercase()
        val path = parsed.optString("path", "")
        val body = parsed.opt("body")
        val bodyText = if (body != null && body != JSONObject.NULL) body.toString() else null
        if (path == "/api/client/open" && method == "POST") {
            // An issue link opens in the external browser, never in this WebView.
            val target = (body as? JSONObject)?.optString("url", "") ?: ""
            if (!GITHUB_ISSUE_URL.matches(target)) {
                return JSONObject().put("id", requestId).put("status", 400)
                    .put("body", JSONObject().put("error", "invalid-link").put("reason", "invalid-link"))
            }
            val opened = runCatching {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }.isSuccess
            return JSONObject().put("id", requestId).put("status", if (opened) 200 else 502)
                .put("body", JSONObject().put("opened", opened))
        }
        val envelope = bridge.handle(method, path, bodyText)
        envelope.put("id", requestId)
        return envelope
    }

    override fun onDestroy() {
        worker.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    private companion object {
        const val DEFAULT_HUB_URL = "http://127.0.0.1:47820"
        // Mirrors isGithubIssueUrl in tools/ghub-client.mjs.
        val GITHUB_ISSUE_URL = Regex("^https://github\\.com/[A-Za-z0-9][A-Za-z0-9_.-]{0,98}/[A-Za-z0-9._-]{1,100}/issues/[1-9][0-9]{0,9}$")
    }
}
