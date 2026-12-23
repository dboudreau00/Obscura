package dev.obscura.app.sync

import android.content.Context
import android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import dev.obscura.app.R
import dev.obscura.app.media.CameraRollScanner
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.vault.VaultRepository
import dev.obscura.crypto.IfExists
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Camera-roll backup, one run.
 *
 * Scheduling lives in [BackupScheduler]; this is only the work itself.
 *
 * Design constraints that matter:
 *  - **Never on metered data by default.** Silently uploading a holiday's worth of 4K video over
 *    cellular is a genuine harm, not an inconvenience.
 *  - **Resumable via a watermark.** Progress is the `DATE_ADDED` of the last successfully uploaded
 *    item, persisted after *each* file. A crash mid-batch re-uploads at most one item.
 *  - **The vault must be unlocked.** Encryption needs the master key, and the key only exists in
 *    memory while unlocked. If it is locked, retry later rather than failing permanently — the user
 *    has done nothing wrong.
 */
class BackupWorker(
    context: Context,
    params: WorkerParameters,
) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val repository = VaultRepository.get(applicationContext)
        val settings = repository.backupSettings.value

        // Rearm first, and in a finally-equivalent position: a ContentUriTrigger fires once, so a
        // run that exits early — locked vault, no permission, an exception — must still leave a
        // trigger armed. Forgetting this silently ends automatic backup after the first photo,
        // which looks exactly like it working.
        try {
            if (settings.enabled) BackupScheduler.armContentTrigger(applicationContext, settings)
        } catch (_: Exception) {
            // Scheduling can throw if WorkManager is shutting down. The periodic sweep covers it.
        }

        if (!settings.enabled) return Result.success()

        if (MediaPermissions.level(applicationContext) == MediaPermissions.Level.None) {
            // Nothing to do until the user grants access. Not a failure — retrying forever would
            // just burn battery on a decision only they can make.
            return Result.success()
        }

        val vault = repository.unlockedVault()
            ?: return Result.retry() // locked: not an error, just not now

        val scanner = CameraRollScanner(applicationContext)
        val watermark = repository.lastBackedUpTimestamp()
        val pending = try {
            scanner.mediaAddedSince(watermark, includeVideo = settings.includeVideo)
        } catch (error: SecurityException) {
            // The grant was revoked between the check above and the query. Genuinely possible, and
            // crashing the worker over it would surface as a mysterious repeated notification.
            return Result.success()
        }

        repository.lastBackupRunAt = System.currentTimeMillis() / 1000
        if (pending.isEmpty()) return Result.success()

        // Promote to a foreground service. Without this, Android stops the work after roughly ten
        // minutes, which on a first run over a large camera roll means the backup never finishes —
        // it restarts from the watermark every quarter of an hour and makes slow progress forever.
        runCatching { setForeground(foregroundInfo(0, pending.size)) }

        var uploaded = 0
        for (item in pending) {
            if (isStopped) break // WorkManager reclaimed us; the watermark keeps the rest for later

            runCatching { setForeground(foregroundInfo(uploaded, pending.size)) }

            try {
                val plaintext = scanner.readBytes(item)
                // The vault layer is blocking by design (see dev.obscura.crypto.StorageBackend), so
                // every call into it is dispatched explicitly rather than inheriting whatever
                // thread WorkManager happened to hand us.
                withContext(Dispatchers.IO) { vault.writeFile(scanner.vaultPathFor(item), plaintext, IfExists.RENAME) }
                // Advance the watermark per item, not per batch: a crash must not replay the batch.
                repository.setLastBackedUpTimestamp(item.dateAddedSeconds)
                uploaded++
            } catch (error: Exception) {
                // One unreadable or oversized file must not stall the queue forever. Record it and
                // move on; the failure is surfaced in the UI rather than silently swallowed.
                repository.recordBackupFailure(item.displayName, error.message ?: "unknown error")
                repository.setLastBackedUpTimestamp(item.dateAddedSeconds)
            }
        }

        repository.totalBackedUp += uploaded
        repository.lastBackupRunAt = System.currentTimeMillis() / 1000
        return Result.success()
    }

    /**
     * Progress notification.
     *
     * Says how many, never which. A notification is readable on a lock screen by whoever is holding
     * the phone, so "Encrypting IMG_2847.jpg" would leak precisely what the vault exists to hide —
     * and it would do it on the screen most likely to be seen by someone else.
     */
    private fun foregroundInfo(done: Int, total: Int): ForegroundInfo {
        val notification = NotificationCompat.Builder(applicationContext, NOTIFICATION_CHANNEL_ID)
            .setContentTitle(applicationContext.getString(R.string.backup_notification_title))
            .setContentText(
                applicationContext.getString(R.string.backup_notification_progress, done, total),
            )
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setProgress(total, done, false)
            // Nothing here is private in itself, but the habit is worth keeping: never expose an
            // Obscura notification's content on a locked screen.
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .build()

        return ForegroundInfo(NOTIFICATION_ID, notification, FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    }

    companion object {
        const val NOTIFICATION_CHANNEL_ID = "obscura.backup"
        private const val NOTIFICATION_ID = 1001
    }
}
