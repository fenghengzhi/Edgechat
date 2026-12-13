package com.aozorae.edgechat.web.nativebridge

import android.Manifest
import android.content.Intent
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.PermissionState
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission

@CapacitorPlugin(
    name = "EdgeChatCall",
    permissions = [
        Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO]),
        Permission(alias = "camera", strings = [Manifest.permission.CAMERA]),
    ],
)
class EdgeChatCallPlugin : Plugin() {
    private var activeCallId: String? = null

    @PluginMethod
    fun start(call: PluginCall) {
        val callId = call.getString("callId") ?: return call.reject("Missing call ID")
        val video = call.getBoolean("video") == true
        activity.runOnUiThread {
            if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) ||
                getPermissionState("microphone") != PermissionState.GRANTED ||
                (video && getPermissionState("camera") != PermissionState.GRANTED)
            ) {
                call.reject("Call requires a visible activity and capture permission")
                return@runOnUiThread
            }
            val intent = Intent(context, ActiveCallService::class.java)
                .putExtra("video", video)
                .putExtra("title", call.getString("title"))
                .putExtra("name", call.getString("name")?.take(128))
            try {
                ContextCompat.startForegroundService(context, intent)
                activeCallId = callId
                bridge.webView.keepScreenOn = video
                call.resolve()
            } catch (error: RuntimeException) {
                call.reject("Unable to start call service", error)
            }
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        activity.runOnUiThread {
            if (call.getString("callId") == activeCallId) stopActiveCall()
            call.resolve()
        }
    }

    private fun stopActiveCall() {
        if (activeCallId == null) return
        activeCallId = null
        bridge.webView.keepScreenOn = false
        context.stopService(Intent(context, ActiveCallService::class.java))
    }

    override fun handleOnDestroy() {
        stopActiveCall()
    }
}
