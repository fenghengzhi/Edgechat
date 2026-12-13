package com.aozorae.edgechat.web.nativebridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.aozorae.edgechat.web.MainActivity
import com.aozorae.edgechat.web.R

// The WebView owns the WebRTC tracks. Only promote the app after capture starts.
class ActiveCallService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private val audio by lazy { requireNotNull(getSystemService(AudioManager::class.java)) }
    private var wakeLock: PowerManager.WakeLock? = null
    private var ownsAudioMode = false
    private var usingSpeaker = false
    private var video = false
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = updateSpeaker()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = updateSpeaker()
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        video = intent.getBooleanExtra("video", false)
        val types = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                (if (video) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0)
        } else 0
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(intent), types)
        } catch (_: SecurityException) {
            // Permission can be withdrawn between the WebView callback and service creation.
            stopSelf(startId)
            return START_NOT_STICKY
        } catch (_: IllegalStateException) {
            // The user may have switched away while Android was starting the service.
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (wakeLock == null) {
            val power = requireNotNull(getSystemService(PowerManager::class.java))
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "EdgeChat:activeCall").apply {
                acquire(MAX_LIFETIME_MS)
            }
            handler.postDelayed({ stopSelf() }, MAX_LIFETIME_MS)
            if (audio.mode == AudioManager.MODE_NORMAL) {
                audio.mode = AudioManager.MODE_IN_COMMUNICATION
                ownsAudioMode = true
            }
            audio.registerAudioDeviceCallback(devices, handler)
        }
        updateSpeaker()
        return START_NOT_STICKY
    }

    private fun notification(intent: Intent): Notification {
        val title = intent.getStringExtra("title") ?: getString(R.string.app_name)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(
                NotificationChannel(CHANNEL, getString(R.string.active_call_channel), NotificationManager.IMPORTANCE_LOW)
            )
        }
        val openChat = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val content = PendingIntent.getActivity(this, NOTIFICATION_ID, openChat, PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_edgechat)
            .setContentTitle(title)
            .setContentText(intent.getStringExtra("name"))
            .setContentIntent(content)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .build()
    }

    // Keep system routing for audio calls and external devices. Prefer the loudspeaker
    // for video only while no headset is connected, including mid-call changes.
    @Suppress("DEPRECATION")
    private fun updateSpeaker() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val outputs = audio.availableCommunicationDevices
            val speaker = outputs.find { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            val external = outputs.any {
                it.type != AudioDeviceInfo.TYPE_BUILTIN_EARPIECE && it.type != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
            }
            if (video && !external && speaker != null) {
                if (!usingSpeaker) usingSpeaker = audio.setCommunicationDevice(speaker)
            } else if (usingSpeaker) {
                audio.clearCommunicationDevice()
                usingSpeaker = false
            }
        } else {
            val external = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any {
                it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET || it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                    it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                    it.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
                    (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && it.type == AudioDeviceInfo.TYPE_USB_HEADSET)
            }
            if (video && !external && !audio.isSpeakerphoneOn) {
                audio.isSpeakerphoneOn = true
                usingSpeaker = true
            } else if (usingSpeaker && (!video || external)) {
                audio.isSpeakerphoneOn = false
                usingSpeaker = false
            }
        }
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        if (wakeLock != null) audio.unregisterAudioDeviceCallback(devices)
        video = false
        if (usingSpeaker) updateSpeaker()
        if (ownsAudioMode) audio.mode = AudioManager.MODE_NORMAL
        wakeLock?.let { if (it.isHeld) it.release() }
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "edgechat_active_call"
        private const val NOTIFICATION_ID = 45107
        // Server calls are capped at one hour. Bound cleanup even after a WebView crash.
        private const val MAX_LIFETIME_MS = 61L * 60 * 1000
    }
}
