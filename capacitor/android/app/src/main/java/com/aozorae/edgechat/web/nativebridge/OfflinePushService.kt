package com.aozorae.edgechat.web.nativebridge

import android.content.Context
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

// An optional distributor can wake a stopped WebView process. Only the encrypted
// notification travels through ntfy. Login credentials go to the selected EdgeChat server.
class OfflinePushService : PushService() {
    companion object {
        private const val DISTRIBUTOR = "io.heckel.ntfy"
        private val executor = Executors.newSingleThreadExecutor()
        private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .callTimeout(4, TimeUnit.SECONDS).build()

        fun available(context: Context) = DISTRIBUTOR in UnifiedPush.getDistributors(context)

        fun register(context: Context, login: InboxSession) {
            if (!available(context)) return
            UnifiedPush.saveDistributor(context, DISTRIBUTOR)
            UnifiedPush.register(context, instance = login.pushInstance)
        }

        fun disconnect(context: Context, login: InboxSession) {
            if (login.pushInstance.isEmpty()) return
            runCatching { UnifiedPush.unregister(context, login.pushInstance) }
            if (login.endpoint.isNotEmpty()) executor.execute { unsubscribe(login) }
        }

        private fun unsubscribe(login: InboxSession) {
            send(login, "DELETE", JSONObject().put("endpoint", login.endpoint))
        }

        private fun send(login: InboxSession, method: String, data: JSONObject): Boolean = runCatching {
            val request = Request.Builder().url(login.origin + "/api/push/subscription")
                .header("Authorization", "Bearer " + login.token)
                .method(method, data.toString().toRequestBody("application/json".toMediaType())).build()
            client.newCall(request).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    private fun active(instance: String) = NativeInbox.session(this)?.takeIf {
        instance.isNotEmpty() && it.pushInstance == instance
    }

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet ?: return
        if (!endpoint.url.matches(Regex("""https://ntfy\.sh/up[A-Za-z0-9_-]{12}\?up=1"""))) return
        executor.execute {
            val login = active(instance) ?: return@execute
            val muted = login.mutedRooms.filter { it.startsWith("dm:") }
                .mapNotNull { it.substringAfter(':').toIntOrNull() }.take(1024)
            val data = JSONObject().put("endpoint", endpoint.url).put("mutedDmRoomIds", JSONArray(muted))
                .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
            if (!send(login, "POST", data)) return@execute
            if (!NativeInbox.setEndpoint(this, instance, endpoint.url)) {
                unsubscribe(login.copy(endpoint = endpoint.url))
            } else if (login.endpoint.isNotEmpty() && login.endpoint != endpoint.url) {
                unsubscribe(login)
            }
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) return
        val login = active(instance) ?: return
        val event = runCatching { JSONObject(String(message.content, Charsets.UTF_8)) }.getOrNull() ?: return
        if (event.optInt("recipientId") != login.userId) return
        when (event.optString("type")) {
            "message" -> NativeInbox.receive(this, login, event)
            "call" -> {
                val id = event.optInt("roomId")
                if (id <= 0 || event.optLong("expiresAt") <= System.currentTimeMillis()) return
                // A queued invitation can arrive after cancellation or pickup on a different device.
                client.dispatcher.executorService.execute {
                    val invite = runCatching {
                        client.newCall(login.inboxRequest(id)).execute().use { response ->
                            if (!response.isSuccessful) return@use null
                            JSONObject(response.peekBody(65536).string()).optJSONObject("invite")
                        }
                    }.getOrNull() ?: return@execute
                    if (invite.optString("callId") == event.optString("callId") && active(instance) != null) {
                        NativeInbox.receive(this, login, invite)
                    }
                }
            }
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        NativeInbox.setEndpoint(this, instance, "")
    }

    override fun onUnregistered(instance: String) {
        val login = active(instance) ?: return
        NativeInbox.setEndpoint(this, instance, "")
        if (login.endpoint.isNotBlank()) executor.execute { unsubscribe(login) }
    }
}
