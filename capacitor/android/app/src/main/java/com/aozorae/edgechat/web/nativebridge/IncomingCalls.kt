package com.aozorae.edgechat.web.nativebridge

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import com.aozorae.edgechat.web.R
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

internal data class IncomingInvite(
    val id: String, val room: Int, val title: String, val media: String, val expiresAt: Long,
) {
    fun valid() = room > 0 && title.isNotBlank() && idPattern.matches(id) &&
        media in setOf("audio", "video")

    fun active(now: Long) = valid() && expiresAt > now

    companion object {
        private val idPattern = Regex("[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}")
    }
}

// All changes, including logout, are serialized with the inbox. The notification, full-screen
// activity and WebView share one invitation. Neither the caller identity nor a login is in the UI intent.
internal object IncomingCalls {
    private val main = Handler(Looper.getMainLooper())
    private var host = WeakReference<Activity>(null)
    @Volatile var current: IncomingInvite? = null
        private set
    private var deadline: Runnable? = null

    fun foreground(activity: Activity?) { host = WeakReference(activity) }

    fun snapshot(callId: String): IncomingInvite? =
        current?.takeIf { it.id == callId && it.expiresAt > System.currentTimeMillis() }

    private fun screen(context: Context, id: String) = Intent(context, IncomingCallActivity::class.java)
        .setData(Uri.Builder().scheme("edgechat-ring").authority("incoming").appendPath(id).build())
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
        .putExtra("callId", id)

    fun displayIntent(context: Context, id: String): PendingIntent =
        PendingIntent.getActivity(context, 0, screen(context, id), PendingIntent.FLAG_IMMUTABLE)

    fun declineIntent(context: Context, login: InboxSession, invite: IncomingInvite): PendingIntent {
        // An immutable, explicit broadcast can survive process death. Never put a token or caller name in it.
        val intent = Intent(context, DeclineCallReceiver::class.java)
            .setData(Uri.Builder().scheme("edgechat-ring").authority("decline").appendPath(invite.id).build())
            .putExtra("loginKey", login.key).putExtra("room", invite.room)
            .putExtra("media", invite.media).putExtra("expiresAt", invite.expiresAt)
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    }

    // Called under NativeInbox's lock. Install the snapshot before Android launches the full-screen intent.
    fun show(context: Context, login: InboxSession, invite: IncomingInvite): Boolean {
        val app = context.applicationContext
        current = invite
        if (!InboxNotifications.incoming(app, login, invite)) {
            current = null
            return false
        }
        // A cold start can recover the same call while the system push is still on screen.
        if (login.huawei != null) HuaweiNotification.dismissCall(app)
        val expire = Runnable {
            synchronized(NativeInbox) {
                if (current === invite) NativeInbox.dismissCall(app, invite.id, ended = true)
            }
        }
        deadline = expire
        main.postDelayed(expire, (invite.expiresAt - System.currentTimeMillis()).coerceIn(1L, 45_000L))
        // Only the visible chat may navigate directly. Background launches go through Android's
        // call notification, respecting the user's lock screen and full-screen intent settings.
        main.post {
            val activity = host.get() ?: return@post
            if (current === invite && NativeInbox.resumed && NativeInbox.chatOpen && !activity.isFinishing) {
                runCatching { activity.startActivity(screen(activity, invite.id)) }
            }
        }
        return true
    }

    fun clear(id: String) {
        if (current?.id != id) return
        current = null
        deadline?.let { main.removeCallbacks(it) }
        deadline = null
    }

    fun answer(activity: Activity, id: String) {
        synchronized(NativeInbox) {
            val invite = snapshot(id) ?: return
            val login = NativeInbox.session(activity) ?: return
            // The visible WebView checks /pending and requests media permissions before accepting.
            // Do not accept from a second signaling client or put the chat itself over the keyguard.
            activity.startActivity(InboxNotifications.answerIntent(activity, login, invite))
            NativeInbox.dismissCall(activity, id, ended = true)
        }
        activity.finish()
    }

    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(7, TimeUnit.SECONDS).build()

    fun decline(context: Context, id: String, action: Intent? = null, done: () -> Unit = {}) {
        val app = context.applicationContext
        val request = synchronized(NativeInbox) {
            val login = NativeInbox.session(app) ?: return done()
            if (action != null && action.getStringExtra("loginKey") != login.key) return done()
            val invite = snapshot(id) ?: run {
                if (action == null || current != null || NativeInbox.hasEnded(id)) return done()
                IncomingInvite(id, action.getIntExtra("room", 0), "EdgeChat", action.getStringExtra("media").orEmpty(),
                    action.getLongExtra("expiresAt", 0)).takeIf { it.active(System.currentTimeMillis()) } ?: return done()
            }
            NativeInbox.dismissCall(app, id, ended = true)
            login.rejectRequest(invite)
        }
        // Rejection is independent of microphone permission and WebView startup.
        client.newCall(request).enqueue(object : Callback {
            private fun finish(success: Boolean) {
                if (!success) main.post { Toast.makeText(app, R.string.decline_failed, Toast.LENGTH_SHORT).show() }
                done()
            }
            override fun onFailure(call: Call, e: IOException) = finish(false)
            override fun onResponse(call: Call, response: Response) =
                response.use { finish(it.isSuccessful || it.code == 410 || it.code == 409) }
        })
    }
}

internal fun InboxSession.rejectRequest(invite: IncomingInvite): Request {
    require(invite.valid())
    val json = """{"type":"reject","callId":"${invite.id}","clientId":"${UUID.randomUUID()}"}"""
    return Request.Builder().url(origin.trimEnd('/') + "/api/calls/${invite.room}/action")
        .header("Authorization", "Bearer $token")
        .post(json.toRequestBody("application/json".toMediaType())).build()
}

class DeclineCallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.data?.lastPathSegment ?: return
        val result = goAsync()
        IncomingCalls.decline(context, id, intent) { result.finish() }
    }
}
