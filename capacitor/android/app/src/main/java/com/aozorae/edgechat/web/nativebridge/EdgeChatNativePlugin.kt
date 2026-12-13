package com.aozorae.edgechat.web.nativebridge

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.activity.result.ActivityResult
import androidx.core.app.NotificationManagerCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.PermissionState
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

private const val NOTIFICATION_PERMISSION_ALIAS = "notifications"
private const val MICROPHONE_PERMISSION_ALIAS = "microphone"

private const val MAX_FILE_MIB = 50
private const val MAX_FILE_BYTES = MAX_FILE_MIB * 1024 * 1024

@CapacitorPlugin(
    name = "EdgeChatNative",
    permissions = [
        Permission(
            alias = NOTIFICATION_PERMISSION_ALIAS,
            strings = [Manifest.permission.POST_NOTIFICATIONS],
        ),
        Permission(
            alias = MICROPHONE_PERMISSION_ALIAS,
            strings = [Manifest.permission.RECORD_AUDIO],
        ),
    ],
)
class EdgeChatNativePlugin : Plugin() {
    override fun load() {
        emitNotificationTarget(activity.intent)
    }

    @PluginMethod
    fun pickFile(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = call.getString("accept", "*/*") ?: "*/*"
        }
        startActivityForResult(call, intent, "handlePickedFile")
    }

    @ActivityCallback
    private fun handlePickedFile(call: PluginCall, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != android.app.Activity.RESULT_OK || uri == null) {
            call.resolve(JSObject().put("cancelled", true))
            return
        }

        val metadata = readFileMetadata(uri)
        if (metadata.size > MAX_FILE_BYTES) {
            call.reject("文件大小不能超过 ${MAX_FILE_MIB}MB")
            return
        }

        call.resolve(
            JSObject()
                .put("name", metadata.name)
                .put("type", context.contentResolver.getType(uri) ?: "application/octet-stream")
                .put("uri", uri.toString()),
        )
    }

    @PluginMethod
    fun saveFile(call: PluginCall) {
        val name = call.getString("name").orEmpty().substringAfterLast('/').substringAfterLast('\\')
            .ifBlank { "attachment" }
        val picker = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (name.endsWith(".apk", ignoreCase = true)) "application/vnd.android.package-archive"
                else "application/octet-stream"
            putExtra(Intent.EXTRA_TITLE, name)
        }
        startActivityForResult(call, picker, "handleSaveFile")
    }

    @ActivityCallback
    private fun handleSaveFile(call: PluginCall, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != android.app.Activity.RESULT_OK || uri == null) {
            call.resolve(JSObject().put("cancelled", true))
            return
        }
        val request = runCatching {
            require(uri.scheme == "content")
            AttachmentDownload.request(call.getString("origin").orEmpty(), call.getString("path").orEmpty(),
                call.getString("token").orEmpty())
        }.getOrNull() ?: return call.reject("Invalid attachment")
        AttachmentDownload.save(context.contentResolver, uri, request) { saved ->
            if (saved) call.resolve() else call.reject("Failed to save attachment")
        }
    }

    @PluginMethod
    fun requestMicrophonePermission(call: PluginCall) {
        // 先走应用权限，再让 WebView 获取音频流，网页才能明确区分拒绝授权与设备故障。
        if (getPermissionState(MICROPHONE_PERMISSION_ALIAS) == PermissionState.GRANTED) {
            microphonePermissionResult(call)
        } else {
            requestPermissionForAlias(MICROPHONE_PERMISSION_ALIAS, call, "microphonePermissionResult")
        }
    }

    @PermissionCallback
    private fun microphonePermissionResult(call: PluginCall) {
        call.resolve(JSObject().put("state", getPermissionState(MICROPHONE_PERMISSION_ALIAS).toString()))
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        if (startSettings(intent)) call.resolve() else call.reject("无法打开应用设置")
    }

    @PluginMethod
    fun openIncomingCallSettings(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // The user may open settings before the first call has created its channel.
            InboxNotifications.channels(context)
            val intent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, INCOMING_CALL_CHANNEL)
            if (startSettings(intent)) return call.resolve()
        }
        openAppSettings(call)
    }

    private fun startSettings(intent: Intent): Boolean = try {
        activity.startActivity(intent)
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: SecurityException) {
        false
    }

    @PluginMethod
    fun checkNotificationPermission(call: PluginCall) {
        call.resolve(JSObject().put("state", notificationPermissionState()))
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            call.resolve(JSObject().put("state", notificationPermissionState()))
            return
        }
        requestPermissionForAlias(
            NOTIFICATION_PERMISSION_ALIAS,
            call,
            "notificationPermissionResult",
        )
    }

    @PermissionCallback
    private fun notificationPermissionResult(call: PluginCall) {
        call.resolve(JSObject().put("state", notificationPermissionState()))
    }

    override fun handleOnResume() {
        IncomingCalls.foreground(activity)
        NativeInbox.resumed = true
        if (NativeInbox.session(context) != null) InboxService.start(context)
    }

    override fun handleOnPause() {
        IncomingCalls.foreground(null)
        NativeInbox.resumed = false
    }

    override fun handleOnDestroy() {
        NativeInbox.resumed = false
        NativeInbox.chatOpen = false
    }

    @PluginMethod
    fun setChatOpen(call: PluginCall) {
        NativeInbox.chatOpen = call.getBoolean("open") == true
        call.resolve()
    }

    @PluginMethod
    fun configureInbox(call: PluginCall) {
        try {
            val next = if (call.getBoolean("enabled") == true) {
                InboxSession(
                    call.getString("origin") ?: return call.reject("缺少服务地址"),
                    call.getInt("userId") ?: return call.reject("缺少用户 ID"),
                    call.getString("token") ?: return call.reject("缺少会话"),
                    call.data.optJSONArray("mutedRooms").roomKeys(),
                    silentRooms = call.data.optJSONArray("silentRooms").roomKeys(),
                )
            } else null
            val active = NativeInbox.configure(context, next)
            call.resolve(JSObject().put("active", active))
        } catch (_: Exception) {
            call.reject("无法配置后台通知")
        }
    }

    @PluginMethod
    fun huaweiPush(call: PluginCall) {
        HuaweiPush.settings(context.applicationContext, call.getBoolean("enabled"), call.getBoolean("preview"),
            call.getBoolean("groupPreview")) {
            call.resolve(it)
        }
    }

    @PluginMethod
    fun offlinePush(call: PluginCall) {
        try {
            val available = OfflinePushService.available(context)
            val enabled = call.getBoolean("enabled")
            if (enabled != null && (!enabled || available)) NativeInbox.setOffline(context, enabled)
            val login = NativeInbox.session(context)
            call.resolve(JSObject().put("available", available)
                .put("requested", !login?.pushInstance.isNullOrBlank())
                .put("registered", !login?.endpoint.isNullOrBlank()))
        } catch (_: Exception) {
            call.reject("推送服务不可用")
        }
    }

    @PluginMethod
    fun showNotification(call: PluginCall) {
        val login = NativeInbox.session(context) ?: return call.resolve(JSObject().put("shown", false))
        val kind = call.getString("roomKind").orEmpty()
        val preview = if (kind != "dm" && login.huawei?.groupPreview == true) call.getString("groupPreviewText") else null
        val shown = NativeInbox.message(context, login, kind,
            call.data.optInt("roomId"), call.data.optLong("messageId"), call.getString("title").orEmpty(),
            preview.orEmpty().ifBlank { call.getString("body").orEmpty() }, call.getString("avatarUrl"),
            attention = call.getBoolean("attention") == true)
        call.resolve(JSObject().put("shown", shown))
    }

    @PluginMethod
    fun showIncomingCall(call: PluginCall) {
        call.resolve(JSObject().put("shown", NativeInbox.presentFromWeb(context, call.data)))
    }

    @PluginMethod
    fun dismissCall(call: PluginCall) {
        NativeInbox.dismissCall(context, call.getString("callId").orEmpty(), ended = true)
        call.resolve()
    }

    @PluginMethod
    fun openExternal(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("链接不能为空")
        val uri = Uri.parse(url)
        if (uri.scheme !in setOf("http", "https", "mailto", "tel")) {
            call.reject("不支持此链接类型")
            return
        }

        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
            call.resolve()
        } catch (_: ActivityNotFoundException) {
            call.reject("没有可打开此链接的应用")
        }
    }

    override fun handleOnNewIntent(intent: Intent) {
        emitNotificationTarget(intent)
    }

    private fun notificationPermissionState(): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return if (NotificationManagerCompat.from(context).areNotificationsEnabled()) "granted" else "denied"
        }
        return getPermissionState(NOTIFICATION_PERMISSION_ALIAS)?.toString() ?: "prompt"
    }

    private fun emitNotificationTarget(intent: Intent?) {
        val target = InboxNotifications.consume(context, intent) ?: return
        notifyListeners("notificationOpened", target, true)
    }

    private data class FileMetadata(val name: String, val size: Long)

    private fun readFileMetadata(uri: Uri): FileMetadata {
        var name = "attachment"
        var size = 0L
        val cursor: Cursor? = context.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
            null,
            null,
            null,
        )
        cursor?.use {
            if (it.moveToFirst()) {
                val nameIndex = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIndex = it.getColumnIndex(OpenableColumns.SIZE)
                if (nameIndex >= 0) name = it.getString(nameIndex) ?: name
                if (sizeIndex >= 0 && !it.isNull(sizeIndex)) size = it.getLong(sizeIndex)
            }
        }
        return FileMetadata(name, size)
    }
}
