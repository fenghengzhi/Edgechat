package com.aozorae.edgechat.web.nativebridge

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.aozorae.edgechat.web.R

// A separate task can be shown over the keyguard without exposing the chat WebView.
// Never recover a caller, a room or an action from extras or saved Activity state.
class IncomingCallActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private val checkInvite = Runnable { refresh() }
    private val keyguard by lazy { getSystemService(KeyguardManager::class.java) }
    private lateinit var caller: TextView
    private var callId = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val invite = currentInvite(intent) ?: return finish()
        showOverKeyguard()
        WindowCompat.setDecorFitsSystemWindows(window, false)
        setContentView(R.layout.activity_incoming_call)
        val root = findViewById<View>(R.id.incoming_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            insets
        }
        if (resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE) {
            findViewById<LinearLayout>(R.id.incoming_panel).orientation = LinearLayout.HORIZONTAL
            findViewById<View>(R.id.incoming_identity).layoutParams.width = 0
        }
        caller = findViewById(R.id.incoming_caller)
        display(invite)
    }

    @Suppress("DEPRECATION")
    private fun showOverKeyguard() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val invite = currentInvite(intent) ?: return
        setIntent(intent)
        display(invite)
    }

    private fun currentInvite(source: Intent): IncomingInvite? =
        source.getStringExtra("callId")?.let { IncomingCalls.snapshot(it) }
            ?.takeIf { it.expiresAt > System.currentTimeMillis() }

    private fun display(invite: IncomingInvite) {
        val id = invite.id
        callId = id
        val video = invite.media == "video"
        findViewById<TextView>(R.id.incoming_kind).setText(if (video) R.string.incoming_video else R.string.incoming_audio)
        findViewById<Button>(R.id.incoming_answer).apply {
            setCompoundDrawablesRelativeWithIntrinsicBounds(
                0, if (video) R.drawable.incoming_answer_video else R.drawable.incoming_answer_audio, 0, 0,
            )
            setOnClickListener { IncomingCalls.answer(this@IncomingCallActivity, id) }
        }
        findViewById<Button>(R.id.incoming_decline).setOnClickListener { IncomingCalls.decline(this, id) }
        refresh()
    }

    // An answer on another device or a hangup invalidates the same snapshot as
    // the notification actions. Keep checking while visible, including split screen.
    private fun refresh() {
        handler.removeCallbacks(checkInvite)
        if (isFinishing) return
        val invite = IncomingCalls.snapshot(callId) ?: return finish()
        val left = invite.expiresAt - System.currentTimeMillis()
        if (left <= 0) return finish()
        val name = if (keyguard?.isDeviceLocked == false) invite.title else getString(R.string.app_name)
        if (caller.text != name) caller.text = name
        handler.postDelayed(checkInvite, minOf(250L, left))
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    override fun onStop() {
        handler.removeCallbacks(checkInvite)
        super.onStop()
    }
}
