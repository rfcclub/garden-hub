package com.anima.gardenhub

import android.annotation.SuppressLint
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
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
        val storedHub = prefs.getString("hubUrl", null) ?: DEFAULT_HUB_URL
        val requestedHub = intent?.getStringExtra("hubUrl")
        // Once this device holds a token, an external intent may never repoint
        // the app: the launcher activity is exported, so any installed app
        // could otherwise start it with a hostile hub URL and the stored device
        // token would travel there as a bearer credential. A launch intent may
        // only name the hub while the device is still unpaired.
        val requestedAllowed = requestedHub != null
            && !DeviceBridge(applicationContext, storedHub).paired()
            && runCatching { DeviceBridge(applicationContext, requestedHub) }.isSuccess
        val hubUrl = if (requestedAllowed) requestedHub!! else storedHub
        if (hubUrl != storedHub) prefs.edit().putString("hubUrl", hubUrl).apply()

        bridge = DeviceBridge(applicationContext, hubUrl)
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

        setContentView(webView)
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
    }
}
