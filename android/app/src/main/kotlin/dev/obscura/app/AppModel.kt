package dev.obscura.app

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.net.toUri
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.media.PhoneMedia
import dev.obscura.app.sync.BackupScheduler
import dev.obscura.app.sync.CameraBackup
import dev.obscura.app.vault.AutoLock
import dev.obscura.app.vault.BackupSettings
import dev.obscura.app.vault.Home
import dev.obscura.app.vault.PickedFolder
import dev.obscura.app.vault.VaultRepository
import dev.obscura.app.vault.VaultRepository.Seal
import dev.obscura.crypto.Failure
import dev.obscura.crypto.ManifestMissingException
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.StorageGoneException
import dev.obscura.crypto.VaultExistsException
import dev.obscura.crypto.VaultLockedException
import dev.obscura.crypto.VaultState
import dev.obscura.crypto.VaultStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.io.OutputStream
import java.time.LocalDate

/**
 * What the screens show, and what happens on a tap.
 *
 * One object for the life of the process, not of an activity. Android makes activities anew for many reasons, and a
 * passphrase that was typed for a backup or a file that is being saved must not get lost with one.
 *
 * Everything that can fail goes through [run], which reports it. An exception that leaves a coroutine ends the app.
 */
class AppModel(private val app: Application, val repository: VaultRepository, private val autoLock: AutoLock) {
    val settings = repository.settings
    val backup = CameraBackup.get(app)
    private val scope = MainScope()

    // ── one thing at a time ──────────────────────────────────────────────────

    /** Something under way: what it is, how far, and how to stop it. */
    class Work(val title: String, val canStop: Boolean) {
        var detail by mutableStateOf("")

        @Volatile
        var isStopped = false
            private set

        fun stop() {
            isStopped = true
        }

        /** Call between two steps of something long. */
        fun next(detail: String) {
            if (isStopped) throw Stopped()
            this.detail = detail
        }
    }

    private class Stopped : Exception()

    var work by mutableStateOf<Work?>(null)
        private set

    /** What happened, and what to do about it. Stays until it is closed or something else happens. */
    class Notice(val text: String, val isBad: Boolean, val action: String? = null, val act: () -> Unit = {})

    var notice by mutableStateOf<Notice?>(null)
        private set

    fun say(text: String, isBad: Boolean = false, action: String? = null, act: () -> Unit = {}) {
        notice = Notice(text, isBad, action, act)
    }

    fun closeNotice() {
        notice = null
    }

    private fun run(title: String, canStop: Boolean = false, act: suspend (Work) -> Unit) {
        if (work != null) return
        notice = null
        val started = Work(title, canStop).also { work = it }
        scope.launch {
            try {
                repository.holdingIdleLock { act(started) }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Stopped) {
                say("Stopped.")
            } catch (_: VaultLockedException) {
                say("The vault was locked. What was not finished by then was not saved.", isBad = true)
            } catch (error: StorageGoneException) {
                // Nothing in this vault can work now, and leaving its files on the screen would suggest otherwise.
                goneSince(error)
            } catch (error: ManifestMissingException) {
                goneSince(error)
            } catch (error: Exception) {
                say(explain(error), isBad = true)
            } finally {
                work = null
            }
        }
    }

    init {
        scope.launch { repository.locked.collect { if (it) forgetWhatWasOpen() } }
        scope.launch {
            repository.rescued.filterNotNull().collect { result ->
                val left = if (result.failures.isEmpty()) "" else " ${result.failures.size} could not be read."
                say(
                    "An earlier version stored ${files(result.rescued)} without protection after the vault was locked. " +
                        "They are safe now, in the folder Recovered.$left",
                    isBad = result.failures.isNotEmpty(),
                )
                repository.rescueSeen()
                reload()
            }
        }
        // What a run has stored shows up in the open folder without anyone asking for it.
        scope.launch { backup.state.map { it.running != null }.distinctUntilChanged().collect { if (!it) reload() } }
    }

    // ── before the vault is open ─────────────────────────────────────────────

    /** What was found at the vault's home, or null until someone has looked. */
    var found by mutableStateOf<VaultStatus?>(null)
        private set

    /** Why the home cannot be looked at: a folder that has gone, or may not be used any more. Names it. */
    var gone by mutableStateOf<String?>(null)
        private set

    /** Look again at the home. Nothing is ever assumed: a vault is offered to be made only where there is none. */
    fun look() {
        if (settings.home.value == null) return
        scope.launch {
            try {
                found = repository.look()
                gone = null
            } catch (error: Exception) {
                gone = explain(error)
            }
        }
    }

    private fun goneSince(error: Exception) {
        repository.lock()
        say(explain(error), isBad = true)
    }

    // ── where the vault is ───────────────────────────────────────────────────

    /** Someone wants another place than the one that is set. */
    var isChoosingHome by mutableStateOf(false)

    fun keepOnPhone() {
        settings.setHome(Home.Phone)
        isChoosingHome = false
        found = null
        look()
    }

    /** Call before the system's folder dialog opens, and one of the two below with its answer. */
    fun aboutToPickFolder() = autoLock.goingOut()

    /** Take over a folder for good. Without this the leave to use it ends with the app. */
    private fun take(uri: Uri): Home.Folder {
        app.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        return Home.Folder(uri.toString(), PickedFolder.nameOf(app, uri))
    }

    /** Use the vault in this folder, or make one there. */
    fun useFolder(uri: Uri?) {
        autoLock.cameBack()
        if (uri == null) return
        run("Looking into the folder") {
            val folder = withContext(Dispatchers.IO) { take(uri) }
            val status = repository.lookAt(folder)
            settings.setHome(folder)
            isChoosingHome = false
            gone = null
            found = status
        }
    }

    fun moveToFolder(uri: Uri?) {
        autoLock.cameBack()
        if (uri == null) return
        run("Moving the vault", canStop = true) { work ->
            val folder = withContext(Dispatchers.IO) { take(uri) }
            if (repository.lookAt(folder).state !in MOVABLE_INTO) throw VaultExistsException("There is a vault in that folder already. Choose an empty folder.")
            backup.meanwhile {
                val done = repository.moveTo(folder, { work.isStopped }) { done, total -> work.detail = "${if (total == 0L) 100 else done * 100 / total} %" }
                if (!done) throw Stopped()
            }
            load("")
            hasOldCopy = repository.hasOldCopy()
            say("The vault is in the folder ${folder.name} now. The copy on this phone is still there, and you can remove it in the settings.")
        }
    }

    var hasOldCopy by mutableStateOf(false)
        private set

    fun lookForOldCopy() {
        // Without an answer the settings simply do not offer to remove it.
        scope.launch { quietly { hasOldCopy = repository.hasOldCopy() } }
    }

    fun removeOldCopy() = run("Removing the old copy") {
        repository.removeOldCopy()
        hasOldCopy = false
        say("The old copy is removed.")
    }

    /** What is wrong with what was typed, shown next to it. */
    var problem by mutableStateOf<String?>(null)
        private set

    fun typedAgain() {
        problem = null
    }

    fun create(password: String, again: String) {
        problem = when {
            password.length < MIN_PASSWORD -> "Use at least $MIN_PASSWORD characters."
            // Typed once and hidden, a slip of the finger would lock its owner out from the first day.
            password != again -> "The two passwords are not the same."
            else -> null
        }
        if (problem != null) return
        run("Creating the vault") {
            repository.create(password)
            enter()
        }
    }

    fun unlock(password: String) = run("Checking the password") {
        if (repository.unlock(password)) enter() else problem = "Wrong password."
    }

    fun unlockWithPhrase(words: String) = run("Opening the vault") {
        if (repository.unlockWithPhrase(words)) enter() else problem = "These words are a valid phrase, but not the one for this vault."
    }

    private suspend fun enter() {
        problem = null
        load("")
    }

    private fun forgetWhatWasOpen() {
        path = ""
        rows = emptyList()
        unreadable = emptyList()
        saving = null
        look()
    }

    // ── recovery phrase ──────────────────────────────────────────────────────

    fun phraseWrittenDown() = run("Saving") {
        repository.confirmPhrase()
    }

    // ── files ────────────────────────────────────────────────────────────────

    var path by mutableStateOf("")
        private set
    var rows by mutableStateOf(emptyList<ObscuraVault.Entry>())
        private set

    /** Entries of the open folder whose names could not be read, as they are called in storage. */
    var unreadable by mutableStateOf(emptyList<String>())
        private set

    fun open(folder: String) = run("Opening the folder") { load(folder) }

    fun goUp() = open(path.substringBeforeLast('/', ""))

    fun refresh() = open(path)

    /** Read the open folder again without a word. If that fails, the next tap says why. */
    private suspend fun reload() {
        if (work == null && repository.current() != null) quietly { load(path) }
    }

    private suspend fun load(folder: String) {
        val listing = repository.use { it.listDetailed(folder) }
        path = folder
        rows = listing.entries.filter { folder.isNotEmpty() || it.name != ObscuraVault.INTERNAL_FOLDER }
        unreadable = listing.unreadable
    }

    // ── saving something outside the vault ───────────────────────────────────

    /**
     * What the next answer of the system's file picker is for.
     *
     * Kept here with everything that was chosen. If Android ends the app while the picker is open, the answer arrives in
     * a new one that knows nothing of it. Then nothing is written at all: a key backup that was to be sealed must not
     * turn into one that is not.
     */
    sealed interface Saving {
        val name: String

        class Export(override val name: String) : Saving
        class KeyBackup(val seal: Seal) : Saving {
            override val name = "obscura-key-backup.json"
        }
    }

    private var saving: Saving? = null

    /** Remember what is about to be saved, and hold the lock off while the picker is open. */
    fun aboutToSave(what: Saving) {
        saving = what
        autoLock.goingOut()
    }

    fun newExport() = Saving.Export("obscura-export-${LocalDate.now()}.zip")

    fun saveTo(uri: Uri?) {
        autoLock.cameBack()
        val what = saving
        saving = null
        if (uri == null) return
        if (what == null) {
            // The picker has made the file already.
            discard(uri)
            say("Nothing was saved, because the vault was locked in the meantime. Unlock it and try again.", isBad = true)
            return
        }
        val home = settings.home.value
        if (home is Home.Folder && PickedFolder.contains(home.tree.toUri(), uri)) {
            discard(uri)
            say("That is inside the vault's own folder. What is saved there is not encrypted, and it goes wherever the vault goes. Choose another place.", isBad = true)
            return
        }
        run("Saving", canStop = what is Saving.Export) { work ->
            when (what) {
                is Saving.Export -> {
                    val summary = write(uri) { out -> repository.exportTo(out) { count -> work.next(files(count)) } }
                    report(summary.files, "exported", summary.failures)
                }

                is Saving.KeyBackup -> {
                    val text = repository.keyBackup(what.seal)
                    write(uri) { out -> withContext(Dispatchers.IO) { out.write(text.toByteArray()) } }
                    say("Key backup saved. Keep it apart from the vault, so that one accident does not take both.")
                }
            }
        }
    }

    /** Write a file completely or not at all. A cut-off one looks like a good one until the day it is needed. */
    private suspend fun <T> write(uri: Uri, act: suspend (OutputStream) -> T): T = try {
        withContext(Dispatchers.IO) { app.contentResolver.openOutputStream(uri, "wt") ?: throw IOException("The place cannot be written to.") }.use { act(it) }
    } catch (error: Throwable) {
        discard(uri)
        throw error
    }

    private fun discard(uri: Uri) {
        // Whatever went wrong before is what the person hears about. An empty file more does not change that.
        quietly { DocumentsContract.deleteDocument(app.contentResolver, uri) }
    }

    /** Say how it went. What did not work is named, up to a handful. */
    private fun report(done: Int, verb: String, failures: List<Failure>) {
        val lines = mutableListOf("${files(done)} $verb.")
        if (failures.isNotEmpty()) {
            lines[0] += " ${failures.size} not $verb:"
            failures.take(5).mapTo(lines) { "${it.path.substringAfterLast('/')}: ${it.reason}" }
            if (failures.size > 5) lines += "and ${failures.size - 5} more."
        }
        say(lines.joinToString("\n"), isBad = failures.isNotEmpty())
    }

    // ── camera-roll backup ───────────────────────────────────────────────────

    var photoAccess by mutableStateOf(MediaPermissions.level(app))
        private set
    var keepsLocations by mutableStateOf(PhoneMedia.keepsLocations(app))
        private set

    /** The app is on the screen again. Anything may have been changed in Android's settings meanwhile. */
    fun cameToFront() {
        photoAccess = MediaPermissions.level(app)
        keepsLocations = PhoneMedia.keepsLocations(app)
        if (repository.current() == null) look()
        countPhotos()
    }

    private fun countPhotos() {
        // The numbers stay as they were. The backup itself says why it cannot read the list of photos.
        scope.launch { quietly { backup.count() } }
    }

    fun setBackup(next: BackupSettings) {
        settings.setBackup(next)
        if (next.enabled) {
            BackupScheduler.enable(app)
            BackupScheduler.runNow(app)
        } else {
            BackupScheduler.disable(app)
        }
        countPhotos()
    }

    fun backUpNow() = BackupScheduler.runNow(app)

    /** Store the photos once more that were stored without the place they were taken. */
    fun backUpAgainWithLocations() {
        scope.launch {
            backup.repeatWithLocations()
            BackupScheduler.runNow(app)
        }
    }

    companion object {
        const val MIN_PASSWORD = 8

        /** An empty folder, or one that an attempt that was cut off has begun to fill. */
        private val MOVABLE_INTO = setOf(VaultState.NONE, VaultState.MANIFEST_MISSING)

        fun files(count: Int): String = if (count == 1) "1 file" else "$count files"
    }
}
