package com.aozorae.edgechat.web.nativebridge

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.aozorae.edgechat.web.MainActivity
import com.aozorae.edgechat.web.R
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.concurrent.TimeUnit
import kotlin.random.Random
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

internal fun InboxSession.inboxRequest(pendingRoomId: Int? = null): Request {
    val path = if (pendingRoomId == null) "/api/inbox/ws?native=1" else "/api/calls/$pendingRoomId/pending"
    return Request.Builder()
        .url(origin.trimEnd('/') + path)
        .header("Authorization", "Bearer $token")
        .build()
}

// No WebView lifecycle dependency. The server only delivers notification events to this socket.
class InboxService : Service() {
    companion object {
        private const val CHANNEL = "edgechat_inbox"
        private const val NOTIFICATION_ID = 0x454349
        @Volatile private var running: WeakReference<InboxService>? = null
        private val client = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .pingInterval(30, TimeUnit.SECONDS)
            .build()

        fun start(context: Context): Boolean {
            if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
            return try {
                ContextCompat.startForegroundService(context, Intent(context, InboxService::class.java))
                true
            } catch (_: IllegalStateException) {
                // Android may have put the activity in the background during the permission prompt.
                false
            } catch (_: SecurityException) {
                false
            }
        }

        // Calling stopService between startForegroundService and startForeground
        // can terminate the app. Pending starts re-read the login themselves.
        // Serialize shutdown with the service's socket and start ID updates.
        fun sessionClosed(key: String) {
            val service = running?.get() ?: return
            service.worker.post {
                if (service.session?.key == key) service.stopListening()
            }
        }
    }

    // The worker owns the socket, retry timer and pending call request. Every asynchronous callback
    // checks its source so an old connection cannot tear down a newly signed-in account.
    private val thread = HandlerThread("EdgeChatInbox")
    private lateinit var worker: Handler
    private lateinit var connectivity: ConnectivityManager
    private var network: Network? = null
    private var session: InboxSession? = null
    private var socket: WebSocket? = null
    private var pending: Call? = null
    private var attempt = 0
    private var latestStart = 0
    @Volatile private var connected = false
    private val retry = Runnable { connect() }
    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(available: Network) {
            worker.post {
                if (available == network) return@post
                network = available
                disconnect()
                attempt = 0
                connect()
            }
        }

        override fun onLost(lost: Network) {
            worker.post {
                if (network != lost) return@post
                network = null
                disconnect()
            }
        }
    }

    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, getString(R.string.inbox_service_channel), NotificationManager.IMPORTANCE_LOW),
            )
        }
        thread.start()
        worker = Handler(thread.looper)
        connectivity = getSystemService(ConnectivityManager::class.java)
        network = connectivity.activeNetwork
        connectivity.registerDefaultNetworkCallback(networks)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, statusNotification())
        running = WeakReference(this)
        worker.post {
            latestStart = startId
            val next = NativeInbox.session(this)
            if (next == null || !NotificationManagerCompat.from(this).areNotificationsEnabled()) {
                stopListening()
                return@post
            }
            if (next.key != session?.key || next.token != session?.token || next.origin != session?.origin) {
                disconnect()
                attempt = 0
            }
            session = next
            connect()
        }
        return START_STICKY
    }

    private fun statusNotification() = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_stat_edgechat)
        .setContentTitle(getString(R.string.app_name))
        .setContentText(getString(if (connected) R.string.inbox_service_active else R.string.inbox_service_reconnecting))
        .setContentIntent(PendingIntent.getActivity(
            this, NOTIFICATION_ID, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        ))
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .setOnlyAlertOnce(true)
        .setOngoing(true)
        .build()

    private fun setConnected(value: Boolean) {
        if (connected == value) return
        connected = value
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) {
            getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, statusNotification())
        }
    }

    private fun connect() {
        val account = session ?: return
        if (socket != null || network == null) return
        worker.removeCallbacks(retry)
        val request = try {
            account.inboxRequest()
        } catch (_: IllegalArgumentException) {
            stopListening()
            return
        }
        socket = client.newWebSocket(request, listener)
    }

    private fun disconnect() {
        worker.removeCallbacks(retry)
        pending?.cancel()
        pending = null
        socket?.cancel()
        socket = null
        setConnected(false)
    }

    private fun stopListening() {
        session = null
        disconnect()
        stopSelf(latestStart)
    }

    private fun lost(source: WebSocket, code: Int?) {
        worker.post {
            if (source !== socket) return@post
            if (code == 401 || code == 403 || code == 4401) {
                session?.let { NativeInbox.invalidate(this, it.key) }
                stopListening()
                return@post
            }
            disconnect()
            val delay = minOf(60_000L, 1_000L shl attempt)
            attempt = minOf(attempt + 1, 6)
            worker.postDelayed(retry, delay + Random.nextLong(500))
        }
    }

    private val listener = object : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, text: String) {
            if (text.length > 64 * 1024) return
            worker.post {
                if (webSocket !== socket) return@post
                val account = session ?: return@post
                val event = runCatching { JSONObject(text) }.getOrNull() ?: return@post
                when (event.optString("type")) {
                    "ready" -> {
                        setConnected(true)
                        attempt = 0
                        HuaweiPush.onConnected(this@InboxService, account.key)
                        // A hangup could have been missed during a network change. Check the
                        // ringing room as well, even when the server has already dropped its hint.
                        val roomId = event.optInt("pendingRoomId").takeIf { it > 0 } ?: IncomingCalls.current?.room
                        if (roomId != null) recoverInvite(account, roomId)
                        else NativeInbox.clearStaleCall(this@InboxService, account, null)
                    }
                    "room_message", "call_invite", "call_ended", "call_negotiate" -> {
                        if (event.optString("type") != "room_message") {
                            // Live calls supersede a pending snapshot, particularly a late hangup.
                            pending?.cancel()
                            pending = null
                        }
                        NativeInbox.receive(this@InboxService, account, event)?.let { webSocket.send(it) }
                    }
                }
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            lost(webSocket, code)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            lost(webSocket, response?.code)
        }
    }

    private fun recoverInvite(account: InboxSession, roomId: Int) {
        val previous = IncomingCalls.current
        val request = account.inboxRequest(roomId)
        pending?.cancel()
        pending = client.newCall(request)
        pending?.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                worker.post { if (pending === call) pending = null }
            }

            override fun onResponse(call: Call, response: Response) {
                val result = response.use {
                    if (!it.isSuccessful) null else runCatching {
                        JSONObject(it.peekBody(64 * 1024L).string())
                    }.getOrNull()
                }
                worker.post {
                    if (pending !== call) return@post
                    pending = null
                    val current = session?.takeIf { it.key == account.key } ?: return@post
                    if (result == null || !result.has("invite")) return@post
                    if (result.isNull("invite")) {
                        if (previous == null || previous.room == roomId) {
                            NativeInbox.clearStaleCall(this@InboxService, current, previous)
                        }
                        return@post
                    }
                    val invite = result.optJSONObject("invite")
                    if (invite?.optString("type") == "call_invite" && invite.optInt("roomId") == roomId &&
                        invite.optInt("calleeId") == current.userId && invite.optLong("expiresAt") > System.currentTimeMillis()
                    ) {
                        NativeInbox.receive(this@InboxService, current, invite)?.let { socket?.send(it) }
                    }
                }
            }
        })
    }

    override fun onDestroy() {
        if (running?.get() === this) running = null
        connectivity.unregisterNetworkCallback(networks)
        worker.removeCallbacksAndMessages(null)
        worker.post {
            session = null
            connected = false
            disconnect()
            thread.quitSafely()
        }
        super.onDestroy()
    }
}
