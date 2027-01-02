package com.anima.gardenhub

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

/**
 * Foreground service for message notifications (#335). It asks the hub for the
 * thread list with the device credential the app already holds (through
 * [DeviceBridge], so the same route rule applies) and posts a local
 * notification for each new incoming message. No third-party push service is
 * involved: message data goes only between this phone and the hub. The rules
 * live in [NotifyRules]; this class only does the Android work around them.
 */
class NotifyService : Service() {
    private val lock = Object()

    @Volatile
    private var running = false
    private var thread: Thread? = null
    private var network: ConnectivityManager.NetworkCallback? = null
    private var bridge: DeviceBridge? = null
    private var bridgeHub: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val store = NotifyStore(this)
        if (!store.enabledSetting) {
            stopSelf()
            return START_NOT_STICKY
        }
        startForegroundCompat(ongoing("Connecting to the hub"))
        if (!running) {
            running = true
            thread = Thread({ loop(store) }, "ghub-notify").also { it.start() }
            watchNetwork()
        }
        return START_STICKY
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(ONGOING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(ONGOING_ID, notification)
        }
    }

    /** A regained network wakes the loop at once, so missed messages arrive without waiting. */
    private fun watchNetwork() {
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                synchronized(lock) { lock.notifyAll() }
            }
        }
        network = callback
        runCatching { manager.registerDefaultNetworkCallback(callback) }
    }

    private fun loop(store: NotifyStore) {
        var last = ""
        while (running) {
            val state = runCatching { cycle(store) }.getOrDefault("disconnected")
            store.state = state
            if (state != last) {
                last = state
                notificationManager().notify(ONGOING_ID, ongoing(describe(state)))
            }
            if (state == "off" || state == "not-paired" || state == "revoked") {
                // Nothing to watch until the owner pairs again or turns the setting on;
                // the app starts the service again when it opens.
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return
            }
            synchronized(lock) { if (running) lock.wait(POLL_MS) }
        }
    }

    private fun cycle(store: NotifyStore): String {
        val hubUrl = getSharedPreferences("garden-hub", MODE_PRIVATE).getString("hubUrl", null)
            ?: DEFAULT_HUB_URL
        if (bridge == null || bridgeHub != hubUrl) {
            bridge = runCatching { DeviceBridge(applicationContext, hubUrl) }.getOrNull()
            bridgeHub = hubUrl
        }
        val current = bridge ?: return "disconnected"
        val paired = current.paired()
        val reply = if (store.enabledSetting && paired) fetchLatest(current) else NotifyRules.Reply(0, emptyList())
        val outcome = NotifyRules.poll(bridgeHub ?: hubUrl, current.paired() && paired, store, reply, canPost())
        if (outcome.notify.isNotEmpty()) post(outcome, store.showText)
        return outcome.state
    }

    private fun fetchLatest(current: DeviceBridge): NotifyRules.Reply {
        val envelope = runCatching { current.handle("GET", "/api/hub/api/mail/threads", null) }.getOrNull()
            ?: return NotifyRules.Reply(0, emptyList())
        val status = envelope.optInt("status", 0)
        val body = envelope.optJSONObject("body") ?: return NotifyRules.Reply(status, emptyList())
        val threads = body.optJSONArray("threads") ?: return NotifyRules.Reply(status, emptyList())
        val latest = ArrayList<NotifyRules.Latest>()
        for (index in 0 until threads.length()) {
            val thread = threads.optJSONObject(index) ?: continue
            val message = thread.optJSONObject("latest_message") ?: continue
            val threadId = thread.optString("thread_id", "")
            val peer = thread.optString("peer", "")
            val id = message.optString("id", "")
            val at = message.optString("created_at", "")
            if (threadId.isEmpty() || id.isEmpty() || at.isEmpty()) continue
            latest.add(
                NotifyRules.Latest(
                    threadId = threadId,
                    peer = peer.ifEmpty { threadId },
                    messageId = id,
                    createdAt = at,
                    incoming = peer.isNotEmpty() && message.optString("from", "") == peer,
                    body = message.optString("body", ""),
                ),
            )
        }
        return NotifyRules.Reply(status, latest)
    }

    private fun canPost(): Boolean {
        val manager = notificationManager()
        if (!manager.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT >= 26) {
            val channel = manager.getNotificationChannel(CHANNEL_MESSAGES)
            if (channel != null && channel.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        return true
    }

    private fun post(outcome: NotifyRules.Outcome, showText: Boolean) {
        val manager = notificationManager()
        if (outcome.summary) {
            val names = outcome.notify.map { NotifyRules.withoutMeshIds(it.peer) }.distinct().joinToString(", ")
            manager.notify(SUMMARY_ID, message(
                title = "${outcome.notify.size} new messages",
                text = names,
                threadId = null,
                showText = showText,
            ))
            return
        }
        for (item in outcome.notify) {
            manager.notify(item.threadId.hashCode(), message(
                title = NotifyRules.withoutMeshIds(item.peer),
                text = NotifyRules.withoutMeshIds(item.body).take(MAX_TEXT),
                threadId = item.threadId,
                showText = showText,
            ))
        }
    }

    /** One message notification; the lock screen shows only a generic line unless the owner allowed text. */
    private fun message(title: String, text: String, threadId: String?, showText: Boolean): Notification {
        val open = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (threadId != null) open.putExtra(MainActivity.EXTRA_THREAD_ID, threadId)
        val tap = PendingIntent.getActivity(
            this,
            (threadId ?: "summary").hashCode(),
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val hidden = NotificationCompat.Builder(this, CHANNEL_MESSAGES)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle("Garden Hub")
            .setContentText("New message")
            .build()
        return NotificationCompat.Builder(this, CHANNEL_MESSAGES)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(if (showText) NotificationCompat.VISIBILITY_PUBLIC else NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(if (showText) null else hidden)
            .build()
    }

    private fun ongoing(text: String): Notification {
        val tap = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Garden Hub")
            .setContentText(text)
            .setContentIntent(tap)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .build()
    }

    private fun describe(state: String): String = when (state) {
        "connected" -> "Watching for new messages"
        "disconnected" -> "Disconnected from the hub. Retrying."
        "blocked" -> "Messages are blocked in system settings"
        else -> "Notifications are off"
    }

    private fun notificationManager() = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    override fun onDestroy() {
        running = false
        synchronized(lock) { lock.notifyAll() }
        val store = NotifyStore(this)
        // Stopped by the system while the setting is still on: say so, never claim to be connected.
        if (store.enabledSetting && store.state == "connected") store.state = "stopped"
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        network?.let { runCatching { manager.unregisterNetworkCallback(it) } }
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_MESSAGES = "messages"
        private const val CHANNEL_SERVICE = "service"
        private const val ONGOING_ID = 1
        private const val SUMMARY_ID = 2
        private const val POLL_MS = 15_000L
        private const val MAX_TEXT = 200
        private const val DEFAULT_HUB_URL = "http://127.0.0.1:47820"

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH),
            )
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_SERVICE, "Connection status", NotificationManager.IMPORTANCE_LOW),
            )
        }

        fun start(context: Context) {
            context.startForegroundService(Intent(context, NotifyService::class.java))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, NotifyService::class.java))
        }
    }
}

/** Starts the service again after the phone restarts, when the setting is on. */
class NotifyBootReceiver : android.content.BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (NotifyStore(context).enabledSetting) runCatching { NotifyService.start(context) }
    }
}
