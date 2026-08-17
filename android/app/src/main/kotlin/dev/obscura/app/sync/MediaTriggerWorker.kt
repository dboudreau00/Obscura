package dev.obscura.app.sync

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import dev.obscura.app.vault.VaultRepository

/**
 * Fires when the gallery changes, and does nothing except start the real backup.
 *
 * ## Why this exists as a separate worker
 *
 * A `ContentUriTrigger` is one-shot: after it fires it must be re-armed, or automatic backup stops
 * after the first photo. The obvious place to re-arm is at the top of the worker that the trigger
 * started — which is exactly what the first version did, and it was silently broken.
 *
 * Re-arming uses `ExistingWorkPolicy.REPLACE` on a unique work name. When the worker doing the
 * re-arming *is* that unique work, REPLACE cancels the currently-running instance. The emulator log
 * showed it precisely:
 *
 *     21:44:28.596  Starting work for BackupWorker
 *     21:44:28.648  Work [...] was cancelled
 *
 * Fifty-two milliseconds. The trigger fired, the worker started, the worker cancelled itself, and
 * nothing was ever backed up — while WorkManager reported healthy scheduling and the UI said "On".
 * That is the worst shape a bug can take in a backup product: it looks like it is working.
 *
 * So the trigger and the work are now separate unique work. This worker owns the trigger name and
 * only enqueues; [BackupWorker] owns a different name and is therefore free to re-arm the trigger
 * without touching itself.
 */
class MediaTriggerWorker(
    context: Context,
    params: WorkerParameters,
) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val settings = VaultRepository.get(applicationContext).backupSettings.value
        if (!settings.enabled) return Result.success()

        BackupScheduler.enqueueBackupRun(applicationContext, settings)
        return Result.success()
    }
}
