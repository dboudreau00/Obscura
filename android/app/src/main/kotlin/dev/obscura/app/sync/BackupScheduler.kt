package dev.obscura.app.sync

import android.content.Context
import android.provider.MediaStore
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.lifecycle.asFlow
import dev.obscura.app.vault.BackupSettings
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import java.util.concurrent.TimeUnit

/**
 * Schedules camera-roll backup — the thing that makes this app worth installing.
 *
 * Two triggers, because either alone is insufficient:
 *
 *  1. **A content-URI trigger on the MediaStore.** This is how automatic backup actually works: the
 *     system watches the media collections and starts our worker when they change, *whether or not
 *     the app is running*. An in-process `ContentObserver` only fires while the app is alive, which
 *     for a backup tool means it fires almost never — the user takes a photo in the camera app, not
 *     in ours.
 *  2. **A periodic sweep.** The trigger can be missed: the device may be in Doze, the constraints
 *     may not be met when the photo is taken, or the OS may drop the job under memory pressure.
 *     The sweep is the backstop that makes "eventually everything is backed up" true rather than
 *     aspirational, and because progress is a watermark it costs nothing when there is no work.
 *
 * A `ContentUriTrigger` is one-shot by design, so it must be re-armed after every firing or the
 * feature silently stops after the first photo — which looks exactly like it working, until you
 * check.
 *
 * Re-arming is why there are three unique work names rather than two. The trigger starts
 * [MediaTriggerWorker], which only enqueues [BackupWorker] under a *different* name. The backup
 * worker then re-arms the trigger. Doing the re-arm from inside the triggered worker itself cancels
 * that worker mid-run — `REPLACE` on a unique name kills the instance currently running under it —
 * and the emulator log showed exactly that: started at 21:44:28.596, cancelled at 21:44:28.648.
 */
object BackupScheduler {

    private const val PERIODIC_WORK = "obscura.camera-roll-backup"
    private const val TRIGGER_WORK = "obscura.camera-roll-trigger"
    private const val RUN_WORK = "obscura.camera-roll-run"

    /**
     * How long to wait after the gallery changes before starting.
     *
     * A burst shot or a video finishing writing produces many change notifications in a few
     * seconds. Waiting coalesces them into one run instead of thrashing the worker, and gives the
     * camera app time to finish writing the file — starting mid-write is how you back up a
     * truncated photo.
     */
    private const val TRIGGER_DELAY_SECONDS = 10L

    /** The longest we will hold a batch of changes before running regardless. */
    private const val TRIGGER_MAX_DELAY_SECONDS = 60L

    fun constraints(settings: BackupSettings): Constraints =
        Constraints.Builder()
            .setRequiredNetworkType(
                if (settings.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED,
            )
            .setRequiresCharging(settings.chargingOnly)
            // Never contribute to a dead battery. A backup is never urgent enough to be the reason
            // someone's phone died.
            .setRequiresBatteryNotLow(true)
            .setRequiresStorageNotLow(true)
            .build()

    /** Turn automatic backup on. Idempotent — safe to call on every app start. */
    fun enable(context: Context, settings: BackupSettings) {
        val work = WorkManager.getInstance(context)

        val periodic = PeriodicWorkRequestBuilder<BackupWorker>(6, TimeUnit.HOURS)
            .setConstraints(constraints(settings))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 5, TimeUnit.MINUTES)
            .addTag(TAG)
            .build()

        work.enqueueUniquePeriodicWork(
            PERIODIC_WORK,
            // UPDATE rather than KEEP: the constraints come from user settings, so toggling
            // "Wi-Fi only" has to actually change the scheduled job. KEEP would silently ignore it.
            ExistingPeriodicWorkPolicy.UPDATE,
            periodic,
        )

        armContentTrigger(context, settings)
    }

    fun disable(context: Context) {
        val work = WorkManager.getInstance(context)
        work.cancelUniqueWork(PERIODIC_WORK)
        work.cancelUniqueWork(TRIGGER_WORK)
        work.cancelUniqueWork(RUN_WORK)
    }

    /**
     * (Re)arm the MediaStore trigger.
     *
     * Called on enable and again by the worker after every run, because the trigger fires once.
     */
    fun armContentTrigger(context: Context, settings: BackupSettings) {
        val triggered = Constraints.Builder()
            .setRequiredNetworkType(
                if (settings.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED,
            )
            .setRequiresCharging(settings.chargingOnly)
            .setRequiresBatteryNotLow(true)
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(TRIGGER_DELAY_SECONDS, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(TRIGGER_MAX_DELAY_SECONDS, TimeUnit.SECONDS)
            .build()

        val request = OneTimeWorkRequestBuilder<MediaTriggerWorker>()
            .setConstraints(triggered)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
            .addTag(TAG)
            .build()

        WorkManager.getInstance(context).enqueueUniqueWork(
            TRIGGER_WORK,
            // REPLACE: there must be exactly one armed trigger. Appending would accumulate one per
            // photo taken, and the queue would grow forever.
            ExistingWorkPolicy.REPLACE,
            request,
        )
    }

    /**
     * Start a backup because the gallery changed.
     *
     * A distinct unique name from the trigger, which is the whole point: [BackupWorker] re-arms the
     * trigger, and it can only do that safely if it is not itself the trigger work.
     */
    fun enqueueBackupRun(context: Context, settings: BackupSettings) {
        val request = OneTimeWorkRequestBuilder<BackupWorker>()
            .setConstraints(constraints(settings))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
            .addTag(TAG)
            .build()

        WorkManager.getInstance(context).enqueueUniqueWork(
            RUN_WORK,
            // KEEP: several photos arriving at once should coalesce into the run already queued,
            // not cancel and restart it each time.
            ExistingWorkPolicy.KEEP,
            request,
        )
    }

    /**
     * Run now, at the user's request.
     *
     * Expedited so it starts immediately rather than waiting for the scheduler, with a foreground
     * fallback if the app has no expedited quota left. Network constraint only — someone who taps
     * "Back up now" has decided they want it now, and refusing because the phone is not charging
     * would be obtuse.
     */
    fun runNow(context: Context, settings: BackupSettings) {
        val request = OneTimeWorkRequestBuilder<BackupWorker>()
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(
                        if (settings.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED,
                    )
                    .build(),
            )
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .addTag(TAG)
            .build()

        WorkManager.getInstance(context).enqueueUniqueWork(
            "obscura.camera-roll-now",
            ExistingWorkPolicy.KEEP,
            request,
        )
    }

    /** True while any backup work is running or queued, for the UI. */
    fun isRunning(context: Context): Flow<Boolean> =
        WorkManager.getInstance(context)
            .getWorkInfosByTagLiveData(TAG)
            .asFlow()
            .map { infos -> infos.any { it.state == WorkInfo.State.RUNNING } }

    const val TAG = "obscura.backup"
}
