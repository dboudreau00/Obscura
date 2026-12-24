package dev.obscura.app.sync

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

/** The gallery changed, or six hours have passed. Orders a run and does nothing else, see [BackupScheduler]. */
class MediaTriggerWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        BackupScheduler.runSoon(applicationContext)
        return Result.success()
    }
}
