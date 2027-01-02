package com.anima.gardenhub

import android.annotation.SuppressLint
import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.FrameLayout
import android.webkit.WebResourceRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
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

    // Message notifications (#335). The conversation a tapped notification
    // named, handed to the page once through /api/client/pending-thread.
    private lateinit var notifyStore: NotifyStore
    @Volatile
    private var pendingThread: String? = null

    private val notifyPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && notifyStore.enabledSetting) {
            notifyStore.state = "disconnected"
            NotifyService.start(this)
        } else if (notifyStore.enabledSetting) {
            notifyStore.state = "permission-denied"
        }
    }

    // QR pairing scan (#354). "idle", "pending", "done" or "failed", with the
    // scanned text or the reason. The page polls /api/client/scan for it.
    @Volatile
    private var scanState = "idle"
    @Volatile
    private var scanText: String? = null
    @Volatile
    private var scanReason: String? = null

    // The page's file input opens this picker.
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val filePicker = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        fileCallback?.onReceiveValue(if (uri != null) arrayOf(uri) else emptyArray())
        fileCallback = null
    }

    private val scanLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val text = result.data?.getStringExtra(ScanActivity.EXTRA_TEXT)
        val reason = result.data?.getStringExtra(ScanActivity.EXTRA_REASON)
        if (result.resultCode == RESULT_OK && ScanRules.accept(text) != null) {
            scanText = ScanRules.accept(text)
            scanState = "done"
        } else {
            scanReason = reason ?: ScanActivity.REASON_CANCELLED
            scanState = "failed"
        }
    }

    private fun scanReply(requestId: Any, method: String): JSONObject {
        if (method == "POST") {
            if (bridge.paired()) {
                return JSONObject().put("id", requestId).put("status", 409)
                    .put("body", JSONObject().put("error", "already-paired").put("reason", "already-paired"))
            }
            scanState = "pending"
            scanText = null
            scanReason = null
            // The camera permission is asked inside the scanner, only now.
            mainHandler.post { scanLauncher.launch(Intent(this, ScanActivity::class.java)) }
            return JSONObject().put("id", requestId).put("status", 200)
                .put("body", JSONObject().put("state", "pending"))
        }
        val body = JSONObject().put("state", if (scanState == "failed") scanReason ?: "cancelled" else scanState)
        when (scanState) {
            "done" -> {
                body.put("text", scanText)
                scanState = "idle"
                scanText = null
            }
            "failed" -> {
                body.put("state", if (scanReason == ScanActivity.REASON_CANCELLED) "cancelled" else "failed")
                body.put("reason", scanReason)
                scanState = "idle"
            }
        }
        return JSONObject().put("id", requestId).put("status", 200).put("body", body)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        notifyStore = NotifyStore(applicationContext)
        NotifyService.ensureChannels(applicationContext)
        rememberThread(intent)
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
        // The page keeps pinned agents and what was last seen; no token or message text.
        webView.settings.domStorageEnabled = true
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = false
        webView.settings.mediaPlaybackRequiresUserGesture = true
        // Setting a chrome client also turns on the WebView's own confirm and
        // prompt dialogs, which renaming and deleting a room use.
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return runCatching { filePicker.launch("*/*") }.onFailure { fileCallback = null }.isSuccess
            }
        }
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
        // Back leaves an open conversation before it leaves the app.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    isEnabled = true
                }
            }
        })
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
        if (path == "/api/client/scan" && (method == "POST" || method == "GET")) return scanReply(requestId, method)
        if (path == "/api/client/notify" && method == "GET") return notifyReply(requestId)
        if (path == "/api/client/notify" && method == "POST") {
            val input = (body as? JSONObject) ?: JSONObject()
            if (input.has("show_text")) notifyStore.showText = input.optBoolean("show_text", false)
            val mute = input.optJSONObject("mute")
            if (mute != null) {
                val threadId = mute.optString("thread_id", "")
                if (!THREAD_ID.matches(threadId)) {
                    return JSONObject().put("id", requestId).put("status", 400)
                        .put("body", JSONObject().put("error", "invalid-thread").put("reason", "invalid-thread"))
                }
                notifyStore.setMuted(threadId, mute.optBoolean("muted", true))
            }
            if (input.has("enabled")) setNotifyEnabled(input.optBoolean("enabled", false))
            return notifyReply(requestId)
        }
        if (path == "/api/client/pending-thread" && method == "GET") {
            val threadId = pendingThread
            pendingThread = null
            return JSONObject().put("id", requestId).put("status", 200)
                .put("body", JSONObject().put("thread_id", threadId ?: JSONObject.NULL))
        }
        val envelope = bridge.handle(method, path, bodyText)
        if (path == "/api/client/status" && method == "GET") {
            // So the page can show which build is installed.
            envelope.optJSONObject("body")?.put("version", appVersion())
        }
        envelope.put("id", requestId)
        return envelope
    }

    private fun appVersion(): String =
        runCatching { packageManager.getPackageInfo(packageName, 0).versionName }.getOrNull() ?: ""

    private fun notifyPermitted(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    /** The setting changed. Off returns the client to showing messages only while it is open. */
    private fun setNotifyEnabled(on: Boolean) {
        notifyStore.enabledSetting = on
        if (!on) {
            notifyStore.state = "off"
            notifyStore.clearCursor()
            NotifyService.stop(applicationContext)
            return
        }
        if (notifyPermitted()) {
            notifyStore.state = "disconnected"
            NotifyService.start(applicationContext)
        } else {
            notifyStore.state = "permission-denied"
            mainHandler.post { notifyPermission.launch(Manifest.permission.POST_NOTIFICATIONS) }
        }
    }

    private fun notifyReply(requestId: Any): JSONObject {
        val enabled = notifyStore.enabledSetting
        val permitted = notifyPermitted()
        val state = when {
            !enabled -> "off"
            !permitted -> "permission-denied"
            else -> notifyStore.state
        }
        val muted = org.json.JSONArray()
        notifyStore.muted().sorted().forEach { muted.put(it) }
        return JSONObject().put("id", requestId).put("status", 200).put(
            "body",
            JSONObject()
                .put("source", "available")
                .put("enabled", enabled)
                .put("show_text", notifyStore.showText)
                .put("permission", permitted)
                .put("state", state)
                .put("muted", muted),
        )
    }

    private fun rememberThread(from: Intent?) {
        val threadId = from?.getStringExtra(EXTRA_THREAD_ID)
        if (threadId != null && THREAD_ID.matches(threadId)) pendingThread = threadId
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        rememberThread(intent)
    }

    override fun onResume() {
        super.onResume()
        // Start the service again after the system stopped it, if the setting is on.
        if (notifyStore.enabledSetting && notifyPermitted() && bridge.paired()) {
            runCatching { NotifyService.start(applicationContext) }
        }
    }

    override fun onDestroy() {
        worker.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_THREAD_ID = "threadId"
        private val THREAD_ID = Regex("^[A-Za-z0-9._:-]{1,128}$")
        private const val DEFAULT_HUB_URL = "http://127.0.0.1:47820"
        // Mirrors isGithubIssueUrl in tools/ghub-client.mjs.
        val GITHUB_ISSUE_URL = Regex("^https://github\\.com/[A-Za-z0-9][A-Za-z0-9_.-]{0,98}/[A-Za-z0-9._-]{1,100}/issues/[1-9][0-9]{0,9}$")
    }
}
