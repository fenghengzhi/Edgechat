package com.aozorae.edgechat.web.nativebridge

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.aozorae.edgechat.web.R
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AndroidNotificationTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    private fun find(tag: String) = manager.activeNotifications.find { it.tag == tag }?.notification

    private fun awaitNotification(tag: String, visible: Boolean = true): Notification? {
        val end = SystemClock.elapsedRealtime() + 4000
        do {
            val notification = find(tag)
            if ((notification != null) == visible) return notification
            SystemClock.sleep(50)
        } while (SystemClock.elapsedRealtime() < end)
        throw AssertionError("Timed out checking notification $tag, visible=$visible")
    }

    @Test
    fun huaweiAcknowledgesOnlyHandledEventsAndRespectsPreviewConsent() {
        assumeTrue(NativeInbox.session(context) == null)
        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        val login = InboxSession("https://127.0.0.1:1", 123, "test-session", setOf("dm:2", "public:7", "private:8"),
            silentRooms = setOf("private:10"))
        val binding = HuaweiSubscription(token = "test-huawei-token")
        val id = UUID.randomUUID().toString()
        val wasResumed = NativeInbox.resumed
        val wasOpen = NativeInbox.chatOpen
        fun dm(room: Int, kind: String = "dm") = JSONObject().put("type", "room_message")
            .put("room", JSONObject().put("id", room).put("kind", kind))
            .put("messageId", 90).put("contentPreview", "Hello")
            .put("sender", JSONObject().put("displayName", "Alex").put("avatarUrl", "/files/1"))
        fun ack(event: JSONObject): JSONObject {
            val result = JSONObject(requireNotNull(NativeInbox.receive(context, login, event)))
            assertEquals(4, result.length())
            assertEquals("huawei_ack", result.getString("type"))
            assertEquals(binding.instance, result.getString("instance"))
            return result
        }
        try {
            NativeInbox.configure(context, login)
            NativeInbox.resumed = true
            NativeInbox.chatOpen = true
            assertNull(NativeInbox.receive(context, login, dm(9)))
            NativeInbox.setHuawei(context, login, binding)
            assertNull(NativeInbox.receive(context, login.copy(key = "stale"), dm(6)))
            assertNull(NativeInbox.receive(context, login, dm(2)))
            assertEquals(3, ack(dm(3, "public")).getInt("roomId"))
            assertNull(NativeInbox.receive(context, login, dm(7, "public")))
            assertEquals(7, ack(dm(7, "public").put("mentionsMe", true)).getInt("roomId"))
            assertNull(NativeInbox.receive(context, login, dm(8, "private")))
            assertEquals(8, ack(dm(8, "private").put("replyToMe", true)).getInt("roomId"))
            assertNull(NativeInbox.receive(context, login, dm(10, "private").put("mentionsMe", true)))
            assertNull(NativeInbox.receive(context, login, dm(10, "private").put("replyToMe", true)))
            assertEquals(login.silentRooms, InboxStorage.load(context)?.silentRooms)
            assertEquals(4, ack(dm(4)).getInt("roomId"))
            assertNull(find("edgechat:dm:4"))
            NativeInbox.resumed = false
            NativeInbox.chatOpen = false
            val group = dm(11, "private").put("mentionsMe", true)
            group.getJSONObject("room").put("name", "Friends")
            assertEquals(11, ack(group).getInt("roomId"))
            val hidden = awaitNotification("edgechat:private:11")!!
            assertEquals("EdgeChat", hidden.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(context.getString(R.string.group_message),
                hidden.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            val message = ack(dm(5))
            assertEquals(5, message.getInt("roomId"))
            assertEquals(90L, message.getLong("messageId"))
            val notification = awaitNotification("edgechat:dm:5")!!
            assertEquals("EdgeChat", notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(context.getString(R.string.direct_message),
                notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertNull(notification.getLargeIcon())
            val call = JSONObject().put("type", "call_invite").put("callId", id).put("media", "audio")
                .put("roomId", 5).put("callerId", 10).put("calleeId", 123)
                .put("users", JSONArray().put(JSONObject().put("id", 10).put("name", "Alex")))
                .put("expiresAt", System.currentTimeMillis() + 35_000)
            assertEquals(id, ack(call).getString("callId"))
            val incoming = awaitNotification("edgechat:call:$id")!!
            assertEquals("EdgeChat", incoming.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(context.getString(R.string.incoming_audio),
                incoming.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertNull(NativeInbox.receive(context, login, call.put("type", "call_ended")))
            assertNull(NativeInbox.receive(context, login, call.put("type", "call_invite")))
            NativeInbox.setHuawei(context, NativeInbox.session(context)!!, binding.copy(preview = true))
            assertEquals(6, ack(dm(6)).getInt("roomId"))
            val revealed = awaitNotification("edgechat:dm:6")!!
            assertEquals("Alex", revealed.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("Hello", revealed.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            NativeInbox.setHuawei(context, NativeInbox.session(context)!!, binding.copy(groupPreview = true))
            assertEquals(true, InboxStorage.load(context)?.huawei?.groupPreview)
            val ordinary = dm(12, "public")
            ordinary.getJSONObject("room").put("name", "Friends")
            assertEquals(12, ack(ordinary).getInt("roomId"))
            val visible = awaitNotification("edgechat:public:12")!!
            assertEquals("Friends", visible.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("Alex：Hello", visible.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        } finally {
            NativeInbox.resumed = wasResumed
            NativeInbox.chatOpen = wasOpen
            NativeInbox.session(context)?.let { NativeInbox.setHuawei(context, it, null) }
            NativeInbox.configure(context, null)
        }
    }

    @Test
    fun backgroundMessageAndVideoInviteAreScopedToTheLogin() {
        assumeTrue(NativeInbox.session(context) == null)
        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        val login = InboxSession("https://127.0.0.1:1", 123, "test-session", setOf("dm:2"))
        val id = UUID.randomUUID().toString()
        val tag = "edgechat:call:$id"
        try {
            NativeInbox.configure(context, login)
            assertEquals(login, InboxStorage.load(context))
            val message = JSONObject().put("type", "message").put("recipientId", 123)
                .put("roomId", 1).put("messageId", 42).put("senderName", "Alex").put("preview", "Hello")
            NativeInbox.receive(context, login, message)
            val dm = awaitNotification("edgechat:dm:1")!!
            assertEquals("Alex", dm.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("Hello", dm.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertEquals(Notification.VISIBILITY_PRIVATE, dm.visibility)
            NativeInbox.receive(context, login, message.put("preview", "duplicate"))
            NativeInbox.receive(context, login, message.put("roomId", 2))
            val invite = JSONObject().put("media", "video").put("callId", id).put("roomId", 1)
                .put("expiresAt", System.currentTimeMillis() + 35_000)
            NativeInbox.incoming(context, login, invite, "Alex")
            val call = awaitNotification(tag)!!
            assertEquals(Notification.CATEGORY_CALL, call.category)
            assertEquals(2, call.actions.size)
            if (Build.VERSION.SDK_INT >= 26) assertTrue(call.timeoutAfter in 1L..35_000L)
            assertNull(find("edgechat:dm:2"))
            assertEquals("Hello", find("edgechat:dm:1")!!.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            fun answer(key: String) = Intent("com.aozorae.edgechat.web.OPEN_NOTIFICATION")
                .putExtra("loginKey", key).putExtra("callId", id).putExtra("roomKind", "dm")
                .putExtra("roomId", 1).putExtra("notificationAction", "answer").putExtra("media", "video")
                .putExtra("expiresAt", invite.getLong("expiresAt"))
            assertNull(InboxNotifications.consume(context, answer("old-login")))
            val intent = answer(login.key)
            val target = InboxNotifications.consume(context, intent)!!
            assertEquals("answer", target.getString("action"))
            assertEquals(id, target.getString("callId"))
            assertNull(InboxNotifications.consume(context, intent))
            awaitNotification(tag, false)
        } finally {
            NativeInbox.configure(context, null)
        }
        assertNull(InboxStorage.load(context))
        awaitNotification("edgechat:dm:1", false)
    }
}
