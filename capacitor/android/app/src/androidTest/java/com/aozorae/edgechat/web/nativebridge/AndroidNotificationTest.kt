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
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AndroidNotificationTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    @Before
    fun prepareTestNotifications() {
        // Never reconfigure a signed-in installation. Some Huawei API 31 builds already enforce
        // POST_NOTIFICATIONS, so check for the platform permission as well as the API level.
        assumeTrue(NativeInbox.session(context) == null)
        if (Build.VERSION.SDK_INT >= 28 && !manager.areNotificationsEnabled() &&
            runCatching { context.packageManager.getPermissionInfo(Manifest.permission.POST_NOTIFICATIONS, 0) }.isSuccess
        ) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
    }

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

    private fun assertRinging(id: String, media: String, name: String): IncomingInvite {
        val invite = requireNotNull(IncomingCalls.current)
        assertEquals(id, invite.id)
        assertEquals(media, invite.media)
        assertEquals(name, invite.title)
        assertSame(invite, IncomingCalls.snapshot(id))
        val call = awaitNotification("edgechat:call:$id")!!
        assertEquals(Notification.CATEGORY_CALL, call.category)
        assertEquals(Notification.VISIBILITY_PRIVATE, call.visibility)
        assertTrue((call.flags and Notification.FLAG_ONGOING_EVENT) != 0)
        assertTrue((call.flags and Notification.FLAG_INSISTENT) != 0)
        assertEquals(IncomingCalls.displayIntent(context, id), call.contentIntent)
        assertEquals(2, call.actions.size)
        assertTrue(call.actions.any { it.actionIntent == IncomingCalls.declineIntent(context, NativeInbox.session(context)!!, invite) })
        assertNotEquals(call.actions[0].actionIntent, call.actions[1].actionIntent)
        if (Build.VERSION.SDK_INT >= 26) {
            assertEquals("edgechat_incoming_calls", call.channelId)
            assertTrue(call.timeoutAfter in 1L..35_000L)
        }
        val fullScreen = Build.VERSION.SDK_INT < 34 || manager.canUseFullScreenIntent()
        if (fullScreen) assertEquals(call.contentIntent, call.fullScreenIntent)
        else assertNull(call.fullScreenIntent)
        if (Build.VERSION.SDK_INT >= 31 && fullScreen) {
            // Android owns the localized labels in its CallStyle template.
            assertEquals(Notification.CallStyle::class.java.name, call.extras.getString(Notification.EXTRA_TEMPLATE))
        } else {
            val label = if (media == "audio") R.string.incoming_audio else R.string.incoming_video
            assertEquals(context.getString(label), call.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        }
        assertEquals(name, call.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        return invite
    }

    @Test
    fun huaweiAcknowledgesOnlyHandledEventsAndRespectsPreviewConsent() {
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
            val incoming = assertRinging(id, "audio", "EdgeChat")
            assertTrue(NativeInbox.presentFromWeb(context, call.put("name", "Alex")))
            assertSame(incoming, IncomingCalls.current)
            assertNull(NativeInbox.receive(context, login, call.put("type", "call_ended")))
            assertNull(IncomingCalls.current)
            awaitNotification("edgechat:call:$id", false)
            assertNull(NativeInbox.receive(context, login, call.put("type", "call_invite")))
            assertTrue(NativeInbox.presentFromWeb(context, call))
            assertNull(IncomingCalls.current)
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
            assertTrue(NativeInbox.incoming(context, login, invite, "Alex"))
            val incoming = assertRinging(id, "video", "Alex")
            assertNull(find("edgechat:dm:2"))
            assertEquals("Hello", find("edgechat:dm:1")!!.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            val intent = InboxNotifications.answerIntent(context, login, incoming)
            assertNull(InboxNotifications.consume(context, Intent(intent).putExtra("loginKey", "old-login")))
            assertSame(incoming, IncomingCalls.current)
            val target = InboxNotifications.consume(context, intent)!!
            assertEquals("answer", target.getString("action"))
            assertEquals(id, target.getString("callId"))
            assertEquals("video", target.getString("media"))
            assertEquals(1, target.getInt("id"))
            assertEquals(invite.getLong("expiresAt"), target.getLong("expiresAt"))
            assertNull(InboxNotifications.consume(context, intent))
            assertNull(IncomingCalls.current)
            assertFalse(NativeInbox.incoming(context, login, invite, "Alex"))
            awaitNotification(tag, false)
        } finally {
            NativeInbox.configure(context, null)
        }
        assertNull(InboxStorage.load(context))
        awaitNotification("edgechat:dm:1", false)
    }

    @Test
    fun expiredOrSupersededCallsCannotKeepRingingOrDismissAnotherCall() {
        val login = InboxSession("https://127.0.0.1:1", 123, "test-session", setOf("dm:2"))
        fun event(id: String, ttl: Long) = JSONObject().put("callId", id).put("media", "audio")
            .put("roomId", 1).put("expiresAt", System.currentTimeMillis() + ttl)
        val first = UUID.randomUUID().toString()
        val next = UUID.randomUUID().toString()
        try {
            NativeInbox.configure(context, login)
            assertFalse(NativeInbox.incoming(context, login, event(first, -1), "Alex"))
            assertFalse(NativeInbox.incoming(context, login, event(first, 35_000).put("roomId", 2), "Alex"))
            assertNull(IncomingCalls.current)
            assertTrue(NativeInbox.incoming(context, login, event(first, 35_000), "Alex"))
            awaitNotification("edgechat:call:$first")
            val previous = requireNotNull(IncomingCalls.current)
            assertTrue(NativeInbox.incoming(context, login, event(next, 2_000), "Sam"))
            assertNull(IncomingCalls.snapshot(first))
            NativeInbox.clearStaleCall(context, login, previous)
            NativeInbox.receive(context, login, JSONObject().put("type", "call_ended").put("callId", first))
            IncomingCalls.decline(context, first)
            assertEquals(next, IncomingCalls.current?.id)
            awaitNotification("edgechat:call:$first", false)
            val deadline = SystemClock.elapsedRealtime() + 5_000
            while (IncomingCalls.current != null && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
            assertNull(IncomingCalls.current)
            awaitNotification("edgechat:call:$next", false)
            assertFalse(NativeInbox.incoming(context, login, event(next, 35_000), "Sam"))
        } finally {
            NativeInbox.configure(context, null)
        }
    }
}
