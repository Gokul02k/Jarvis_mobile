package com.jarvis.mobile

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Opened by the phone's assistant gesture (long-press power/home, corner swipe) once Jarvis is the
 * default assistant. Invisible: if the bubble is running it just starts listening there, so you stay
 * in the app you're using; otherwise it opens Jarvis listening.
 */
class AssistActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val bubble = BubbleService.instance
        if (bubble != null) bubble.talk()
        else startActivity(
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra(MainActivity.EXTRA_TALK, true)
        )
        finish()
        overridePendingTransition(0, 0)
    }
}
