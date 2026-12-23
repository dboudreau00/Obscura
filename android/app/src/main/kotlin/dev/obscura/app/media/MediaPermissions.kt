package dev.obscura.app.media

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat

/**
 * Which media permissions this device needs, and what the user has actually granted.
 *
 * Android's media permissions changed twice in three releases and the differences matter here:
 *
 *  - **API ≤ 32**: one `READ_EXTERNAL_STORAGE` covering everything.
 *  - **API 33**: split into `READ_MEDIA_IMAGES` and `READ_MEDIA_VIDEO`.
 *  - **API 34+**: adds `READ_MEDIA_VISUAL_USER_SELECTED` — the user can grant access to *some*
 *    photos. This is the case most apps get wrong. A partial grant is a legitimate, permanent
 *    answer, not a step on the way to full access, and an app that responds by re-prompting is
 *    doing the thing the permission exists to prevent.
 *
 * Obscura treats partial access as fine: it backs up what it can see and says so. That is honest,
 * and it is also the only behaviour compatible with the product's own argument — an app built on
 * "you should not have to hand over everything" cannot then insist on everything.
 */
object MediaPermissions {

    enum class Level {
        /** No access. Nothing can be backed up. */
        None,

        /** Access to a user-chosen subset (API 34+). Back up what is visible; do not nag. */
        Partial,

        /** Access to the whole library. */
        Full,
    }

    /**
     * Permissions to request, newest-API first.
     *
     * Leave to read locations goes along. The question on the screen is the same with it and without, so the app has
     * to say itself that it keeps them.
     */
    fun required(): Array<String> = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> arrayOf(
            Manifest.permission.READ_EXTERNAL_STORAGE,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    /**
     * The notification permission, separately.
     *
     * Requested at a different moment from media access, and only once backup is switched on:
     * asking for notifications before the user has expressed any interest in a background job is
     * the pattern that trains people to hit Deny.
     */
    fun notificationPermission(): String? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.POST_NOTIFICATIONS
        } else {
            null
        }

    fun level(context: Context): Level {
        fun granted(permission: String) =
            ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val full = granted(Manifest.permission.READ_MEDIA_IMAGES) &&
                granted(Manifest.permission.READ_MEDIA_VIDEO)
            if (full) return Level.Full

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
                granted(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
            ) {
                return Level.Partial
            }
            return Level.None
        }

        return if (granted(Manifest.permission.READ_EXTERNAL_STORAGE)) Level.Full else Level.None
    }

    fun notificationsGranted(context: Context): Boolean {
        val permission = notificationPermission() ?: return true
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    }
}
