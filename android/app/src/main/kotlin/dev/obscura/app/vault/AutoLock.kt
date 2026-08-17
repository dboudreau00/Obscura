package dev.obscura.app.vault

import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Locks the vault when the user stops looking at it.
 *
 * The inactivity timer in [VaultRepository] bounds how long a key can live, but it is the wrong
 * instrument on its own: it only fires when something *asks* for the vault, so a phone left on a
 * table with the app backgrounded keeps the master key resident until the next access — which might
 * be never. The moments that actually matter are the screen turning off and the app leaving the
 * foreground, and both are events, not timeouts.
 *
 * Screen-off is the important one. It is the physical act closest to "I have put this down", and it
 * is when a phone is most likely to change hands.
 *
 * Install once from [dev.obscura.app.ObscuraApplication].
 */
class AutoLock private constructor(
    private val application: Application,
    private val repository: VaultRepository,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** Activities that are started but not yet stopped. Zero means the app is in the background. */
    private var visibleActivities = 0

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == Intent.ACTION_SCREEN_OFF) lock("screen off")
        }
    }

    private val lifecycleCallbacks = object : Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(activity: Activity) {
            visibleActivities++
        }

        override fun onActivityStopped(activity: Activity) {
            visibleActivities--
            // Counted rather than "onStop means backgrounded": a configuration change stops one
            // activity and starts another, and locking the vault every time the user rotates the
            // phone would be unusable.
            //
            // The suppression check is the other half, and it was found by running the app. Saving
            // an export opens the system file picker, which is an activity in *another process* —
            // so the app is genuinely backgrounded, the vault locked, and the write then failed
            // against a locked vault. The user got a lock screen and a zero-byte file, which looks
            // exactly like a successful save until they need it.
            if (visibleActivities <= 0 && repository.lockOnBackground && !repository.autoLockSuppressed) {
                lock("app backgrounded")
            }
        }

        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
        override fun onActivityResumed(activity: Activity) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
        override fun onActivityDestroyed(activity: Activity) = Unit
    }

    private fun install() {
        application.registerActivityLifecycleCallbacks(lifecycleCallbacks)
        application.registerReceiver(screenReceiver, IntentFilter(Intent.ACTION_SCREEN_OFF))
    }

    private fun lock(reason: String) {
        // Fire-and-forget: locking must not be able to fail or block whatever triggered it. The
        // reason is deliberately not logged — which vault locked when is exactly the kind of
        // metadata this project avoids writing down, and logcat is world-readable to anyone with
        // adb.
        scope.launch { repository.lock() }
    }

    companion object {
        @Volatile
        private var instance: AutoLock? = null

        fun install(application: Application, repository: VaultRepository) {
            if (instance != null) return
            synchronized(this) {
                if (instance != null) return
                instance = AutoLock(application, repository).also { it.install() }
            }
        }
    }
}
