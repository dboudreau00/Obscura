package dev.obscura.app.sync

import android.content.Context
import android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
import android.os.Build
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.quietly
import dev.obscura.app.vault.VaultRepository
import dev.obscura.crypto.CameraRoll

/**
 * One run of the camera-roll backup. When it happens is decided in [BackupScheduler], and what it does in
 * [CameraBackup] and [CameraRoll].
 *
 * The vault has to be open, because that is the only time its key exists. While it is locked a run counts what is
 * waiting and says so, and that is all: the next unlock starts another one.
 */
class BackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val repository = VaultRepository.get(applicationContext)
        val backup = CameraBackup.get(applicationContext)
        if (!repository.settings.backup.value.enabled) return Result.success()

        // Whatever happens below. A bell that is not armed again ends the automatic backup after one photo, and that
        // looks exactly like one that works.
        BackupScheduler.armBell(applicationContext)
        if (MediaPermissions.level(applicationContext) == MediaPermissions.Level.None) return Result.success()

        return try {
            if (repository.current() == null) {
                backup.count()
                Notifications.tellWaiting(applicationContext, backup.state.value.waiting)
                Result.success()
            } else {
                store(repository, backup)
            }
        } catch (_: SecurityException) {
            // Leave to see the photos was taken back in the middle of it. Only the person can change that.
            Result.success()
        }
    }

    private suspend fun store(repository: VaultRepository, backup: CameraBackup): Result {
        Notifications.tellWaiting(applicationContext, 0)
        // Without it Android ends the work after ten minutes, and a first backup takes longer. It may refuse, when the
        // app is in the background, and then the work goes on without.
        quietly { setForeground(getForegroundInfo()) }
        val end = repository.holdingIdleLock {
            backup.run({ isStopped }) { done, total -> Notifications.showProgress(applicationContext, done, total) }
        }
        // It may have rung during the run, and nobody was there to order another one.
        BackupScheduler.armBell(applicationContext)
        return if (end == CameraRoll.End.Done) Result.success() else Result.retry()
    }

    /** Also asked for by the system itself: below Android 12 every run that is to start at once needs it. */
    override suspend fun getForegroundInfo(): ForegroundInfo {
        val notification = Notifications.progress(applicationContext, 0, 0)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(Notifications.PROGRESS_ID, notification, FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(Notifications.PROGRESS_ID, notification)
        }
    }
}
