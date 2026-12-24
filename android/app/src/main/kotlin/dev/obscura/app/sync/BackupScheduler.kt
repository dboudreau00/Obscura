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
import androidx.work.WorkManager
import dev.obscura.app.vault.Home
import dev.obscura.app.vault.VaultRepository
import java.util.concurrent.TimeUnit

/**
 * Decides when the camera-roll backup looks for new photos.
 *
 *  1. **When the gallery changes.** The system watches the media index and starts a worker of ours, whether or not the
 *     app is running. An observer inside the app would only see photos taken while someone looks at Obscura.
 *  2. **Every six hours.** The first can be missed: a sleeping phone, a system under pressure.
 *  3. **When the vault is opened**, because only then can anything be stored.
 *
 * All of them end in one run under one name, so that two never work at the same time.
 *
 * The bell of the gallery rings once and has to be armed again. The worker it starts cannot do that itself: putting a
 * new one in its own place cancels it. So it only orders a run, and the run arms the bell.
 */
object BackupScheduler {
    private const val BELL = "obscura.camera-roll-trigger"
    private const val SWEEP = "obscura.camera-roll-sweep"
    private const val RUN = "obscura.camera-roll-run"

    /** Names of version 0.5, whose runs could overlap with each other. */
    private val RETIRED = listOf("obscura.camera-roll-backup", "obscura.camera-roll-now")

    /**
     * How long to wait after a change. A burst or the end of a recording rings many times within seconds, and the
     * camera needs a moment to finish writing.
     */
    private const val SETTLE_SECONDS = 10L
    private const val LONGEST_SECONDS = 60L

    /** Turn automatic backup on. Can be called at every start. */
    fun enable(context: Context) {
        val work = WorkManager.getInstance(context)
        RETIRED.forEach(work::cancelUniqueWork)
        work.enqueueUniquePeriodicWork(
            SWEEP, ExistingPeriodicWorkPolicy.UPDATE, PeriodicWorkRequestBuilder<MediaTriggerWorker>(6, TimeUnit.HOURS).build(),
        )
        armBell(context)
    }

    fun disable(context: Context) {
        val work = WorkManager.getInstance(context)
        (RETIRED + BELL + SWEEP + RUN).forEach(work::cancelUniqueWork)
    }

    fun armBell(context: Context) {
        val gallery = Constraints.Builder()
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(SETTLE_SECONDS, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(LONGEST_SECONDS, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            BELL, ExistingWorkPolicy.REPLACE, OneTimeWorkRequestBuilder<MediaTriggerWorker>().setConstraints(gallery).build(),
        )
    }

    /** Something may be new. Several at once are one run, and a run that is under way looks again before it ends. */
    fun runSoon(context: Context) {
        val constraints = chosen(context).setRequiresBatteryNotLow(true).setRequiresStorageNotLow(true)
        enqueue(context, ExistingWorkPolicy.KEEP, constraints, atOnce = false)
    }

    /**
     * The vault has just been opened. Takes the place of a run that is waiting for its next try, because that may be
     * hours away.
     */
    fun runAtUnlock(context: Context) =
        enqueue(context, ExistingWorkPolicy.REPLACE, chosen(context), atOnce = !settings(context).chargingOnly)

    /** Someone asked for it. Neither the charger nor the kind of network matters then. */
    fun runNow(context: Context) =
        enqueue(context, ExistingWorkPolicy.REPLACE, Constraints.Builder().needsNetwork(context, NetworkType.CONNECTED), atOnce = true)

    private fun settings(context: Context) = VaultRepository.get(context).settings.backup.value

    private fun chosen(context: Context) = Constraints.Builder()
        .setRequiresCharging(settings(context).chargingOnly)
        .needsNetwork(context, if (settings(context).wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)

    /** Only for a vault in Google Drive. One on the phone is backed up in airplane mode as well. */
    private fun Constraints.Builder.needsNetwork(context: Context, network: NetworkType) =
        if (VaultRepository.get(context).settings.home.value is Home.Drive) setRequiredNetworkType(network) else this

    private fun enqueue(context: Context, policy: ExistingWorkPolicy, constraints: Constraints.Builder, atOnce: Boolean) {
        val request = OneTimeWorkRequestBuilder<BackupWorker>()
            .setConstraints(constraints.build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
        if (atOnce) request.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        WorkManager.getInstance(context).enqueueUniqueWork(RUN, policy, request.build())
    }
}
