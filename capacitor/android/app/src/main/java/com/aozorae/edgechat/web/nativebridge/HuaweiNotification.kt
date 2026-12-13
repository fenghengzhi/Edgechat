package com.aozorae.edgechat.web.nativebridge

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import com.getcapacitor.JSObject
import org.json.JSONObject

internal object HuaweiNotification {
    private const val CALL_ID = 45108
    private val fields = listOf("instance", "recipientId", "type", "roomId", "roomKind", "attention",
        "messageId", "callId", "media", "expiresAt")
    private val callId = Regex("[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")

    fun dismissCall(context: Context) {
        context.getSystemService(NotificationManager::class.java).cancel(CALL_ID)
    }

    // Push Kit click_action.type=3 passes message.data as individual string
    // extras. The launcher is public. Never accept a URL or an answer/decline
    // action here, even when a packet has a valid per-subscription identifier.
    fun consume(context: Context, intent: Intent): JSObject? {
        if (!intent.hasExtra("instance")) return null
        val login = NativeInbox.session(context) ?: return null
        val data = fields.filter { intent.hasExtra(it) }.associateWith { intent.getStringExtra(it).orEmpty() }
        intent.removeExtra("instance")
        val room = room(login, data) ?: return null
        val target = JSObject().put("kind", data["roomKind"] ?: "dm").put("id", room)
            .put("recipientId", login.userId).put("serverOrigin", login.origin)
        if (data["type"] == "call") {
            NativeInbox.dismissCall(context, data.getValue("callId"))
            target.put("callId", data["callId"]).put("media", data["media"]).put("action", "open")
                .put("expiresAt", data.getValue("expiresAt").toLong())
        }
        return target
    }

    fun foreground(context: Context, data: Map<String, String>, title: String, body: String) {
        val login = NativeInbox.session(context) ?: return
        val room = room(login, data) ?: return
        // A callback means HMS left presentation to us. The user can leave
        // the foreground while the callback is in flight.
        if (NativeInbox.resumed && NativeInbox.chatOpen) return
        val kind = data["roomKind"] ?: "dm"
        val preview = login.canPreview(kind)
        val name = title.takeIf { preview && it.isNotBlank() } ?: "EdgeChat"
        if (data["type"] == "message") {
            NativeInbox.message(context, login, kind, room, data.getValue("messageId").toLong(),
                name, if (preview) body else "", null, attention = data["attention"] == "1")
        } else {
            NativeInbox.incoming(context, login, JSONObject(data), name)
        }
    }

    fun room(login: InboxSession, data: Map<String, String>, now: Long = System.currentTimeMillis()): Int? {
        val binding = login.huawei ?: return null
        if (!binding.registered || data["instance"] != binding.instance ||
            data["recipientId"]?.toIntOrNull() != login.userId) return null
        val room = data["roomId"]?.toIntOrNull()?.takeIf { it > 0 } ?: return null
        // Existing direct messages and calls omit roomKind.
        val kind = data["roomKind"] ?: "dm"
        return when (data["type"]) {
            "message" -> room.takeIf {
                (data["messageId"]?.toLongOrNull() ?: 0L) > 0 &&
                    (kind == "dm" || data["attention"] in setOf("0", "1")) &&
                    login.acceptsMessage(kind, room, data["attention"] == "1")
            }
            "call" -> room.takeIf {
                kind == "dm" && !login.muted(kind, room) && callId.matches(data["callId"].orEmpty()) &&
                    data["media"] in setOf("audio", "video") &&
                    (data["expiresAt"]?.toLongOrNull() ?: 0L) > now
            }
            else -> null
        }
    }
}
