package dev.obscura.app.vault

import android.annotation.SuppressLint
import android.content.Context
import android.os.SystemClock
import androidx.core.net.toUri
import dev.obscura.app.media.Thumbnails
import dev.obscura.app.quietly
import dev.obscura.crypto.DriveBackend
import dev.obscura.crypto.FileSystemBackend
import dev.obscura.crypto.Keyring
import dev.obscura.crypto.NotEnoughMemoryException
import dev.obscura.crypto.ObscuraException
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.RecoveryPhrase
import dev.obscura.crypto.StorageBackend
import dev.obscura.crypto.StorageException
import dev.obscura.crypto.TreeBackend
import dev.obscura.crypto.UnlockThrottle
import dev.obscura.crypto.VaultCopy
import dev.obscura.crypto.VaultExporter
import dev.obscura.crypto.VaultLockedException
import dev.obscura.crypto.VaultManifest
import dev.obscura.crypto.VaultStatus
import dev.obscura.crypto.WrongPasswordException
import dev.obscura.crypto.ZeroKeyRescue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.OutputStream
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/**
 * Holds the vault for the process.
 *
 * The master key lives here and nowhere else. Two consequences the rest of the app depends on:
 *
 *  1. **Lock must actually zero the key.** Dropping the reference and hoping for the garbage collector is not the same
 *     thing. It happens at once and waits for nothing: whatever is still being written finds out at its next step and
 *     stores nothing.
 *  2. **Auto-lock is a security control, not a convenience.** It bounds how long the key is in memory, which is the
 *     only defence against a phone that is compromised while the vault is open.
 *
 * This is also where blocking meets coroutines. `:core-crypto` is synchronous on purpose, so that it can be tested
 * without a phone. Every call into it goes through [use] or [io], and one made on the main thread is a bug.
 */
class VaultRepository private constructor(private val context: Context) {
    val settings = AppSettings(context)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val gate = Any()
    private var vault: ObscuraVault? = null

    private val _locked = MutableStateFlow(true)
    val locked: StateFlow<Boolean> = _locked

    val throttle = UnlockThrottle(SystemClock::elapsedRealtime)

    /** Called on a background thread each time the vault has been opened. */
    var onOpened: () -> Unit = {}

    /** Whether photos are being stored at the moment. Small pictures leave the memory to that. */
    var isBackupRunning: () -> Boolean = { false }

    /** Small pictures of the open vault, or null while it is locked. */
    @Volatile
    var thumbnails: Thumbnails? = null
        private set

    private suspend fun <T> io(act: () -> T): T = withContext(Dispatchers.IO) { act() }

    // ── storage ──────────────────────────────────────────────────────────────

    private val phone = File(context.filesDir, "vault")

    /** Null in the build without Google. */
    val drive: DriveAccess? = driveAccess(context)

    /** Never another place than the one that was chosen, whatever is wrong with that one. */
    private fun backend(home: Home? = settings.home.value): StorageBackend = when (home) {
        // Android lets no other app in here.
        Home.Phone -> FileSystemBackend(phone, create = true, isPrivate = true)
        is Home.Folder -> TreeBackend(PickedFolder(context, home.tree.toUri()), home.name)
        is Home.Drive -> {
            val access = drive ?: throw ObscuraException("This version of Obscura cannot use Google Drive. Choose another place, or install the version that can.")
            DriveBackend(access::token, knownRootId = home.root)
        }
        null -> throw IllegalStateException("no storage was chosen")
    }

    /** Clear away what the last process was still writing when it ended. Call it once, before anything is written. */
    fun removeUnfinished() {
        val started = System.currentTimeMillis()
        if (!phone.isDirectory) return
        // It takes up room and does no harm. The next start tries again.
        scope.launch(Dispatchers.IO) { quietly { FileSystemBackend(phone).removeUnfinished(started) } }
    }

    /** What is at the vault's home: nothing yet, a vault, or one that cannot be opened, and why. */
    suspend fun look(): VaultStatus = io { ObscuraVault.inspect(backend()) }

    /** The same for a place that was just chosen. Fails when a vault could not live there. */
    suspend fun lookAt(home: Home): VaultStatus = io {
        val place = backend(home)
        (place as? TreeBackend)?.tryOut()
        ObscuraVault.inspect(place)
    }

    /** See what other devices have done since the last time. */
    fun refresh() {
        (current()?.backend as? TreeBackend)?.refresh()
    }

    // ── moving to a folder ───────────────────────────────────────────────────

    /**
     * Copy the vault from the phone into [folder] and use it there from now on.
     *
     * The switch comes last, after the copy was compared with the original and opened with the same key. The copy on the
     * phone stays until someone removes it. When this is cut off, the next attempt goes on where it ended.
     */
    suspend fun moveTo(folder: Home.Folder, isStopped: () -> Boolean, onProgress: (done: Long, total: Long) -> Unit): Boolean = use { open ->
        val moved = synchronized(rescuing) { VaultCopy.move(open, backend(folder), isStopped, ::tellRescued, onProgress) } ?: return@use false
        synchronized(gate) {
            if (open.isLocked) {
                moved.lock()
                throw VaultLockedException()
            }
            settings.setHome(folder)
            vault = moved
            showPicturesOf(moved)
            open.lock()
        }
        true
    }

    /** Whether the phone still has the copy from before the vault moved away. Another vault does not count. */
    suspend fun hasOldCopy(): Boolean = io {
        val here = current()?.vaultId ?: return@io false
        settings.home.value != Home.Phone && phone.isDirectory && readOnPhone()?.vaultId == here
    }

    private fun readOnPhone() = try {
        ObscuraVault.inspect(FileSystemBackend(phone)).manifest
    } catch (_: ObscuraException) {
        null
    }

    suspend fun removeOldCopy() = io {
        // Asked again right here. It could be another vault by now, or the one in use, and there is no way back.
        if (settings.home.value == Home.Phone || readOnPhone()?.vaultId != (current() ?: throw VaultLockedException()).vaultId) {
            throw ObscuraException("There is no old copy of this vault on the phone.")
        }
        // The manifest first. Cut off halfway, what is left must not look like a vault.
        File(phone, VaultManifest.MANIFEST_PATH).delete()
        if (!phone.deleteRecursively()) throw StorageException("Part of the old copy could not be removed. Try again.")
    }

    // ── opening ──────────────────────────────────────────────────────────────

    /** The open vault, or null while it is locked. Ask again for each step: a lock can come at any time. */
    fun current(): ObscuraVault? = synchronized(gate) { vault }

    /** Work with the open vault, off the main thread. Fails when it is locked, before or while it runs. */
    suspend fun <T> use(act: (ObscuraVault) -> T): T {
        val open = current() ?: throw VaultLockedException()
        return io { act(open) }
    }

    /** False when the password is wrong. */
    suspend fun unlock(password: String): Boolean = io {
        val opened = ObscuraVault.unlockWithPassword(backend(), password)
        if (opened == null) throttle.recordFailure() else keep(opened)
        opened != null
    }

    /** False when the words are a phrase, but not the one of this vault. */
    suspend fun unlockWithPhrase(words: String): Boolean = io {
        withSecret(words) { secret ->
            val backend = backend()
            val opened = ObscuraVault.unlockWithRecovery(backend, ObscuraVault.readManifest(backend), secret)
            if (opened != null) {
                // Typing them in proves it as well as the quiz does.
                settings.phraseConfirmed(opened.vaultId)
                keep(opened)
            }
            opened != null
        }
    }

    /** Put the manifest from a key backup back and open the vault with it. False when the password or phrase is wrong. */
    suspend fun restore(backup: String, passphrase: String, password: String, words: String): Boolean = io {
        val opened = if (words.isBlank()) {
            ObscuraVault.restoreWithPassword(backend(), VaultExporter.openKeyBackup(backup, passphrase), password)
        } else {
            withSecret(words) { ObscuraVault.restoreWithRecovery(backend(), VaultExporter.openKeyBackup(backup, passphrase, it), it) }
        }
        if (opened != null) {
            if (words.isNotBlank()) settings.phraseConfirmed(opened.vaultId)
            keep(opened)
        }
        opened != null
    }

    suspend fun changePassword(current: String, next: String) {
        try {
            replacePassword { vault, cost -> Keyring.changePassword(vault, current, next, cost) }
            throttle.recordSuccess()
        } catch (error: WrongPasswordException) {
            throttle.recordFailure()
            throw error
        }
    }

    /** The same for a password that was forgotten, with the recovery phrase in its place. */
    suspend fun resetPassword(words: String, next: String) =
        replacePassword { vault, cost -> withSecret(words) { Keyring.resetPassword(vault, it, next, cost) } }

    /**
     * As costly as on a computer where the phone has the memory for it, because the same vault may be opened there, and
     * never cheaper than what a phone uses for a new vault.
     */
    private suspend fun replacePassword(act: (ObscuraVault, ObscuraVault.Argon2Profile) -> Unit) = try {
        use { act(it, ObscuraVault.Argon2Profile.DEFAULT) }
    } catch (_: NotEnoughMemoryException) {
        use { act(it, ObscuraVault.Argon2Profile.MOBILE) }
    }

    /** Create a vault and leave it open. The words are in [phrase] until someone confirms them. */
    suspend fun create(password: String) = io {
        settings.vaultIsBeingMade()
        val created = try {
            ObscuraVault.create(backend(), password, ObscuraVault.Argon2Profile.MOBILE)
        } catch (error: Exception) {
            settings.vaultWasNotMade()
            throw error
        }
        settings.phraseMade(created.vault.vaultId)
        try {
            _phrase.value = NewPhrase(RecoveryPhrase.encode(created.recoveryCode), replaces = false)
        } finally {
            created.recoveryCode.fill(0)
        }
        keep(created.vault)
    }

    private fun keep(opened: ObscuraVault) {
        throttle.recordSuccess()
        settings.vaultId = opened.vaultId
        // From now on the folder is known by its id. Another one with the same name is never mistaken for it.
        (opened.backend as? DriveBackend)?.rootFolderId?.let { settings.setHome(Home.Drive(it)) }
        // Before the vault shows as open, so that the first screen after it is the phrase and not the files.
        if (_phrase.value == null && settings.isPhraseUnconfirmed(opened.vaultId)) makePhrase()
        synchronized(gate) {
            vault?.lock()
            vault = opened
            showPicturesOf(opened)
            _locked.value = false
        }
        touch()
        watchIdle()
        scope.launch(Dispatchers.IO) {
            rescue(opened)
            onOpened()
            cleanFolder(opened)
        }
    }

    /** Those of the vault before are dropped. */
    private fun showPicturesOf(opened: ObscuraVault?) {
        thumbnails?.close()
        thumbnails = opened?.let { Thumbnails(it, { isBackupRunning() }) }
    }

    private var isFolderClean = false

    /** The same as [removeUnfinished] for a picked folder, once for each start, because it looks at every folder in it. */
    private fun cleanFolder(opened: ObscuraVault) {
        val folder = opened.backend as? TreeBackend ?: return
        if (isFolderClean) return
        // It is shared, and what looks unfinished may be another device at work. A day later it is not.
        quietly { folder.removeUnfinished(System.currentTimeMillis() - 24 * 60 * 60 * 1000) }
        isFolderClean = true
    }

    /** One at a time. The one that begins with every unlock would write to a vault that is being moved. */
    private val rescuing = Any()

    private fun tellRescued(result: ZeroKeyRescue.Result) {
        if (result.rescued > 0 || result.failures.isNotEmpty()) _rescued.value = result
    }

    /** What version 0.5 stored after a lock comes back into the vault. See [ZeroKeyRescue]. */
    private fun rescue(opened: ObscuraVault) {
        try {
            tellRescued(synchronized(rescuing) { ZeroKeyRescue.run(opened) })
        } catch (_: Exception) {
            // Locked again, or the storage is in trouble. It is tried at every unlock, and nothing is removed before
            // its new copy has been read back.
        }
    }

    private val _rescued = MutableStateFlow<ZeroKeyRescue.Result?>(null)
    val rescued: StateFlow<ZeroKeyRescue.Result?> = _rescued

    fun rescueSeen() {
        _rescued.value = null
    }

    // ── recovery phrase ──────────────────────────────────────────────────────

    /**
     * Words on the screen that nobody has confirmed yet.
     *
     * With [replaces] they are for a vault that has a phrase already. They take effect only once they are confirmed,
     * so until then the old ones still work.
     */
    class NewPhrase(val words: String, val replaces: Boolean)

    private val _phrase = MutableStateFlow<NewPhrase?>(null)
    val phrase: StateFlow<NewPhrase?> = _phrase

    /** Show a new phrase for the open vault. */
    fun makePhrase() {
        val (words, secret) = RecoveryPhrase.generate()
        secret.fill(0)
        _phrase.value = NewPhrase(words, replaces = true)
    }

    suspend fun confirmPhrase() {
        val confirmed = _phrase.value ?: return
        use { vault ->
            if (confirmed.replaces) withSecret(confirmed.words) { Keyring.setRecoveryPhrase(vault, it) }
            settings.phraseConfirmed(vault.vaultId)
        }
        _phrase.value = null
    }

    /** Leave the old phrase as it is. If that one was never confirmed, the next unlock asks again. */
    fun dropPhrase() {
        _phrase.value = null
    }

    // ── locking ──────────────────────────────────────────────────────────────

    /**
     * Wipe the key, and every small picture, before anything says that the vault is locked. Whatever is still running fails
     * at its next step and stores nothing.
     */
    fun lock() = synchronized(gate) {
        vault?.lock()
        vault = null
        showPicturesOf(null)
        _phrase.value = null
        _locked.value = true
    }

    @Volatile
    private var lastTouch = 0L
    private var holds = 0
    private var idleWatch: Job? = null

    /** Someone is using the app. */
    fun touch() {
        lastTouch = SystemClock.elapsedRealtime()
    }

    /** Do not lock for want of a touch while [act] runs. The screen going dark and a tap on Lock still do. */
    suspend fun <T> holdingIdleLock(act: suspend () -> T): T {
        synchronized(gate) { holds++ }
        try {
            return act()
        } finally {
            touch()
            synchronized(gate) { holds-- }
        }
    }

    private fun watchIdle() {
        idleWatch?.cancel()
        idleWatch = scope.launch {
            while (current() != null) {
                delay(5.seconds)
                val minutes = settings.autoLockMinutes.let { if (_phrase.value != null) maxOf(it, MINUTES_FOR_THE_PHRASE) else it }
                val idle = SystemClock.elapsedRealtime() - lastTouch
                if (synchronized(gate) { holds == 0 } && idle >= minutes.minutes.inWholeMilliseconds) lock()
            }
        }
    }

    // ── taking things out ────────────────────────────────────────────────────

    /** How a key backup is protected. Chosen before the file is, and never guessed from what is left of the choice. */
    sealed interface Seal {
        class Passphrase(val text: String) : Seal
        class Words(val phrase: String) : Seal
        data object None : Seal
    }

    suspend fun keyBackup(seal: Seal): String = use { vault ->
        when (seal) {
            is Seal.Passphrase -> VaultExporter.sealedKeyBackup(vault, passphrase = seal.text, profile = VaultExporter.PHONE_EXPORT_ARGON2)
            is Seal.Words -> withSecret(seal.phrase) { VaultExporter.sealedKeyBackup(vault, recoverySecret = it) }
            Seal.None -> VaultExporter.keyBackup(vault)
        }
    }

    /** Decrypt the whole vault into a ZIP. Ends with an error, not with a short archive, when the vault is locked. */
    suspend fun exportTo(destination: OutputStream, onProgress: (Int) -> Unit): VaultExporter.Summary = use { vault ->
        VaultExporter.export(vault, destination, onProgress = { _, count -> onProgress(count) })
    }

    companion object {
        /** Copying 24 words onto paper takes a while, and nobody touches the screen meanwhile. */
        private const val MINUTES_FOR_THE_PHRASE = 15

        private fun <T> withSecret(words: String, use: (ByteArray) -> T): T {
            val secret = RecoveryPhrase.decode(words)
            try {
                return use(secret)
            } finally {
                secret.fill(0)
            }
        }

        // It holds the application's context, which lives as long as this does.
        @SuppressLint("StaticFieldLeak")
        @Volatile
        private var instance: VaultRepository? = null

        fun get(context: Context): VaultRepository =
            instance ?: synchronized(this) {
                instance ?: VaultRepository(context.applicationContext).also { instance = it }
            }
    }
}
