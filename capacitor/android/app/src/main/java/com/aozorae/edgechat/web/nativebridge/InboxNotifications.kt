package com.aozorae.edgechat.web.nativebridge

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import com.aozorae.edgechat.web.MainActivity
import com.aozorae.edgechat.web.R
import com.getcapacitor.JSObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request

private const val OPEN = "com.aozorae.edgechat.web.OPEN_NOTIFICATION"
private const val MESSAGES = "edgechat_messages"
internal const val INCOMING_CALL_CHANNEL = "edgechat_incoming_calls"
private const val NOTIFICATION_ID = 1

@SuppressLint("MissingPermission")
internal object InboxNotifications {
    private val images = Executors.newSingleThreadExecutor()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(4, TimeUnit.SECONDS).build()

    fun channels(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = context.getSystemService(NotificationManager::class.java)
        val messages = NotificationChannel(MESSAGES, context.getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_HIGH)
        messages.description = context.getString(R.string.notification_channel_description)
        val calls = NotificationChannel(INCOMING_CALL_CHANNEL, context.getString(R.string.incoming_channel),
            NotificationManager.IMPORTANCE_HIGH)
        calls.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build())
        manager.createNotificationChannels(listOf(messages, calls))
    }

    private fun openIntent(context: Context, login: InboxSession, kind: String, room: Int, action: String = "open",
                    callId: String = "", media: String = "", expires: Long = 0): Intent =
        Intent(context, MainActivity::class.java).apply {
            this.action = OPEN
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            data = Uri.Builder().scheme("edgechat-notification").authority(kind).appendPath(room.toString())
                .appendPath(callId).appendPath(action).build()
            putExtra("loginKey", login.key)
            putExtra("roomKind", kind)
            putExtra("roomId", room)
            putExtra("callId", callId)
            putExtra("media", media)
            putExtra("expiresAt", expires)
            putExtra("notificationAction", action)
        }

    fun answerIntent(context: Context, login: InboxSession, invite: IncomingInvite) =
        openIntent(context, login, "dm", invite.room, "answer", invite.id, invite.media, invite.expiresAt)

    private fun tap(context: Context, login: InboxSession, intent: Intent) =
        PendingIntent.getActivity(context, login.key.hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    fun consume(context: Context, intent: Intent?): JSObject? {
        if (intent != null && intent.action != OPEN) return HuaweiNotification.consume(context, intent)
        if (intent?.action != OPEN) return null
        intent.action = null
        val login = NativeInbox.session(context) ?: return null
        // The launcher is exported. Only the app's immutable PendingIntents carry this per-login nonce.
        if (intent.getStringExtra("loginKey") != login.key) return null
        intent.removeExtra("loginKey")
        val roomId = intent.getIntExtra("roomId", 0)
        val kind = intent.getStringExtra("roomKind") ?: return null
        if (roomId <= 0 || kind !in setOf("dm", "public", "private")) return null
        val target = JSObject().put("kind", kind).put("id", roomId)
            .put("recipientId", login.userId).put("serverOrigin", login.origin)
        val id = intent.getStringExtra("callId").orEmpty()
        if (id.isEmpty()) return target
        val expires = intent.getLongExtra("expiresAt", 0)
        val action = intent.getStringExtra("notificationAction") ?: return null
        if (expires <= System.currentTimeMillis() || action !in setOf("open", "answer", "decline")) return null
        NativeInbox.dismissCall(context, id, ended = action != "open")
        return target.put("callId", id).put("media", intent.getStringExtra("media"))
            .put("action", action).put("expiresAt", expires)
    }

    private fun canNotify(context: Context, channel: String): Boolean {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        channels(context)
        return Build.VERSION.SDK_INT < 26 || context.getSystemService(NotificationManager::class.java)
            .getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    fun incoming(context: Context, login: InboxSession, invite: IncomingInvite): Boolean {
        if (!canNotify(context, INCOMING_CALL_CHANNEL)) return false
        val manager = context.getSystemService(NotificationManager::class.java)
        val fullScreen = Build.VERSION.SDK_INT < 34 || manager.canUseFullScreenIntent()
        val video = invite.media == "video"
        val type = context.getString(if (video) R.string.incoming_video else R.string.incoming_audio)
        val caller = Person.Builder().setName(invite.title.take(96)).setImportant(true).build()
        val display = IncomingCalls.displayIntent(context, invite.id)
        val decline = IncomingCalls.declineIntent(context, login, invite)
        val answer = tap(context, login, answerIntent(context, login, invite))
        val builder = NotificationCompat.Builder(context, INCOMING_CALL_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_edgechat).setContentTitle(caller.name).setContentText(type)
            .setPriority(NotificationCompat.PRIORITY_MAX).setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setTimeoutAfter((invite.expiresAt - System.currentTimeMillis()).coerceIn(1L, 45_000L))
            .setContentIntent(display).setOngoing(true)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
        if (fullScreen) builder.setFullScreenIntent(display, true)
        if (Build.VERSION.SDK_INT >= 31 && fullScreen) {
            builder.setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer).setIsVideo(video))
        } else {
            builder.addPerson(caller)
                .addAction(0, context.getString(R.string.decline_call), decline)
                .addAction(0, context.getString(R.string.answer_call), answer)
        }
        // Let the OS loop the user's ringtone and enforce channel settings, silent mode and DND.
        val notification = builder.build()
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        return try {
            manager.notify("edgechat:call:${invite.id}", NOTIFICATION_ID, notification)
            true
        } catch (_: SecurityException) {
            false
        } catch (_: IllegalArgumentException) {
            false
        }
    }

    fun dismissCall(context: Context, id: String) {
        NotificationManagerCompat.from(context).cancel("edgechat:call:$id", NOTIFICATION_ID)
    }

    fun clear(context: Context, includeHuawei: Boolean = false) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.activeNotifications.filter {
            it.tag?.startsWith("edgechat:") == true ||
                (includeHuawei && (it.notification.flags and android.app.Notification.FLAG_FOREGROUND_SERVICE) == 0)
        }
            .forEach { manager.cancel(it.tag, it.id) }
    }

    fun message(context: Context, login: InboxSession, kind: String, room: Int, name: String, body: String, avatar: String?): Boolean {
        if (!canNotify(context, MESSAGES)) return false
        val manager = NotificationManagerCompat.from(context)
        val tag = "edgechat:$kind:$room"
        val text = body.trim().take(180).ifBlank {
            context.getString(if (kind == "dm") R.string.direct_message else R.string.group_message)
        }
        val builder = NotificationCompat.Builder(context, MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_edgechat).setColor(context.getColor(R.color.edgechat_notification))
            .setContentTitle(name.take(96).ifBlank { "EdgeChat" }).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text)).setContentIntent(tap(context, login, openIntent(context, login, kind, room)))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true).setPriority(NotificationCompat.PRIORITY_HIGH)
        val version = java.util.UUID.randomUUID().toString()
        builder.extras.putString("edgechatVersion", version)
        try {
            manager.notify(tag, NOTIFICATION_ID, builder.build())
        } catch (_: SecurityException) {
            return false
        }
        if (avatar.isNullOrBlank() || !avatar.startsWith("/files/") || avatar.length > 1024) return true
        val app = context.applicationContext
        images.execute {
            val icon = runCatching { loadAvatar(login.origin, avatar) }.getOrNull() ?: return@execute
            // Never resurrect a dismissed message or overwrite a newer message from this room.
            synchronized(NativeInbox) {
                val current = NativeInbox.session(app) ?: return@execute
                if (current.key != login.key || !current.canPreview(kind)) return@execute
                val active = app.getSystemService(NotificationManager::class.java).activeNotifications
                if (active.any { it.tag == tag && it.notification.extras.getString("edgechatVersion") == version }) {
                    manager.notify(tag, NOTIFICATION_ID, builder.setOnlyAlertOnce(true).setLargeIcon(icon).build())
                }
            }
        }
        return true
    }

    private fun loadAvatar(origin: String, path: String): Bitmap? {
        val url = Request.Builder().url(origin + path).build()
        if (!url.url.encodedPath.startsWith("/files/") || url.url.query != null) return null
        // Avatars are public. Never send the chat session to an image endpoint.
        client.newCall(url).execute().use { response ->
            val stream = response.body ?: return null
            if (!response.isSuccessful || stream.contentType()?.type != "image") return null
            if (stream.source().request(1024L * 1024 + 1)) return null
            val data = stream.source().readByteArray()
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(data, 0, data.size, options)
            val size = maxOf(options.outWidth, options.outHeight)
            if (size !in 1..8192) return null
            options.inJustDecodeBounds = false
            while (size / options.inSampleSize.coerceAtLeast(1) > 192) {
                options.inSampleSize = options.inSampleSize.coerceAtLeast(1) * 2
            }
            return BitmapFactory.decodeByteArray(data, 0, data.size, options)
        }
    }
}
