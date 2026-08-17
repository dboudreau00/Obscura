package dev.obscura.app

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import dev.obscura.app.sync.BackupWorker
import dev.obscura.app.vault.AutoLock
import dev.obscura.app.vault.VaultRepository

class ObscuraApplication : Application() {
    override fun onCreate() {
        super.onCreate()

        val repository = VaultRepository.get(this)

        // Security-relevant, not cosmetic: this bounds how long the master key stays resident in
        // memory. The inactivity timer in VaultRepository is the backstop; AutoLock handles the two
        // moments that actually matter — the screen turning off and the app leaving the foreground.
        // See docs/AUTH.md §5.
        AutoLock.install(this, repository)

        createBackupChannel()
    }

    /**
     * The notification channel for camera-roll backup.
     *
     * `IMPORTANCE_LOW` on purpose: a foreground service must post a notification, but a backup
     * running quietly in the background should never make a sound or push a heads-up banner. The
     * user asked for their photos to be encrypted, not to be told about it forty times a day.
     */
    private fun createBackupChannel() {
        val channel = NotificationChannel(
            BackupWorker.NOTIFICATION_CHANNEL_ID,
            getString(R.string.backup_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.backup_channel_description)
            setShowBadge(false)
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
}
