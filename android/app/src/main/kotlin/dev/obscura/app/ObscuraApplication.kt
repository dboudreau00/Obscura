package dev.obscura.app

import android.app.Application
import dev.obscura.app.sync.BackupScheduler
import dev.obscura.app.sync.Notifications
import dev.obscura.app.vault.AutoLock
import dev.obscura.app.vault.VaultRepository

class ObscuraApplication : Application() {
    lateinit var model: AppModel
        private set

    override fun onCreate() {
        super.onCreate()
        val repository = VaultRepository.get(this)
        val autoLock = AutoLock.install(this, repository)
        model = AppModel(this, repository, autoLock)
        Notifications.createChannel(this)

        // Orders from an earlier version, or an update of this one, are brought up to date at each start.
        if (repository.settings.backup.value.enabled) BackupScheduler.enable(this)
        repository.onOpened = {
            if (repository.settings.backup.value.enabled) BackupScheduler.runAtUnlock(this)
        }
        repository.removeUnfinished()
    }
}
