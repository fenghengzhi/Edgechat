package com.aozorae.edgechat.web.nativebridge

import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import java.util.UUID

object NativeInbox {
    @Volatile var resumed = false
    @Volatile var chatOpen = false
    private var loaded = false
    private var current: InboxSession? = null
    private val recent = LinkedHashSet<String>()
    private var registeredInstance: String? = null
    private var ringing: String? = null

    @Synchronized
    fun session(context: Context): InboxSession? {
        if (!loaded) {
            current = InboxStorage.load(context)
            loaded = true
        }
        return current
    }

    private fun replace(context: Context, value: InboxSession?) {
        InboxStorage.save(context, value)
        current = value
        loaded = true
    }

    @Synchronized
    fun configure(context: Context, login: InboxSession?): Boolean {
        val old = session(context)
        val restoreHuawei = old?.huawei != null && !HuaweiPush.restored(old.key)
        val sameUser = old != null && login != null && old.userId == login.userId &&
            old.origin == login.origin && old.token == login.token
        if (!sameUser) {
            replace(context, null)
            context.stopService(Intent(context, InboxService::class.java))
            if (old != null) {
                OfflinePushService.disconnect(context, old)
                HuaweiPush.disconnect(context, old)
                InboxNotifications.clear(context, old.huawei != null)
            }
            ringing = null
            registeredInstance = null
            recent.clear()
            context.getSharedPreferences("inbox.latest", Context.MODE_PRIVATE).edit().clear().apply()
        }
        if (login == null) return false
        val next = if (sameUser) old!!.copy(mutedRooms = login.mutedRooms) else login
        if (next != old) replace(context, next)
        if (next.pushInstance.isNotEmpty() && (next != old || registeredInstance != next.pushInstance)) {
            runCatching { OfflinePushService.register(context, next) }
        }
        if (next.huawei != null && (next != old || restoreHuawei)) {
            HuaweiPush.refresh(context, next, restoreHuawei)
        }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        return InboxService.start(context)
    }

    @Synchronized
    fun invalidate(context: Context, key: String) {
        if (session(context)?.key == key) configure(context, null)
    }

    @Synchronized
    fun setOffline(context: Context, enabled: Boolean) {
        val old = session(context) ?: error("Notifications disabled")
        if (!enabled) {
            registeredInstance = null
            replace(context, old.copy(pushInstance = "", endpoint = ""))
            OfflinePushService.disconnect(context, old)
            return
        }
        val next = old.copy(pushInstance = old.pushInstance.ifBlank { UUID.randomUUID().toString() }, huawei = null)
        replace(context, next)
        HuaweiPush.disconnect(context, old)
        OfflinePushService.register(context, next)
    }

    // Ignore a delayed callback from an earlier login or a superseded registration.
    @Synchronized
    internal fun setHuawei(context: Context, source: InboxSession, value: HuaweiSubscription?): InboxSession? {
        val old = session(context) ?: return null
        if (old.key != source.key || old.huawei != source.huawei) return null
        val next = if (value == null) old.copy(huawei = null)
            else old.copy(huawei = value, pushInstance = "", endpoint = "")
        if (next != old) replace(context, next)
        if (value != null && old.pushInstance.isNotBlank()) OfflinePushService.disconnect(context, old)
        return next
    }

    @Synchronized
    fun setEndpoint(context: Context, instance: String, endpoint: String): Boolean {
        val login = session(context) ?: return false
        if (instance.isEmpty() || login.pushInstance != instance) return false
        registeredInstance = instance.takeIf { endpoint.isNotBlank() }
        if (login.endpoint != endpoint) replace(context, login.copy(endpoint = endpoint))
        return true
    }

    private fun remember(id: String): Boolean {
        if (!recent.add(id)) return false
        if (recent.size > 256) recent.remove(recent.first())
        return true
    }

    @Synchronized
    fun dismissCall(context: Context, id: String, ended: Boolean = false) {
        if (id.isEmpty()) return
        if (ended) remember("ended:$id")
        if (session(context)?.huawei != null && (ringing == null || ringing == id)) {
            HuaweiNotification.dismissCall(context)
        }
        if (ringing == id) ringing = null
        InboxNotifications.dismissCall(context, id)
    }

    @Synchronized
    fun receive(context: Context, source: InboxSession, event: JSONObject) {
        val login = session(context)?.takeIf { it.key == source.key } ?: return
        val type = event.optString("type")
        if (type == "call_negotiate" || type == "call_ended") {
            dismissCall(context, event.optString("callId"), ended = true)
            return
        }
        if (resumed && chatOpen) {
            // Remember foreground messages too. A delayed distributor packet must
            // not alert again once the user leaves the app.
            val room = event.optJSONObject("room")
            if (type == "room_message" || type == "message") {
                recordMessage(context, room?.optInt("id") ?: event.optInt("roomId"), event.optLong("messageId"))
            }
            return
        }
        when (type) {
            "call_invite" -> {
                if (event.optInt("calleeId") != login.userId) return
                val users = event.optJSONArray("users") ?: return
                val caller = (0 until users.length()).mapNotNull { users.optJSONObject(it) }
                    .firstOrNull { it.optInt("id") == event.optInt("callerId") } ?: return
                incoming(context, login, event, caller.optString("name"))
            }
            "room_message" -> {
                val room = event.optJSONObject("room") ?: return
                val kind = room.optString("kind")
                val id = room.optInt("id")
                val attention = event.optBoolean("mentionsMe") || event.optBoolean("replyToMe")
                if (login.muted(kind, id) && !attention) return
                val sender = event.optJSONObject("sender")
                val dm = kind == "dm"
                val title = if (dm) sender?.optString("displayName").orEmpty().ifBlank {
                    sender?.optString("username").orEmpty()
                } else room.optString("name")
                val preview = if (dm || attention) event.optString("contentPreview") else ""
                message(context, login, kind, id, event.optLong("messageId"), title, preview,
                    if (dm) sender?.optString("avatarUrl") else null)
            }
            "message" -> {
                val id = event.optInt("roomId")
                if (event.optInt("recipientId") != login.userId || login.muted("dm", id)) return
                message(context, login, "dm", id, event.optLong("messageId"),
                    event.optString("senderName"), event.optString("preview"), event.optString("avatarUrl"))
            }
        }
    }

    @Synchronized
    fun incoming(context: Context, login: InboxSession, event: JSONObject, name: String, viaHuawei: Boolean = false) {
        if (session(context)?.key != login.key) return
        val id = event.optString("callId")
        val room = event.optInt("roomId")
        val expires = event.optLong("expiresAt")
        val media = event.optString("media")
        if (room <= 0 || login.muted("dm", room) || name.isBlank() || media !in setOf("audio", "video")) return
        if (!id.matches(Regex("[a-fA-F0-9-]{36}")) || expires <= System.currentTimeMillis()) return
        if (ringing == id || "ended:$id" in recent) return
        if (!viaHuawei && login.huawei?.registered == true && !resumed) return
        ringing?.let { dismissCall(context, it, ended = true) }
        ringing = id
        InboxNotifications.incoming(context, login, room, id, name, media, expires)
    }

    @Synchronized
    fun message(context: Context, login: InboxSession, kind: String, roomId: Int, messageId: Long,
                title: String, body: String, avatar: String?, viaHuawei: Boolean = false) {
        if (session(context)?.key != login.key || roomId <= 0 || kind !in setOf("dm", "public", "private")) return
        if (!viaHuawei && kind == "dm" && login.huawei?.registered == true && !resumed) return
        if (!recordMessage(context, roomId, messageId)) return
        InboxNotifications.message(context, login, kind, roomId, title, body, avatar)
    }

    private fun recordMessage(context: Context, roomId: Int, messageId: Long): Boolean {
        if (roomId <= 0 || messageId <= 0) return true
        val latest = context.getSharedPreferences("inbox.latest", Context.MODE_PRIVATE)
        val room = roomId.toString()
        if (messageId <= latest.getLong(room, 0)) return false
        latest.edit().putLong(room, messageId).apply()
        return true
    }
}
