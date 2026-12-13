package com.aozorae.edgechat.web.nativebridge

import android.content.Context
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
    private val ringing get() = IncomingCalls.current?.id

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
            if (old != null) {
                InboxService.sessionClosed(old.key)
                OfflinePushService.disconnect(context, old)
                HuaweiPush.disconnect(context, old)
                InboxNotifications.clear(context, old.huawei != null)
            }
            ringing?.let(IncomingCalls::clear)
            registeredInstance = null
            recent.clear()
            context.getSharedPreferences("inbox.latest", Context.MODE_PRIVATE).edit().clear().apply()
        }
        if (login == null) return false
        val next = if (sameUser) old!!.copy(mutedRooms = login.mutedRooms, silentRooms = login.silentRooms) else login
        if (next != old) replace(context, next)
        IncomingCalls.current?.takeIf { next.muted("dm", it.room) }?.let {
            dismissCall(context, it.id, ended = true)
        }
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
        check(old.huawei == null) { "Disconnect Huawei push before switching providers" }
        val next = old.copy(pushInstance = old.pushInstance.ifBlank { UUID.randomUUID().toString() })
        replace(context, next)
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
    internal fun hasEnded(id: String) = "ended:$id" in recent

    @Synchronized
    fun dismissCall(context: Context, id: String, ended: Boolean = false) {
        if (id.isEmpty()) return
        if (ended) remember("ended:$id")
        if (session(context)?.huawei != null && (ringing == null || ringing == id)) {
            HuaweiNotification.dismissCall(context)
        }
        IncomingCalls.clear(id)
        InboxNotifications.dismissCall(context, id)
    }

    @Synchronized
    internal fun clearStaleCall(context: Context, source: InboxSession, previous: IncomingInvite?) {
        val login = session(context) ?: return
        if (login.key != source.key || IncomingCalls.current !== previous) return
        if (previous != null) dismissCall(context, previous.id, ended = true)
        else if (login.huawei != null) HuaweiNotification.dismissCall(context)
    }

    // Only the native WebSocket sends the returned acknowledgement. It is
    // scoped to this installation and one event, never a whole account.
    @Synchronized
    fun receive(context: Context, source: InboxSession, event: JSONObject): String? {
        val login = session(context)?.takeIf { it.key == source.key } ?: return null
        val foreground = resumed && chatOpen
        val binding = login.huawei?.takeIf { it.registered }
        fun ack(roomId: Int) = binding?.let {
            JSONObject().put("type", "huawei_ack").put("instance", it.instance).put("roomId", roomId)
        }
        when (event.optString("type")) {
            "call_negotiate", "call_ended" -> dismissCall(context, event.optString("callId"), ended = true)
            "call_invite" -> {
                if (event.optInt("calleeId") != login.userId) return null
                val users = event.optJSONArray("users") ?: return null
                val caller = (0 until users.length()).mapNotNull { users.optJSONObject(it) }
                    .firstOrNull { it.optInt("id") == event.optInt("callerId") } ?: return null
                if (incoming(context, login, event, caller.optString("name"))) {
                    return ack(event.getInt("roomId"))?.put("callId", event.getString("callId"))?.toString()
                }
            }
            "room_message" -> {
                val room = event.optJSONObject("room") ?: return null
                val kind = room.optString("kind")
                val id = room.optInt("id")
                val attention = event.optBoolean("mentionsMe") || event.optBoolean("replyToMe")
                val dm = kind == "dm"
                val sender = event.optJSONObject("sender")
                val senderName = sender?.optString("displayName").orEmpty().ifBlank {
                    sender?.optString("username").orEmpty()
                }
                val title = if (dm) senderName else room.optString("name")
                val preview = when {
                    !dm && login.huawei?.groupPreview == true ->
                        listOf(senderName, event.optString("contentPreview")).filter { it.isNotBlank() }.joinToString("：")
                    dm || attention -> event.optString("contentPreview")
                    else -> ""
                }
                val messageId = event.optLong("messageId")
                val handled = message(context, login, kind, id, messageId, title, preview,
                    if (dm) sender?.optString("avatarUrl") else null, foreground, attention)
                if (handled && messageId > 0) return ack(id)?.put("messageId", messageId)?.toString()
            }
            "message" -> {
                val id = event.optInt("roomId")
                if (event.optInt("recipientId") != login.userId) return null
                message(context, login, "dm", id, event.optLong("messageId"),
                    event.optString("senderName"), event.optString("preview"), event.optString("avatarUrl"), foreground)
            }
        }
        return null
    }

    @Synchronized
    fun presentFromWeb(context: Context, event: JSONObject): Boolean {
        val login = session(context) ?: return false
        // Suppress a delayed WebView event after an answer, decline or hangup.
        if (hasEnded(event.optString("callId"))) return true
        return incoming(context, login, event, event.optString("name"))
    }

    @Synchronized
    fun incoming(context: Context, login: InboxSession, event: JSONObject, name: String): Boolean {
        val current = session(context)?.takeIf { it.key == login.key } ?: return false
        val id = event.optString("callId")
        val room = event.optInt("roomId")
        val title = if (current.huawei?.preview == false) "EdgeChat" else name
        val invite = IncomingInvite(id, room, title, event.optString("media"), event.optLong("expiresAt"))
        if (!invite.active(System.currentTimeMillis()) || current.muted("dm", room) || hasEnded(id)) return false
        if (ringing == id) return true
        ringing?.let { dismissCall(context, it, ended = true) }
        return IncomingCalls.show(context, current, invite)
    }

    @Synchronized
    fun message(context: Context, login: InboxSession, kind: String, roomId: Int, messageId: Long,
                title: String, body: String, avatar: String?, foreground: Boolean = false,
                attention: Boolean = false): Boolean {
        val current = session(context)?.takeIf { it.key == login.key } ?: return false
        if (!current.acceptsMessage(kind, roomId, attention)) return false
        val latest = context.getSharedPreferences("inbox.latest", Context.MODE_PRIVATE)
        val room = roomId.toString()
        val last = latest.getLong(room, 0)
        if (messageId > 0 && messageId <= last) return messageId == last
        if (!foreground) {
            val hidden = !current.canPreview(kind)
            val posted = if (hidden) InboxNotifications.message(context, current, kind, roomId, "EdgeChat", "", null)
                else InboxNotifications.message(context, current, kind, roomId, title, body, avatar)
            if (!posted) return false
        }
        if (messageId > 0) latest.edit().putLong(room, messageId).apply()
        return true
    }
}
