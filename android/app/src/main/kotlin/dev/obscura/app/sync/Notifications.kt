package dev.obscura.app.sync

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import dev.obscura.app.MainActivity
import dev.obscura.app.R
import dev.obscura.app.media.MediaPermissions

/**
 * The two notifications of the backup: how far it is, and how many photos wait for the vault to be opened.
 *
 * They say how many and never which. A notification can be read by whoever holds the phone, so "Encrypting
 * IMG_2847.jpg" would give away precisely what the vault is there to hide. Neither makes a sound.
 */
object Notifications {
    private const val CHANNEL = "obscura.backup"
    const val PROGRESS_ID = 1001
    private const val WAITING_ID = 1002

    fun createChannel(context: Context) {
        val channel = NotificationChannel(CHANNEL, context.getString(R.string.backup_channel_name), NotificationManager.IMPORTANCE_LOW)
        channel.description = context.getString(R.string.backup_channel_description)
        channel.setShowBadge(false)
        manager(context).createNotificationChannel(channel)
    }

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

    private fun builder(context: Context): NotificationCompat.Builder {
        val open = Intent(context, MainActivity::class.java).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
    }

    fun progress(context: Context, done: Int, total: Int): Notification = builder(context)
        .setContentTitle(context.getString(R.string.backup_running))
        .apply { if (total > 0) setContentText(context.getString(R.string.backup_progress, done, total)) }
        .setProgress(total, done, total == 0)
        .setOngoing(true)
        .build()

    // Lint asks for a check of the permission. There is one, in a function it does not look into.
    @SuppressLint("MissingPermission")
    fun showProgress(context: Context, done: Int, total: Int) {
        // After the last one the service is about to take its notification away. Another would stay behind.
        if (done < total && MediaPermissions.notificationsGranted(context)) manager(context).notify(PROGRESS_ID, progress(context, done, total))
    }

    /** One notification that is kept up to date, and goes away when nothing is waiting. */
    @SuppressLint("MissingPermission")
    fun tellWaiting(context: Context, count: Int) {
        if (count == 0) {
            manager(context).cancel(WAITING_ID)
        } else if (MediaPermissions.notificationsGranted(context)) {
            val text = context.resources.getQuantityString(R.plurals.backup_waiting, count, count)
            manager(context).notify(
                WAITING_ID,
                builder(context).setContentTitle(text).setContentText(context.getString(R.string.backup_waiting_what_to_do)).setAutoCancel(true).build(),
            )
        }
    }
}
