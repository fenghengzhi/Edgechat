package com.aozorae.edgechat.web.nativebridge

import android.content.Context
import android.os.SystemClock
import androidx.core.app.NotificationManagerCompat
import com.aozorae.edgechat.web.R
import com.getcapacitor.JSObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

internal object HuaweiPush {
    // Serialize token updates, mute changes and sign-out. No Huawei token or
    // chat credential crosses the WebView bridge in either direction here.
    private val tasks = Executors.newSingleThreadExecutor()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(8, TimeUnit.SECONDS).build()
    private const val CONFIG = "/api/push/huawei/config"
    private const val SUBSCRIPTION = "/api/push/huawei/subscription"
    private var configKey = ""
    private var configTime = 0L
    private var configured = false
    private var lastError = ""
    private var pendingRefreshKey = ""
    @Volatile private var restoredKey = ""

    fun restored(key: String) = key == restoredKey

    private fun request(login: InboxSession, path: String, method: String = "GET", data: JSONObject? = null): JSONObject? {
        val body = data?.toString()?.toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url(login.origin.trimEnd('/') + path)
            .header("Authorization", "Bearer " + login.token).method(method, body).build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) return null
            val result = JSONObject(response.peekBody(8192).string())
            return result.takeIf { method == "GET" || it.optBoolean("ok") }
        }
    }

    private fun available(context: Context): Boolean = runCatching {
        context.getString(R.string.huawei_app_id).isNotBlank() && HuaweiSdk.available(context)
    }.getOrDefault(false)

    private fun configured(context: Context, login: InboxSession, force: Boolean): Boolean {
        if (configKey != login.key) {
            configKey = login.key
            configTime = 0L
            configured = false
            lastError = ""
        }
        val now = SystemClock.elapsedRealtime()
        if (!force && configTime > 0 && now - configTime < 30_000L) return configured
        val id = context.getString(R.string.huawei_app_id)
        val config = request(login, CONFIG)
        configured = config?.optBoolean("enabled") == true && id.isNotEmpty() &&
            id == config.optString("appId") && id == HuaweiSdk.appId(context)
        configTime = now
        return configured
    }

    fun settings(context: Context, enabled: Boolean?, preview: Boolean?, groupPreview: Boolean? = null,
                 done: (JSObject) -> Unit) {
        tasks.execute {
            val available = available(context)
            val source = NativeInbox.session(context)
            var ready = false
            try {
                if (source != null && enabled == false) {
                    val binding = source.huawei
                    // A failed DELETE must leave both the UI and encrypted binding
                    // intact, so the user can retry once the connection recovers.
                    if (binding != null && !unsubscribe(source, binding)) {
                        lastError = "network"
                    } else {
                        if (binding != null && NativeInbox.setHuawei(context, source, null) != null) {
                            disconnect(context, source, revoked = true)
                        }
                        lastError = ""
                    }
                }
                if (available && source != null) {
                    ready = if (enabled == false) configured && configKey == source.key
                        else configured(context, source, enabled == true)
                    val changingPreview = preview != null || groupPreview != null
                    if (enabled == true || (enabled == null && changingPreview && source.huawei != null)) {
                        when {
                            !ready -> lastError = "configuration"
                            !NotificationManagerCompat.from(context).areNotificationsEnabled() -> lastError = "notifications"
                            else -> {
                                // Persist the instance before getToken. Some versions return
                                // an empty token now and deliver onNewToken asynchronously.
                                val binding = source.huawei ?: HuaweiSubscription(preview = preview == true,
                                    groupPreview = groupPreview == true)
                                val login = NativeInbox.setHuawei(context, source, binding)
                                if (login != null) {
                                    restoredKey = login.key
                                    register(context, login, binding.latestToken, preview ?: binding.preview,
                                        groupPreview ?: binding.groupPreview)
                                }
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                lastError = "network"
            }
            val login = NativeInbox.session(context)?.takeIf { it.key == source?.key }
            val binding = login?.huawei
            done(JSObject().put("available", available).put("configured", ready && login != null)
                .put("requested", binding != null).put("registered", binding?.registered == true)
                .put("preview", binding?.preview == true)
                .put("groupPreview", binding?.groupPreview == true)
                .put("error", if (login != null && (binding != null || enabled == true)) lastError else ""))
        }
    }

    fun refresh(context: Context, source: InboxSession, restore: Boolean) {
        val app = context.applicationContext
        restoredKey = source.key
        tasks.execute {
            val login = active(app, source) ?: return@execute
            val binding = login.huawei ?: return@execute
            val retry = pendingRefreshKey == login.key
            pendingRefreshKey = login.key
            try {
                if (!available(app) || !configured(app, login, restore || retry)) {
                    lastError = "configuration"
                    return@execute
                }
                // getToken is requested once on startup. Preference changes reuse it.
                register(app, login, if (restore) "" else binding.latestToken, binding.preview)
            } catch (_: Exception) {
                lastError = "network"
            }
        }
    }

    // A preference may have changed without connectivity. Check on the same
    // queue as registration so an in-flight POST can finish before retrying.
    fun onConnected(context: Context, key: String) {
        val app = context.applicationContext
        tasks.execute {
            val login = NativeInbox.session(app)?.takeIf { it.key == key && it.huawei != null } ?: return@execute
            if (!restored(key) || pendingRefreshKey == key) refresh(app, login, !restored(key))
        }
    }

    private fun active(context: Context, source: InboxSession) = NativeInbox.session(context)?.takeIf {
        it.key == source.key && it.huawei != null && it.huawei.instance == source.huawei?.instance
    }

    fun onToken(context: Context, token: String) {
        val source = NativeInbox.session(context) ?: return
        if (source.huawei == null) return
        tasks.execute {
            val login = active(context, source) ?: return@execute
            val binding = login.huawei ?: return@execute
            if (token.isBlank()) {
                lastError = "token"
            } else if (token != binding.token || binding.pendingToken.isNotEmpty() || pendingRefreshKey == login.key) {
                try {
                    if (configured(context, login, false)) register(context, login, token, binding.preview)
                } catch (_: Exception) {
                    lastError = "network"
                }
            }
        }
    }

    private fun register(context: Context, login: InboxSession, suppliedToken: String, preview: Boolean,
                         groupPreview: Boolean = login.huawei?.groupPreview == true) {
        val binding = login.huawei ?: return
        lastError = ""
        InboxNotifications.channels(context)
        val token = suppliedToken.ifBlank {
            runCatching { HuaweiSdk.token(context) }.getOrElse {
                lastError = "token"
                return
            }
        }
        if (token.isBlank() || active(context, login) == null) return
        // Preserve the last confirmed token across a rotation. If the POST
        // response is lost, the new token must also be revocable after restart.
        if (binding.pendingToken.isNotEmpty() && binding.pendingToken != token &&
            !removeToken(login, binding.pendingToken, binding.instance)) {
            lastError = "network"
            return
        }
        val pending = binding.copy(pendingToken = token.takeUnless { it == binding.token }.orEmpty())
        val source = NativeInbox.setHuawei(context, login, pending) ?: return
        val muted = source.mutedRooms.filter { it.startsWith("dm:") }
            .mapNotNull { it.substringAfter(':').toIntOrNull() }.take(1024)
        val data = JSONObject().put("appId", context.getString(R.string.huawei_app_id))
            .put("token", token).put("instance", binding.instance)
            .put("mutedDmRoomIds", JSONArray(muted)).put("preview", preview).put("groupPreview", groupPreview)
        // An empty map enables all groups. Never truncate a silence list:
        // omitting this field disables group delivery while preserving DMs.
        val modes = source.groupModes()
        if (modes.size <= 1024) data.put("groupModes", JSONObject(modes))
        if (binding.registered && token != binding.token) data.put("previousToken", binding.token)
        if (request(login, SUBSCRIPTION, "POST", data) == null) {
            lastError = "registration"
            return
        }
        val registered = binding.copy(token = token, preview = preview, groupPreview = groupPreview, pendingToken = "")
        pendingRefreshKey = ""
        if (modes.size > 1024) lastError = "registration"
        if (NativeInbox.setHuawei(context, source, registered) == null) unsubscribe(login, registered)
    }

    private fun removeToken(login: InboxSession, token: String, instance: String) =
        request(login, SUBSCRIPTION, "DELETE", JSONObject().put("token", token).put("instance", instance)) != null

    private fun unsubscribe(login: InboxSession, binding: HuaweiSubscription): Boolean =
        setOf(binding.pendingToken, binding.token).all { it.isBlank() || removeToken(login, it, binding.instance) }

    fun disconnect(context: Context, login: InboxSession, revoked: Boolean = false) {
        val binding = login.huawei ?: return
        val app = context.applicationContext
        if (restoredKey == login.key) restoredKey = ""
        tasks.execute {
            if (!revoked) runCatching { unsubscribe(login, binding) }
            // The token belongs to this installation, not to a chat account.
            // Avoid invalidating a newer login that has already opted in.
            if (NativeInbox.session(app)?.huawei == null) runCatching { HuaweiSdk.delete(app) }
        }
    }
}
