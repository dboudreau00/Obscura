package dev.obscura.app.vault

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import dev.obscura.crypto.DriveBackend
import dev.obscura.crypto.FileSystemBackend
import dev.obscura.crypto.NotFoundException
import dev.obscura.crypto.ObscuraCrypto
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.RecoveryPhrase
import dev.obscura.crypto.StorageBackend
import dev.obscura.crypto.VaultExporter
import dev.obscura.crypto.VaultManifest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.OutputStream

/**
 * Holds the unlocked vault for the process.
 *
 * The master key lives here and nowhere else. Two consequences the rest of the app depends on:
 *
 *  1. **Lock must actually zero the key.** `MasterKey.destroy()` overwrites the bytes. Dropping the
 *     reference and hoping for the GC is not the same thing.
 *  2. **Auto-lock is a security control, not a convenience.** It bounds how long the key is
 *     resident, which is the only defence against a device compromised while unlocked.
 *
 * This is also where blocking meets coroutines. `:core-crypto` is deliberately synchronous so it can
 * be tested on the JVM without an emulator; every call into it from here goes through
 * `Dispatchers.IO`. Anything that calls a backend directly from the main thread is a bug.
 */
class VaultRepository private constructor(private val appContext: Context) {

    private val prefs: SharedPreferences =
        appContext.getSharedPreferences("obscura.state", Context.MODE_PRIVATE)

    private val mutex = Mutex()
    private var vault: ObscuraVault? = null
    private var backend: StorageBackend? = null
    private var lastActivityMs: Long = 0

    private val _locked = MutableStateFlow(true)
    val locked: StateFlow<Boolean> = _locked

    /** Set once a backend is configured, so the UI can tell "no account" from "wrong password". */
    private val _configured = MutableStateFlow(false)
    val configured: StateFlow<Boolean> = _configured

    /** Minutes of inactivity before the key is wiped. 0 disables auto-lock. */
    var autoLockMinutes: Int
        get() = prefs.getInt(KEY_AUTOLOCK, 5)
        set(value) = prefs.edit { putInt(KEY_AUTOLOCK, value) }

    /**
     * Lock as soon as the app leaves the foreground.
     *
     * Default on. Screen-off always locks regardless — that is the physical "I have put this down"
     * moment — but backgrounding is a judgement call: it is also what happens when the user taps a
     * link to check something and comes straight back, so it is worth being able to turn off.
     */
    var lockOnBackground: Boolean
        get() = prefs.getBoolean(KEY_LOCK_ON_BACKGROUND, true)
        set(value) = prefs.edit { putBoolean(KEY_LOCK_ON_BACKGROUND, value) }

    /**
     * Suppress lock-on-background while the app is deliberately handing control to another app.
     *
     * The only legitimate reason to background Obscura without meaning to leave it is a system
     * picker the app itself launched — saving an export, saving a key backup. Those run in a
     * different process, so the ordinary "we are in the background, lock" rule fires and the vault
     * is locked before the write happens.
     *
     * Scoped tight on purpose. It is a counter rather than a boolean so two overlapping pickers
     * cannot have the first one to return clear the flag for the second, and screen-off still locks
     * regardless — that is the physical "I have put this down" moment and nothing should override it.
     */
    @Volatile
    private var suppressions = 0

    val autoLockSuppressed: Boolean get() = suppressions > 0

    /** Run [block] with lock-on-background suppressed. Always released, including on failure. */
    suspend fun <T> whileHandingOff(block: suspend () -> T): T {
        synchronized(this) { suppressions++ }
        try {
            return block()
        } finally {
            synchronized(this) { suppressions-- }
        }
    }

    /** Begin a hand-off that ends in a later callback rather than in this call. */
    fun beginHandOff() {
        synchronized(this) { suppressions++ }
    }

    fun endHandOff() {
        synchronized(this) { if (suppressions > 0) suppressions-- }
    }

    // ── camera-roll backup settings ──────────────────────────────────────────

    private val _backupSettings = MutableStateFlow(readBackupSettings())
    val backupSettings: StateFlow<BackupSettings> = _backupSettings

    private fun readBackupSettings() = BackupSettings(
        enabled = prefs.getBoolean(KEY_BACKUP_ENABLED, false),
        wifiOnly = prefs.getBoolean(KEY_BACKUP_WIFI_ONLY, true),
        chargingOnly = prefs.getBoolean(KEY_BACKUP_CHARGING_ONLY, false),
        includeVideo = prefs.getBoolean(KEY_BACKUP_VIDEO, true),
    )

    fun updateBackupSettings(settings: BackupSettings) {
        prefs.edit {
            putBoolean(KEY_BACKUP_ENABLED, settings.enabled)
            putBoolean(KEY_BACKUP_WIFI_ONLY, settings.wifiOnly)
            putBoolean(KEY_BACKUP_CHARGING_ONLY, settings.chargingOnly)
            putBoolean(KEY_BACKUP_VIDEO, settings.includeVideo)
        }
        _backupSettings.value = settings
    }

    /** Epoch seconds of the last completed backup run, or 0. */
    var lastBackupRunAt: Long
        get() = prefs.getLong(KEY_LAST_RUN, 0)
        set(value) = prefs.edit { putLong(KEY_LAST_RUN, value) }

    /** Running total of items backed up, so the UI can say something other than "done". */
    var totalBackedUp: Int
        get() = prefs.getInt(KEY_TOTAL_BACKED_UP, 0)
        set(value) = prefs.edit { putInt(KEY_TOTAL_BACKED_UP, value) }

    /** Drive folder this device's vault lives in. Not a secret, but it is device-local state. */
    var driveFolderName: String
        get() = prefs.getString(KEY_FOLDER, "Obscura") ?: "Obscura"
        set(value) = prefs.edit { putString(KEY_FOLDER, value) }

    // ── backend wiring ───────────────────────────────────────────────────────

    /**
     * Point the repository at Google Drive.
     *
     * [accessTokenProvider] is called on an IO thread for every request, so it can refresh a token
     * synchronously. It is never persisted — a token in SharedPreferences is a token in a backup.
     */
    suspend fun connectDrive(accessTokenProvider: () -> String) = mutex.withLock {
        backend = DriveBackend({ accessTokenProvider() }, driveFolderName)
        _configured.value = true
    }

    /**
     * Keep the vault on this device.
     *
     * App-private storage, so it is removed when the app is uninstalled and is excluded from
     * Google's backup pipeline by `data_extraction_rules.xml`. This is a real destination, not a
     * demo: it is the honest answer for someone whose objection is to cloud storage as such, and it
     * makes the whole app — including camera-roll backup — exercisable before any Google account
     * exists.
     */
    suspend fun useDeviceStorage() = mutex.withLock {
        backend = FileSystemBackend(File(appContext.filesDir, "vault"), create = true)
        prefs.edit { putString(KEY_STORAGE, STORAGE_DEVICE) }
        _configured.value = true
        _storageKind.value = STORAGE_DEVICE
    }

    /** Which storage this device is configured for, or null on first run. */
    private val _storageKind = MutableStateFlow(prefs.getString(KEY_STORAGE, null))
    val storageKind: StateFlow<String?> = _storageKind

    /** Reconnect to whatever was configured last, on app start. */
    suspend fun restoreConfiguredBackend() {
        when (prefs.getString(KEY_STORAGE, null)) {
            STORAGE_DEVICE -> useDeviceStorage()
            // Drive needs a live access token, so it cannot be restored without the user signing
            // in again. The UI treats that as "not configured yet" rather than a broken state.
            else -> Unit
        }
    }

    /** Bytes stored locally, for the settings screen. Zero for any non-local backend. */
    fun deviceStorageBytes(): Long =
        (backend as? FileSystemBackend)?.usedBytes() ?: 0L

    fun attachBackend(backend: StorageBackend) {
        this.backend = backend
        _configured.value = true
    }

    /**
     * Read the manifest from the configured backend.
     *
     * Returns null when there is no vault there yet, which is the "first run" case and not an error
     * — distinguishing it is what lets the UI say "create a vault" instead of "wrong password".
     */
    suspend fun readManifest(): VaultManifest? = withContext(Dispatchers.IO) {
        val backend = backend ?: return@withContext null
        try {
            ObscuraVault.readManifest(backend)
        } catch (_: Exception) {
            null
        }
    }

    // ── unlock / lock ────────────────────────────────────────────────────────

    sealed interface UnlockResult {
        data object Success : UnlockResult
        /** No storage backend configured yet — the user has not connected an account. */
        data object NotConfigured : UnlockResult
        /** Backend reachable, but it holds no vault. Offer to create one. */
        data object NoVault : UnlockResult
        /** Wrong password, corrupt wrap, or a wrap for another vault — deliberately not told apart. */
        data object BadCredential : UnlockResult
        data class Unavailable(val reason: String) : UnlockResult
    }

    suspend fun unlock(password: String): UnlockResult {
        val backend = mutex.withLock { backend } ?: return UnlockResult.NotConfigured

        // Read the manifest first, so "there is no vault here yet" is distinguishable from "wrong
        // password". That is the difference between "create one" and "try again", and telling the
        // user the wrong one sends them looking for a password that never existed. Beyond this
        // point the failure modes stay deliberately indistinguishable.
        val manifest =
            withContext(Dispatchers.IO) { runCatching { ObscuraVault.readManifest(backend) } }
                .getOrElse { error ->
                    return when (error) {
                        is NotFoundException -> UnlockResult.NoVault
                        else -> UnlockResult.Unavailable(error.message ?: "storage unavailable")
                    }
                }

        val opened =
            withContext(Dispatchers.IO) {
                runCatching { ObscuraVault.unlockWithPassword(backend, manifest, password) }.getOrNull()
            } ?: return UnlockResult.BadCredential

        return mutex.withLock {
            vault = opened
            lastActivityMs = System.currentTimeMillis()
            _locked.value = false
            UnlockResult.Success
        }
    }

    /**
     * Unlock from the 24-word recovery phrase.
     *
     * The phrase decodes to exactly the recovery secret the wrap was sealed under, so this is the
     * ordinary recovery path — not a second key type and not a second format. The decoded bytes are
     * zeroed as soon as the wrap has been opened; they are as good as the master key while they
     * exist.
     */
    suspend fun unlockWithPhrase(phrase: String): UnlockResult {
        val backend = mutex.withLock { backend } ?: return UnlockResult.NotConfigured

        val manifest =
            withContext(Dispatchers.IO) { runCatching { ObscuraVault.readManifest(backend) } }
                .getOrElse { error ->
                    return when (error) {
                        is NotFoundException -> UnlockResult.NoVault
                        else -> UnlockResult.Unavailable(error.message ?: "storage unavailable")
                    }
                }

        val secret = runCatching { RecoveryPhrase.decode(phrase) }.getOrNull()
            ?: return UnlockResult.BadCredential

        val opened = try {
            withContext(Dispatchers.IO) {
                runCatching { ObscuraVault.unlockWithRecovery(backend, manifest, secret) }.getOrNull()
            }
        } finally {
            secret.fill(0)
        } ?: return UnlockResult.BadCredential

        return mutex.withLock {
            vault = opened
            lastActivityMs = System.currentTimeMillis()
            _locked.value = false
            UnlockResult.Success
        }
    }

    /** A freshly created vault, with the one-time recovery material the caller must display. */
    data class CreatedVault(val phrase: String, val code: String, val fingerprint: String)

    /**
     * Create a vault in the configured backend and leave it unlocked.
     *
     * Returns the recovery material, which the caller must show exactly once and then discard. It
     * cannot be re-derived; this is the only moment it exists outside the wrap. The raw secret is
     * zeroed here rather than handed upward — the UI needs the words, not the bytes.
     */
    suspend fun createVault(password: String): CreatedVault {
        val backend = mutex.withLock { backend }
            ?: throw IllegalStateException("connect storage before creating a vault")

        val created = withContext(Dispatchers.IO) {
            ObscuraVault.create(backend, password, ObscuraVault.Argon2Profile.MOBILE)
        }
        mutex.withLock {
            vault = created.vault
            lastActivityMs = System.currentTimeMillis()
            _locked.value = false
        }

        val secret = created.recoveryCode
        try {
            return CreatedVault(
                phrase = RecoveryPhrase.encode(secret),
                code = RecoveryPhrase.toShortCode(secret),
                fingerprint = RecoveryPhrase.fingerprint(secret),
            )
        } finally {
            secret.fill(0)
        }
    }

    /**
     * Decrypt the whole vault into a ZIP at [destination].
     *
     * The escape hatch. An encrypted vault whose only reader is the app that wrote it is a trap, not
     * a safe, and on a phone that matters more than on a desktop: the device is the thing most
     * likely to be lost, broken, or replaced.
     *
     * Streamed straight to the file rather than assembled in memory — a camera roll does not fit in
     * a phone's heap.
     */
    suspend fun exportTo(destination: OutputStream): VaultExporter.Summary =
        withContext(Dispatchers.IO) {
            val open = unlockedVault() ?: throw IllegalStateException("the vault is locked")
            destination.use { out -> VaultExporter.export(open, out) }
        }

    /**
     * The manifest as a portable key-backup JSON.
     *
     * Sealed when a passphrase is given, and that is the option worth taking. Unsealed, the file
     * holds the same wrapped key that sits in your storage provider, and a wrapped key on somebody
     * else's disk is attacked offline at their hardware's speed — nothing can rate-limit that.
     * Sealing puts an Argon2id between them and the wrap that is as costly as this phone can afford.
     */
    suspend fun keyBackupJson(passphrase: String? = null): String = withContext(Dispatchers.IO) {
        val open = unlockedVault() ?: throw IllegalStateException("the vault is locked")
        if (passphrase.isNullOrEmpty()) VaultExporter.keyBackup(open)
        else VaultExporter.sealedKeyBackup(open, passphrase = passphrase, profile = VaultExporter.PHONE_EXPORT_ARGON2)
    }

    /** Attach a master key obtained another way (biometric Keystore unlock, device handoff). */
    suspend fun attachMasterKey(key: ObscuraCrypto.MasterKey, manifest: VaultManifest) =
        mutex.withLock {
            val backend = backend ?: return@withLock
            vault = ObscuraVault.attach(manifest, key, backend)
            lastActivityMs = System.currentTimeMillis()
            _locked.value = false
        }

    suspend fun lock() = mutex.withLock {
        vault?.lock() // overwrites the key bytes; does not merely drop the reference
        vault = null
        _locked.value = true
    }

    /** Returns the unlocked vault, or null if locked or the auto-lock timeout has elapsed. */
    suspend fun unlockedVault(): ObscuraVault? = mutex.withLock {
        val open = vault ?: return null

        val timeout = autoLockMinutes
        if (timeout > 0 && System.currentTimeMillis() - lastActivityMs > timeout * 60_000L) {
            open.lock()
            vault = null
            _locked.value = true
            return null
        }

        lastActivityMs = System.currentTimeMillis()
        return open
    }

    // ── Backup progress ──────────────────────────────────────────────────────

    fun lastBackedUpTimestamp(): Long = prefs.getLong(KEY_WATERMARK, 0)

    fun setLastBackedUpTimestamp(seconds: Long) {
        prefs.edit { putLong(KEY_WATERMARK, seconds) }
    }

    fun recordBackupFailure(name: String, reason: String) {
        val existing = prefs.getStringSet(KEY_FAILURES, emptySet()).orEmpty().toMutableSet()
        existing += "$name: $reason"
        // Bounded so a systematic failure cannot grow prefs without limit.
        prefs.edit { putStringSet(KEY_FAILURES, existing.take(50).toSet()) }
    }

    fun backupFailures(): Set<String> = prefs.getStringSet(KEY_FAILURES, emptySet()).orEmpty()

    fun clearBackupFailures() {
        prefs.edit { remove(KEY_FAILURES) }
    }

    companion object {
        private const val KEY_WATERMARK = "backup.watermark"
        private const val KEY_FAILURES = "backup.failures"
        private const val KEY_AUTOLOCK = "vault.autolock.minutes"
        private const val KEY_LOCK_ON_BACKGROUND = "vault.lock.on.background"
        private const val KEY_BACKUP_ENABLED = "backup.enabled"
        private const val KEY_BACKUP_WIFI_ONLY = "backup.wifi.only"
        private const val KEY_BACKUP_CHARGING_ONLY = "backup.charging.only"
        private const val KEY_BACKUP_VIDEO = "backup.include.video"
        private const val KEY_LAST_RUN = "backup.last.run"
        private const val KEY_TOTAL_BACKED_UP = "backup.total"
        private const val KEY_STORAGE = "vault.storage"
        const val STORAGE_DEVICE = "device"
        const val STORAGE_DRIVE = "drive"
        private const val KEY_FOLDER = "vault.drive.folder"

        @Volatile
        private var instance: VaultRepository? = null

        fun get(context: Context): VaultRepository =
            instance ?: synchronized(this) {
                instance ?: VaultRepository(context.applicationContext).also { instance = it }
            }
    }
}
