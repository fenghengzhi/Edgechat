package com.aozorae.edgechat.web.nativebridge

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.UUID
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
