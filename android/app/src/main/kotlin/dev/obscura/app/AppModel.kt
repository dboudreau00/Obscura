package dev.obscura.app

import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.IntentSender
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Uri
import android.os.SystemClock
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
import dev.obscura.crypto.AlreadyExistsException
import dev.obscura.crypto.Failure
import dev.obscura.crypto.IfExists
import dev.obscura.crypto.IntegrityException
import dev.obscura.crypto.ManifestMissingException
import dev.obscura.crypto.NaturalOrder
import dev.obscura.crypto.ObscuraException
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.SignInRequiredException
import dev.obscura.crypto.StorageGoneException
import dev.obscura.crypto.Trash
import dev.obscura.crypto.TrashItem
import dev.obscura.crypto.VaultExistsException
import dev.obscura.crypto.VaultExporter
import dev.obscura.crypto.VaultIndex
import dev.obscura.crypto.VaultLockedException
import dev.obscura.crypto.VaultState
import dev.obscura.crypto.VaultStatus
import dev.obscura.crypto.WrongPasswordException
import dev.obscura.crypto.WrongPhraseException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.IOException
import java.io.OutputStream
import java.time.LocalDate
import kotlin.coroutines.resume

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

    /**
     * What happened, and what to do about it. Stays until it is closed or something else happens.
     *
     * It can name files, so a lock hides it until the vault is open again, unless it [isAboutLock].
     */
    class Notice(val text: String, val isBad: Boolean, val action: String?, val isAboutLock: Boolean, val act: () -> Unit)

    var notice by mutableStateOf<Notice?>(null)
        private set

    /** What a lock has hidden, and of which vault. An export can end with files missing while nobody is looking. */
    private var hidden: Pair<String?, Notice>? = null

    fun say(text: String, isBad: Boolean = false, action: String? = null, isAboutLock: Boolean = false, act: () -> Unit = {}) {
        notice = Notice(text, isBad, action, isAboutLock, act)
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
                // Part of it is done, and the list has to show that part.
                if (searched == null && repository.current() != null) quietly { load(path) }
                say("Stopped.")
            } catch (_: VaultLockedException) {
                say("The vault was locked. What was not finished by then was not saved.", isBad = true, isAboutLock = true)
            } catch (error: SignInRequiredException) {
                say(explain(error), isBad = true, action = "Connect", act = ::connectDrive)
            } catch (error: StorageGoneException) {
                lockBecauseOf(error)
            } catch (error: ManifestMissingException) {
                lockBecauseOf(error)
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
        scope.launch {
            backup.state.map { it.running != null }.distinctUntilChanged().collect {
                if (it) return@collect
                isIndexOld = true
                reload()
            }
        }
        repository.isBackupRunning = { backup.state.value.running != null }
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
                // Back already. Then nothing on the screen would say why the vault is locked.
                if (found?.state == VaultState.READY) lockedBy?.let { say(explain(it), isBad = true, isAboutLock = true) }
            } catch (error: Exception) {
                gone = explain(error)
            }
            lockedBy = null
        }
    }

    private var lockedBy: Exception? = null

    /** Nothing in this vault can work now, and leaving its files on the screen would suggest otherwise. */
    private fun lockBecauseOf(error: Exception) {
        lockedBy = error
        repository.lock()
    }

    // ── where the vault is ───────────────────────────────────────────────────

    /** Someone wants another place than the one that is set. */
    var isChoosingHome by mutableStateOf(false)
        private set

    fun chooseHome(choosing: Boolean) {
        problem = null
        isChoosingHome = choosing
    }

    fun keepOnPhone() {
        settings.setHome(Home.Phone)
        chooseHome(false)
        found = null
        look()
    }

    /**
     * Open one of the system's dialogs with [open]. Its answer has to come to one of the functions here that take one,
     * because until then the app is not locked for being in the background.
     *
     * Not while something is running. Its answer could not be acted on.
     */
    fun ask(open: () -> Unit) {
        if (work != null) return
        autoLock.goingOut()
        try {
            open()
        } catch (_: ActivityNotFoundException) {
            autoLock.cameBack()
            saving = null
            say("This phone has no app for choosing files.", isBad = true)
        }
    }

    /** Take over a folder for good. Without this the leave to use it ends with the app. */
    private fun take(uri: Uri): Home.Folder {
        app.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        return Home.Folder(uri.toString(), PickedFolder.nameOf(app, uri))
    }

    /** Use the vault in this folder, or make one there. */
    fun useFolder(uri: Uri?) {
        autoLock.cameBack()
        if (uri != null) run("Looking into the folder") { use(withContext(Dispatchers.IO) { take(uri) }) }
    }

    private suspend fun use(home: Home) {
        val status = repository.lookAt(home)
        settings.setHome(home)
        chooseHome(false)
        gone = null
        found = status
    }

    /** A page of Google's that is waiting to be shown. Its answer goes to [driveAnswered]. */
    var drivePage by mutableStateOf<IntentSender?>(null)
        private set

    val canUseDrive get() = repository.drive != null

    /** Ask Google for leave to use Drive, and use the vault there, or make one. Also when that leave has ended. */
    fun connectDrive() {
        val drive = repository.drive ?: return
        run("Asking Google") {
            val page = drive.ask()
            if (page == null) use(currentDrive()) else drivePage = page
        }
    }

    fun showing(page: IntentSender, open: (IntentSender) -> Unit) {
        drivePage = null
        ask { open(page) }
    }

    fun driveAnswered(answer: Intent?) {
        autoLock.cameBack()
        val drive = repository.drive ?: return
        run("Looking into Google Drive") {
            withContext(Dispatchers.IO) { drive.answered(answer) }
            use(currentDrive())
        }
    }

    /** The one in use, whose folder is known, or one that has yet to be looked for. */
    private fun currentDrive() = settings.home.value as? Home.Drive ?: Home.Drive(null)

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
        if (repository.unlockWithPhrase(words)) enter() else problem = explain(WrongPhraseException())
    }

    private suspend fun enter() {
        problem = null
        load("")
        hidden?.let { (vault, before) -> if (vault == settings.vaultId) notice = before }
        hidden = null
    }

    private fun forgetWhatWasOpen() {
        walk?.cancel()
        index = null
        isIndexOld = true
        isInPhotos = false
        chosen = emptyList()
        path = ""
        rows = emptyList()
        unreadable = emptyList()
        searched = null
        trash = null
        look(null)
        saving = null
        problem = null
        notice?.takeIf { !it.isAboutLock }?.let {
            hidden = settings.vaultId to it
            notice = null
        }
        // Whoever asked still waits for an answer, and finds out right after it that the vault is locked.
        clash?.answer?.invoke(Clash.SKIP, false)
        look()
    }

    // ── recovery phrase ──────────────────────────────────────────────────────

    fun phraseWrittenDown() = run("Saving") {
        val replaced = repository.phrase.value?.replaces == true
        repository.confirmPhrase()
        if (replaced) say("The new recovery phrase is set. The old one no longer opens this vault.")
    }

    /** [words] take the place of the current password when it was forgotten. */
    fun changePassword(current: String, words: String?, next: String, again: String, onDone: () -> Unit) {
        val wait = repository.throttle.remainingMs
        problem = when {
            // Nobody guesses a phrase, and it is what helps when the password does not come back to mind.
            words == null && wait > 0 -> "Too many wrong passwords. Wait ${(wait + 999) / 1000} s and try again."
            words == null && current.isEmpty() -> "Type the current password."
            next.length < MIN_PASSWORD -> "Use at least $MIN_PASSWORD characters."
            next != again -> "The two new passwords are not the same."
            else -> null
        }
        if (problem != null) return
        run("Changing the password") {
            try {
                if (words == null) repository.changePassword(current, next) else repository.resetPassword(words, next)
            } catch (error: WrongPasswordException) {
                problem = explain(error)
                return@run
            } catch (error: WrongPhraseException) {
                problem = explain(error)
                return@run
            }
            onDone()
            say("The password is changed. A key backup made before still opens with the old one, so make a new backup.")
        }
    }

    // ── restoring the manifest ───────────────────────────────────────────────

    /** A key backup that was picked: what it is called, what is in it, and what opens it. */
    class KeyBackup(val name: String, val text: String, val protection: VaultExporter.Protection)

    var isRestoring by mutableStateOf(false)
        private set

    fun restoring(on: Boolean) {
        problem = null
        isRestoring = on
        if (!on) keyBackup = null
    }

    var keyBackup by mutableStateOf<KeyBackup?>(null)
        private set

    fun pickedKeyBackup(uri: Uri?) {
        autoLock.cameBack()
        if (uri == null) return
        run("Reading the key backup") {
            keyBackup = withContext(Dispatchers.IO) {
                val file = IncomingFile.look(app, uri)
                if (file.size > LARGEST_KEY_BACKUP) throw ObscuraException("This file is not an Obscura key backup.")
                val text = file.open(app).use { String(it.readBytes()) }
                KeyBackup(file.name, text, VaultExporter.protectionOf(text))
            }
        }
    }

    /** Put the manifest from the key backup back and open the vault with it. */
    fun restoreVault(passphrase: String, password: String, words: String) {
        val backup = keyBackup ?: return
        run("Restoring") {
            if (!repository.restore(backup.text, passphrase, password, words)) {
                problem = if (words.isBlank()) "Wrong password. Nothing was changed." else "This phrase is not the one in the key backup. Nothing was changed."
                return@run
            }
            restoring(false)
            enter()
            say("The vault is restored. Its password and phrase are the ones from the day of the key backup.")
        }
    }

    // ── files ────────────────────────────────────────────────────────────────

    /** One line of the list, and where it is in the vault. */
    data class Row(val entry: ObscuraVault.Entry, val path: String) {
        val folder get() = path.substringBeforeLast('/', "")
        val kind = if (entry.isDirectory) Kind.FOLDER else Kind.of(entry.name)
    }

    var path by mutableStateOf("")
        private set
    var rows by mutableStateOf(emptyList<Row>())
        private set

    /** Entries of the open folder whose names could not be read, as they are called in storage. */
    var unreadable by mutableStateOf(emptyList<String>())
        private set

    /** What was searched for, or null while a folder is shown. */
    var searched by mutableStateOf<String?>(null)
        private set

    fun open(folder: String) = run("Opening the folder") { load(folder) }

    /** One step back: from what is chosen, from the page of photos, from what was found, and else out of the folder. */
    fun goUp() = when {
        chosen.isNotEmpty() -> chosen = emptyList()
        isInPhotos -> isInPhotos = false
        else -> open(if (searched != null) path else path.substringBeforeLast('/', ""))
    }

    val canGoUp get() = chosen.isNotEmpty() || isInPhotos || path.isNotEmpty() || searched != null

    /** Look again, also at what other devices have put into the folder. */
    fun refresh() {
        repository.refresh()
        isIndexOld = true
        open(path)
    }

    /** Read the open folder again without a word. If that fails, the next tap says why. */
    private suspend fun reload() {
        if (work == null && searched == null && repository.current() != null) quietly { load(path) }
    }

    private suspend fun load(folder: String) {
        val listing = repository.use { it.listDetailed(folder) }
        path = folder
        searched = null
        chosen = emptyList()
        rows = listing.entries.filter { folder.isNotEmpty() || it.name != ObscuraVault.INTERNAL_FOLDER }.map { Row(it, join(folder, it.name)) }.sortedWith(ORDER)
        unreadable = listing.unreadable
        // The files are on the screen. Now the photos, and how many files are in each folder.
        if (folder.isEmpty() || index != null || settings.home.value !is Home.Drive) lookThrough()
    }

    // ── the whole vault ──────────────────────────────────────────────────────

    /** The whole vault by name, or null until someone has walked through it. */
    var index by mutableStateOf<VaultIndex<Row>?>(null)
        private set

    private var isIndexOld = true
    private var indexedAt = 0L
    private var walk: Job? = null

    /**
     * Walk through the vault behind what is on the screen, after a change and after a minute, in which another device may
     * have put something into the folder.
     *
     * Nobody waits for this, and nobody hears when it fails: the photos and the numbers next to the folders stay as they
     * are, and whatever is wrong is said when someone does something. In Google Drive each folder is a request, so there
     * it is never done twice within a minute.
     */
    private fun lookThrough() {
        if (repository.current() == null) return
        val age = SystemClock.elapsedRealtime() - indexedAt
        if (index != null && age < MINUTE) {
            if (!isIndexOld) return
            if (settings.home.value is Home.Drive) {
                walk?.cancel()
                walk = scope.launch {
                    delay(MINUTE - age)
                    lookThrough()
                }
                return
            }
        }
        if (!isIndexOld && walk?.isActive == true) return
        walk?.cancel()
        isIndexOld = false
        walk = scope.launch {
            try {
                val fresh = repository.use { vault -> VaultIndex.read(vault, { ensureActive() }, ::Row) }
                indexedAt = SystemClock.elapsedRealtime()
                index = fresh
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                isIndexOld = true
            }
        }
    }

    /** The page with all photos by month. */
    var isInPhotos by mutableStateOf(false)
        private set

    fun openPhotos() {
        chosen = emptyList()
        isInPhotos = true
        lookThrough()
    }

    /** The picture of a photo for a place of this size in pixels, or null when there is none to be had. */
    suspend fun smallPicture(row: Row, width: Int, height: Int): Bitmap? {
        // Each would be a download of the whole photo. Whoever keeps the backup off the mobile network means this as well.
        val isCostly = settings.home.value is Home.Drive && settings.backup.value.wifiOnly && app.getSystemService(ConnectivityManager::class.java).isActiveNetworkMetered
        return if (isCostly) null else repository.thumbnails?.make(row.path, row.entry.size, row.entry.modified, width, height)
    }

    fun hidePhotos(hidden: Boolean) {
        chosen = emptyList()
        settings.setHidePhotos(hidden)
    }

    /** What was chosen with a long press, for an action on all of it. */
    var chosen by mutableStateOf(emptyList<Row>())
        private set

    /** Choose one more, or take it out again. */
    fun choose(row: Row) {
        chosen = if (chosen.any { it.path == row.path }) chosen.filter { it.path != row.path } else chosen + row
    }

    fun search(text: String) {
        val wanted = text.trim()
        if (wanted.isNotEmpty()) run("Searching", canStop = true) { find(wanted, it) }
    }

    private suspend fun find(wanted: String, work: Work) {
        val found = mutableListOf<Row>()
        repository.use { vault ->
            fun walk(folder: String) {
                work.next("${found.size} found")
                val entries = try {
                    vault.list(folder)
                } catch (_: IntegrityException) {
                    // One damaged folder does not end the search. Opening it says what is wrong with it.
                    return
                }
                for (entry in entries) {
                    if (folder.isEmpty() && entry.name == ObscuraVault.INTERNAL_FOLDER) continue
                    val row = Row(entry, join(folder, entry.name))
                    if (entry.name.contains(wanted, ignoreCase = true)) found += row
                    if (entry.isDirectory) walk(row.path)
                }
            }
            walk("")
        }
        searched = wanted
        chosen = emptyList()
        rows = found.sortedWith(ORDER)
        unreadable = emptyList()
    }

    /** Show what is there now: the same search again, or the open folder. */
    private suspend fun showAgain(work: Work) = searched?.let { find(it, work) } ?: load(path)

    // ── putting files in ─────────────────────────────────────────────────────

    /** What to do with a file whose name is taken. */
    enum class Clash { KEEP_BOTH, REPLACE, SKIP }

    /** The question about a taken name, while it is open. */
    class ClashQuestion(val name: String, val hasMore: Boolean, val answer: (Clash, forAll: Boolean) -> Unit)

    var clash by mutableStateOf<ClashQuestion?>(null)
        private set

    /** Encrypt files into the open folder. One that cannot be read does not stop the others. */
    fun addFiles(uris: List<Uri>) {
        autoLock.cameBack()
        if (uris.isEmpty()) return
        val folder = path
        run("Adding", canStop = true) { work ->
            var added = 0
            var forAll: Clash? = null
            val failures = mutableListOf<Failure>()
            for ((index, uri) in uris.withIndex()) {
                var name = "$uri"
                try {
                    val file = withContext(Dispatchers.IO) { IncomingFile.look(app, uri) }.also { name = it.name }
                    val target = join(folder, file.name)
                    val answer = if (!repository.use { it.exists(target) }) Clash.KEEP_BOTH else forAll ?: ask(file.name, uris.size - index > 1) { forAll = it }
                    if (answer == Clash.SKIP) continue
                    repository.use { vault -> add(vault, file, target, answer == Clash.REPLACE, work, "${index + 1} of ${files(uris.size)}") }
                    added++
                } catch (error: Exception) {
                    if (!isFileProblem(error)) throw error
                    failures += Failure(name, explain(error))
                }
            }
            isIndexOld = true
            load(folder)
            report(added, "added", failures)
        }
    }

    private fun add(vault: ObscuraVault, file: IncomingFile, target: String, replace: Boolean, work: Work, count: String) {
        val stored = file.open(app).use { source ->
            vault.writeFile(target, file.size, Metered(source) { done -> work.next(if (file.size > BIG) "$count, ${done * 100 / file.size} %" else count) }, IfExists.RENAME)
        }
        if (!replace) return
        // The new one is in the vault before the old one leaves its place. Stopped at any point, both are there.
        Trash.move(vault, target)
        vault.moveFile(stored, target)
    }

    private suspend fun ask(name: String, hasMore: Boolean, keep: (Clash) -> Unit): Clash = try {
        suspendCancellableCoroutine { waiting ->
            clash = ClashQuestion(name, hasMore) { answer, forAll ->
                if (forAll) keep(answer)
                clash = null
                waiting.resume(answer)
            }
        }
    } finally {
        clash = null
    }

    /** A problem with one file, after which the next one may still work. */
    private fun isFileProblem(error: Exception) =
        error !is CancellationException && error !is Stopped && error !is VaultLockedException && error !is StorageGoneException &&
            error !is ManifestMissingException && error !is SignInRequiredException

    // ── changing things ──────────────────────────────────────────────────────

    /** Give a folder or a file a name. [onProblem] gets what is wrong with it, and null once it is done. */
    fun newFolder(name: String, onDone: (problem: String?) -> Unit) = named(name, onDone) { vault ->
        if (rows.any { it.entry.isDirectory && it.entry.name == name }) throw AlreadyExistsException("There is already a folder called $name.")
        vault.mkdirp(join(path, name))
    }

    fun rename(row: Row, name: String, onDone: (problem: String?) -> Unit) {
        if (name == row.entry.name) return onDone(null)
        named(name, onDone) { vault ->
            if (row.entry.isDirectory) vault.renameFolder(row.path, join(row.folder, name)) else vault.moveFile(row.path, join(row.folder, name))
        }
    }

    private fun named(name: String, onDone: (String?) -> Unit, act: (ObscuraVault) -> Unit) {
        if ('/' in name) return onDone("A name cannot contain a slash.")
        run("Saving") { work ->
            try {
                repository.use(act)
            } catch (error: Exception) {
                val isAboutThis = isFileProblem(error)
                // Otherwise the dialog would only cover what is said about it.
                onDone(if (isAboutThis) explain(error) else null)
                if (!isAboutThis) throw error
                return@run
            }
            onDone(null)
            isIndexOld = true
            showAgain(work)
        }
    }

    fun delete(gone: List<Row>) = run("Deleting", canStop = true) { work ->
        val items = mutableListOf<TrashItem>()
        val failures = mutableListOf<Failure>()
        // Whatever ends this halfway, the photos that are in the trash by then are not shown any more.
        val moved = mutableListOf<String>()
        try {
            repository.use { vault ->
                for (row in gone) {
                    work.next(files(items.size))
                    try {
                        if (row.entry.isDirectory) {
                            val before = items.size
                            val result = Trash.moveFolder(vault, row.path) { count -> work.next(files(before + count)) }
                            items += result.items
                            failures += result.failures
                        } else {
                            items += Trash.move(vault, row.path)
                        }
                        moved += row.path
                    } catch (error: Exception) {
                        if (gone.size == 1 || !isFileProblem(error)) throw error
                        failures += Failure(row.path, explain(error))
                    }
                }
            }
        } finally {
            index = index?.without(moved)
            isIndexOld = true
        }
        showAgain(work)
        trash = null
        report(items.size, "moved to the trash", failures, "Undo".takeIf { items.isNotEmpty() }) { restore(items) }
    }

    // ── trash ────────────────────────────────────────────────────────────────

    /** What is in the trash, or null until someone has looked. */
    var trash by mutableStateOf<List<TrashItem>?>(null)
        private set

    private suspend fun loadTrash() {
        trash = repository.use { Trash.list(it) }
    }

    fun openTrash() = run("Opening the trash") { loadTrash() }

    fun restore(items: List<TrashItem>) = run("Restoring", canStop = true) { work ->
        val failures = eachItem(items, work) { vault, item -> Trash.restore(vault, item.id) }
        isIndexOld = true
        loadTrash()
        showAgain(work)
        report(items.size - failures.size, "restored", failures)
    }

    /** Delete for good. The question was asked before. */
    fun purge(items: List<TrashItem>) = run("Deleting for good", canStop = true) { work ->
        val failures = eachItem(items, work) { vault, item -> Trash.purge(vault, item.id) }
        loadTrash()
        report(items.size - failures.size, "deleted for good", failures)
    }

    private suspend fun eachItem(items: List<TrashItem>, work: Work, act: (ObscuraVault, TrashItem) -> Unit): List<Failure> = repository.use { vault ->
        items.withIndex().mapNotNull { (index, item) ->
            work.next("${index + 1} of ${items.size}")
            try {
                act(vault, item)
                null
            } catch (error: Exception) {
                if (!isFileProblem(error)) throw error
                Failure(item.originalPath ?: item.id, explain(error))
            }
        }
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
        class Copy(val row: Row) : Saving {
            override val name = row.entry.name
        }
        class KeyBackup(val seal: Seal) : Saving {
            override val name = "obscura-key-backup.json"
        }
    }

    private var saving: Saving? = null

    /** Remember what is about to be saved, and [ask] where. */
    fun askWhereToSave(what: Saving, open: () -> Unit) {
        if (work != null) return
        saving = what
        ask(open)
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
            say("Nothing was saved, because the vault was locked in the meantime. Unlock it and try again.", isBad = true, isAboutLock = true)
            return
        }
        val home = settings.home.value
        if (home is Home.Folder && PickedFolder.contains(home.tree.toUri(), uri)) {
            discard(uri)
            say("That is inside the vault's own folder. What is saved there is not encrypted, and it goes wherever the vault goes. Choose another place.", isBad = true)
            return
        }
        run("Saving", canStop = what !is Saving.KeyBackup) { work ->
            when (what) {
                is Saving.Copy -> {
                    val size = what.row.entry.size ?: 0
                    write(uri) { out ->
                        repository.use { vault -> vault.readTo(what.row.path, Metered(out) { done -> work.next(if (size > BIG) "${done * 100 / size} %" else "") }) }
                    }
                    say("Saved. This copy is not encrypted.")
                }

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
    private fun report(done: Int, verb: String, failures: List<Failure>, action: String? = null, act: () -> Unit = {}) {
        val lines = mutableListOf("${files(done)} $verb.")
        if (failures.isNotEmpty()) {
            lines[0] += " ${failures.size} not $verb:"
            failures.take(5).mapTo(lines) { "${it.path.substringAfterLast('/')}: ${it.reason}" }
            if (failures.size > 5) lines += "and ${failures.size - 5} more."
        }
        say(lines.joinToString("\n"), isBad = failures.isNotEmpty(), action, act = act)
    }

    // ── looking at a file ────────────────────────────────────────────────────

    /** The picture or video on the screen. */
    var viewed by mutableStateOf<Row?>(null)
        private set

    /** What lies to the left and right of it: the others of the list it was opened from. */
    var viewedAmong = emptyList<Row>()
        private set

    fun look(row: Row?, among: List<Row> = emptyList()) {
        viewedAmong = among
        viewed = row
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

        /** From here on a file takes long enough to say how far it is. */
        private const val BIG = 20_000_000L
        private const val LARGEST_KEY_BACKUP = 10_000_000L
        private const val MINUTE = 60_000L

        /** Folders first, then by name, 2 before 10, capitals or not. */
        private val ORDER = compareBy<Row> { !it.entry.isDirectory }.thenBy(NaturalOrder) { it.entry.name }.thenBy { it.path }

        fun files(count: Int): String = if (count == 1) "1 file" else "$count files"

        private fun join(folder: String, name: String) = if (folder.isEmpty()) name else "$folder/$name"
    }
}
