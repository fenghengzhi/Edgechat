package com.aozorae.edgechat.web.nativebridge

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject

private val groupKey = Regex("(public|private):[1-9][0-9]*")

internal fun JSONArray?.roomKeys(): Set<String> =
    if (this == null) emptySet() else (0 until length()).mapNotNull { optString(it) }.toSet()

data class HuaweiSubscription(
    val instance: String = UUID.randomUUID().toString(),
    val preview: Boolean = false,
    val token: String = "",
    // A POST may commit on the server even if its response never arrives.
    val pendingToken: String = "",
    // Existing consent to DM previews does not cover group names or text.
    val groupPreview: Boolean = false,
) {
    val registered get() = token.isNotBlank()
    val latestToken get() = pendingToken.ifBlank { token }
    override fun toString() = "HuaweiSubscription(registered=$registered)"
}

data class InboxSession(
    val origin: String,
    val userId: Int,
    val token: String,
    val mutedRooms: Set<String>,
    val key: String = UUID.randomUUID().toString(),
    val pushInstance: String = "",
    val endpoint: String = "",
    val huawei: HuaweiSubscription? = null,
    val silentRooms: Set<String> = emptySet(),
) {
    init {
        val url = origin.toHttpUrl()
        require(url.isHttps && url.username.isEmpty() && url.password.isEmpty() && url.encodedPath == "/")
        require(url.query == null && url.fragment == null && userId > 0 && token.isNotBlank())
    }

    fun muted(kind: String, id: Int) = "$kind:$id" in mutedRooms

    fun canPreview(kind: String) = if (kind == "dm") huawei?.preview != false else huawei?.groupPreview != false

    fun acceptsMessage(kind: String, id: Int, attention: Boolean) = id > 0 && when (kind) {
        "dm" -> !muted(kind, id)
        // A muted group in earlier versions still allowed mentions and replies.
        "public", "private" -> "$kind:$id" !in silentRooms && (attention || !muted(kind, id))
        else -> false
    }

    fun groupModes(): Map<String, String> = buildMap {
        for (key in mutedRooms) if (groupKey.matches(key)) put(key, "mentions")
        for (key in silentRooms) if (groupKey.matches(key)) put(key, "none")
    }

    override fun toString() = "InboxSession(userId=$userId)"
}

// The service can be restarted without the WebView. Keep a single replaceable,
// device-encrypted login, and never put credentials in intents or notification URLs.
internal object InboxStorage {
    private const val ALIAS = "edgechat.inbox.v1"
    private const val CIPHER = "AES/GCM/NoPadding"

    private fun secret(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build())
        return generator.generateKey()
    }

    fun save(context: Context, session: InboxSession?) {
        val editor = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE).edit()
        if (session == null) {
            editor.clear().apply()
            return
        }
        val payload = JSONObject().put("origin", session.origin).put("user", session.userId)
            .put("token", session.token).put("muted", JSONArray(session.mutedRooms))
            .put("silentRooms", JSONArray(session.silentRooms))
            .put("key", session.key).put("instance", session.pushInstance).put("endpoint", session.endpoint)
        session.huawei?.let {
            payload.put("huawei", JSONObject().put("instance", it.instance).put("token", it.token)
                .put("pendingToken", it.pendingToken).put("preview", it.preview).put("groupPreview", it.groupPreview))
        }
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.ENCRYPT_MODE, secret())
        val bytes = cipher.iv + cipher.doFinal(payload.toString().toByteArray())
        editor.putString("session", Base64.encodeToString(bytes, Base64.NO_WRAP)).apply()
    }

    fun load(context: Context): InboxSession? {
        val value = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE).getString("session", null) ?: return null
        return runCatching {
            val bytes = Base64.decode(value, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, secret(), GCMParameterSpec(128, bytes, 0, 12))
            val json = JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
            InboxSession(json.getString("origin"), json.getInt("user"), json.getString("token"),
                json.getJSONArray("muted").roomKeys(), json.getString("key"),
                json.optString("instance"), json.optString("endpoint"), json.optJSONObject("huawei")?.let {
                    HuaweiSubscription(it.getString("instance"), it.optBoolean("preview"), it.optString("token"),
                        it.optString("pendingToken"), groupPreview = it.optBoolean("groupPreview"))
                }, silentRooms = json.optJSONArray("silentRooms").roomKeys())
        }.getOrNull()
    }
}
