package dev.obscura.app.vault

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * What the app remembers between starts. No secrets and no file names.
 *
 * Android's own backup leaves this file out, like everything else here (`data_extraction_rules.xml`).
 */
class AppSettings(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("obscura.state", Context.MODE_PRIVATE)

    init {
        // One point in time was all version 0.5 knew about the backup. It skipped photos, so it is not taken over:
        // what is in the vault already is recognized there.
        prefs.edit { listOf("backup.watermark", "backup.failures", "backup.total").forEach(::remove) }
    }

    /** Minutes without a touch before the key is wiped. */
    var autoLockMinutes: Int
        get() = prefs.getInt(AUTO_LOCK, 5)
        set(value) = prefs.edit { putInt(AUTO_LOCK, value) }

    /**
     * Lock as soon as the app leaves the foreground.
     *
     * On unless turned off. The screen going dark always locks, because that is the physical "I have put this down",
     * but leaving the app is also what happens when someone looks something up and comes straight back.
     */
    var lockOnBackground: Boolean
        get() = prefs.getBoolean(LOCK_ON_BACKGROUND, true)
        set(value) = prefs.edit { putBoolean(LOCK_ON_BACKGROUND, value) }

    private val _hidePhotos = MutableStateFlow(prefs.getBoolean(HIDE_PHOTOS, false))

    /** No pictures and no names of photos where they would be shown. For whoever else looks at this phone. */
    val hidePhotos: StateFlow<Boolean> = _hidePhotos

    fun setHidePhotos(hidden: Boolean) {
        prefs.edit { putBoolean(HIDE_PHOTOS, hidden) }
        _hidePhotos.value = hidden
    }

    // ── recovery phrase ──────────────────────────────────────────────────────

    /**
     * Vaults whose recovery phrase nobody has confirmed to have.
     *
     * On the disk, because Android ends an app in the background whenever it likes, and that is exactly where this one
     * is while someone puts the words into another app. Written before the call returns, for the same reason.
     */
    private var unconfirmed: Set<String>
        get() = prefs.getStringSet(UNCONFIRMED, emptySet()).orEmpty()
        set(value) = prefs.edit(commit = true) { putStringSet(UNCONFIRMED, value) }

    fun phraseMade(vaultId: String) {
        unconfirmed = unconfirmed - NEW_VAULT + vaultId
    }

    /** Before the vault has an id. If the app ends between creating it and [phraseMade], this is what is left. */
    fun vaultIsBeingMade() {
        unconfirmed += NEW_VAULT
    }

    fun vaultWasNotMade() {
        unconfirmed -= NEW_VAULT
    }

    fun phraseConfirmed(vaultId: String) {
        unconfirmed = unconfirmed - vaultId - NEW_VAULT
    }

    fun isPhraseUnconfirmed(vaultId: String): Boolean = unconfirmed.any { it == vaultId || it == NEW_VAULT }

    // ── camera-roll backup ───────────────────────────────────────────────────

    private val _backup = MutableStateFlow(
        BackupSettings(
            enabled = prefs.getBoolean(BACKUP_ENABLED, false),
            wifiOnly = prefs.getBoolean(BACKUP_WIFI_ONLY, true),
            chargingOnly = prefs.getBoolean(BACKUP_CHARGING_ONLY, false),
            includeVideo = prefs.getBoolean(BACKUP_VIDEO, true),
        ),
    )
    val backup: StateFlow<BackupSettings> = _backup

    fun setBackup(settings: BackupSettings) {
        prefs.edit {
            putBoolean(BACKUP_ENABLED, settings.enabled)
            putBoolean(BACKUP_WIFI_ONLY, settings.wifiOnly)
            putBoolean(BACKUP_CHARGING_ONLY, settings.chargingOnly)
            putBoolean(BACKUP_VIDEO, settings.includeVideo)
        }
        _backup.value = settings
    }

    /** Epoch milliseconds of the last run that looked at everything, or 0. */
    var lastBackupAt: Long
        get() = prefs.getLong(LAST_RUN, 0).let { if (it < SECONDS_UNTIL) it * 1000 else it }
        set(value) = prefs.edit { putLong(LAST_RUN, value) }

    /** The vault that was open last. While it is locked this tells which list of stored photos to count against. */
    var vaultId: String?
        get() = prefs.getString(VAULT_ID, null)
        set(value) = prefs.edit { putString(VAULT_ID, value) }

    // ── where the vault is kept ──────────────────────────────────────────────

    private val _home = MutableStateFlow(Home.read(prefs.getString(HOME, null)))
    val home: StateFlow<Home?> = _home

    fun setHome(home: Home) {
        prefs.edit(commit = true) { putString(HOME, home.written) }
        _home.value = home
    }

    private companion object {
        const val AUTO_LOCK = "vault.autolock.minutes"
        const val LOCK_ON_BACKGROUND = "vault.lock.on.background"
        const val HIDE_PHOTOS = "photos.hidden"
        const val UNCONFIRMED = "phrase.unconfirmed"
        const val NEW_VAULT = "new"
        const val BACKUP_ENABLED = "backup.enabled"
        const val BACKUP_WIFI_ONLY = "backup.wifi.only"
        const val BACKUP_CHARGING_ONLY = "backup.charging.only"
        const val BACKUP_VIDEO = "backup.include.video"
        const val LAST_RUN = "backup.last.run"
        const val VAULT_ID = "vault.id"
        const val HOME = "vault.storage"

        /** Version 0.5 kept seconds. As milliseconds they would all lie in January 1970. */
        const val SECONDS_UNTIL = 100_000_000_000L
    }
}

/** Where the vault is kept. */
sealed interface Home {
    /** How it is written into the settings. */
    val written: String

    /** In the app's private storage. Gone when the app is removed. */
    data object Phone : Home {
        override val written = "device"
    }

    /** In a folder that was picked. [name] is what to call it: when it is gone, nobody else can tell which one it was. */
    data class Folder(val tree: String, val name: String) : Home {
        override val written get() = "$FOLDER$tree\n$name"
    }

    /** In a folder of the app's own in Google Drive. [root] is that folder's id, once it is known. */
    data class Drive(val root: String?) : Home {
        override val written get() = "$DRIVE${root.orEmpty()}"
    }

    companion object {
        private const val FOLDER = "folder:"
        private const val DRIVE = "drive:"

        fun read(written: String?): Home? = when {
            written == Phone.written -> Phone
            written?.startsWith(FOLDER) == true -> written.removePrefix(FOLDER).let { Folder(it.substringBefore('\n'), it.substringAfter('\n')) }
            written?.startsWith(DRIVE) == true -> Drive(written.removePrefix(DRIVE).ifEmpty { null })
            else -> null
        }
    }
}
