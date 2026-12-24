package dev.obscura.app.vault

import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle

/**
 * Locks the vault when nobody is looking at it any more.
 *
 * The idle timer in [VaultRepository] bounds how long a key can live. The moments that matter more are the screen
 * going dark and the app leaving the foreground, and both are events, not timeouts.
 *
 * Installed once, by the application. Nothing here is logged: which vault was locked when is exactly the kind of thing
 * this project does not write down, and logcat can be read by anyone with a cable.
 */
class AutoLock private constructor(private val repository: VaultRepository) : Application.ActivityLifecycleCallbacks {

    /** Activities on the screen. Zero means that the app is in the background. */
    private var visible = 0

    /** A system dialog of ours is open in another app's process: a file picker. Leaving for it is not leaving. */
    private var away = 0

    /** Call before opening a picker, and [cameBack] with its answer. */
    fun goingOut() {
        away++
    }

    fun cameBack() {
        away = maxOf(0, away - 1)
    }

    override fun onActivityStarted(activity: Activity) {
        visible++
    }

    override fun onActivityStopped(activity: Activity) {
        visible--
        if (visible > 0 || away > 0 || activity.isChangingConfigurations || !repository.settings.lockOnBackground) return
        // The words are on the screen, and the next stop is the password manager they are going into. Locking now would
        // throw them away and show others on the way back.
        if (repository.phrase.value != null) return
        repository.lock()
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit

    companion object {
        fun install(application: Application, repository: VaultRepository): AutoLock {
            val lock = AutoLock(repository)
            application.registerActivityLifecycleCallbacks(lock)
            application.registerReceiver(
                object : BroadcastReceiver() {
                    // The physical "I have put this down". Nothing holds it back, not even something that is running.
                    override fun onReceive(context: Context?, intent: Intent?) = repository.lock()
                },
                IntentFilter(Intent.ACTION_SCREEN_OFF),
            )
            return lock
        }
    }
}
