package com.aozorae.edgechat.web.nativebridge

import android.content.Intent
import android.content.pm.PackageManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.aozorae.edgechat.web.R
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HuaweiPushContractTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun huaweiSdkReadsTheBundledAppIdAndReceivesCallbacksPrivately() {
        val appId = context.getString(R.string.huawei_app_id)
        assertEquals(appId, HuaweiSdk.appId(context))
        val services = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SERVICES).services
        val service = services?.firstOrNull { it.name.endsWith(".HuaweiPushService") }
        if (appId.isBlank()) {
            assertNull(service)
            assertFalse(HuaweiSdk.available(context))
        } else {
            assertNotNull(service)
            assertFalse(service!!.exported)
        }
    }

    @Test
    fun offlineDisableKeepsConfirmedAndPendingTokensForRetry() {
        assumeTrue(NativeInbox.session(context) == null)
        val login = InboxSession("https://127.0.0.1:1", 5, "test-session", emptySet())
        val binding = HuaweiSubscription(token = "old-huawei-token", pendingToken = "pending-huawei-token")
        val completed = CountDownLatch(1)
        lateinit var status: JSONObject
        try {
            NativeInbox.configure(context, login)
            NativeInbox.setHuawei(context, login, binding)
            HuaweiPush.settings(context, false, null) {
                status = it
                completed.countDown()
            }
            assertTrue(completed.await(15, TimeUnit.SECONDS))
            assertEquals("network", status.getString("error"))
            assertTrue(status.getBoolean("requested"))
            assertTrue(status.getBoolean("registered"))
            assertEquals(binding, InboxStorage.load(context)?.huawei)
            assertFalse(status.toString().contains(binding.token))
            assertFalse(status.toString().contains(binding.pendingToken))
        } finally {
            NativeInbox.session(context)?.let { NativeInbox.setHuawei(context, it, null) }
            NativeInbox.configure(context, null)
        }
    }

    @Test
    fun launcherExtrasCanOnlyOpenAnExistingRoomWithoutIssuingCallCommands() {
        assumeTrue(NativeInbox.session(context) == null)
        val binding = HuaweiSubscription(token = "device")
        val login = InboxSession("https://127.0.0.1:1", 5, "test-session", emptySet())
        val id = UUID.randomUUID().toString()
        fun launch() = Intent(Intent.ACTION_MAIN).putExtra("instance", binding.instance)
            .putExtra("recipientId", "5").putExtra("roomId", "4")
        try {
            NativeInbox.configure(context, login)
            NativeInbox.setHuawei(context, login, binding)
            assertEquals(binding, InboxStorage.load(context)?.huawei)
            val message = launch().putExtra("type", "message").putExtra("messageId", "9")
            val dm = InboxNotifications.consume(context, message)!!
            assertEquals(4, dm.getInt("id"))
            assertEquals(login.origin, dm.getString("serverOrigin"))
            assertNull(InboxNotifications.consume(context, message))
            for (kind in listOf("public", "private")) {
                val group = launch().putExtra("type", "message").putExtra("messageId", "10")
                    .putExtra("roomKind", kind).putExtra("attention", "1")
                val opened = InboxNotifications.consume(context, group)!!
                assertEquals(kind, opened.getString("kind"))
                assertEquals(4, opened.getInt("id"))
                assertEquals(login.userId, opened.getInt("recipientId"))
                assertNull(InboxNotifications.consume(context, group))
            }
            val call = launch().putExtra("type", "call").putExtra("media", "video")
                .putExtra("expiresAt", (System.currentTimeMillis() + 20_000).toString())
                .putExtra("callId", id).putExtra("action", "answer").putExtra("notificationAction", "decline")
            assertNull(InboxNotifications.consume(context, Intent(call).putExtra("instance", "other-device")))
            val target = InboxNotifications.consume(context, call)!!
            assertEquals("open", target.getString("action"))
            assertEquals(id, target.getString("callId"))
            assertEquals("video", target.getString("media"))
            assertNull(InboxNotifications.consume(context, call))
        } finally {
            // This synthetic binding was never registered with a real provider.
            NativeInbox.session(context)?.let { NativeInbox.setHuawei(context, it, null) }
            NativeInbox.configure(context, null)
        }
    }
}
