package dev.obscura.app.sync

import android.annotation.SuppressLint
import android.content.Context
import dev.obscura.app.explain
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.media.PhoneMedia
import dev.obscura.app.quietly
import dev.obscura.app.vault.VaultRepository
import dev.obscura.crypto.CameraRoll
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** What the backup screen shows. */
data class BackupState(
    /** A run is under way: how many of how many. */
    val running: Pair<Int, Int>? = null,
    /** On the phone and not in the vault. */
    val waiting: Int = 0,
    val stored: Int = 0,
    /** Names and reasons of what could not be stored. Also counted in [waiting], because it is tried again. */
    val failed: List<Pair<String, String>> = emptyList(),
    /** Stored without the place they were taken. */
    val withoutLocation: Int = 0,
    /** Epoch milliseconds of the last run that got through, or 0. */
    val lastRunAt: Long = 0,
    /** Why the last run could not go on. */
    val problem: String? = null,
)

/** The camera-roll backup of this phone: counting what is waiting, and storing it while the vault is open. */
class CameraBackup private constructor(private val context: Context, private val repository: VaultRepository) {
    private val ledgers = BackupLedgerDb(context)
    private val turn = Mutex()

    @Volatile
    private var isWanted = false

    private val _state = MutableStateFlow(BackupState(lastRunAt = repository.settings.lastBackupAt))
    val state: StateFlow<BackupState> = _state

    /**
     * Count again. Needs no key: which photos are stored is noted outside the vault.
     *
     * Not while a run is under way, which keeps the numbers up to date by itself.
     */
    suspend fun count() {
        if (turn.isLocked) return
        withContext(Dispatchers.IO) { publish(PhoneMedia(context)) }
    }

    private fun publish(media: PhoneMedia) {
        val settings = repository.settings
        val items = if (MediaPermissions.level(context) == MediaPermissions.Level.None) emptyList() else media.items(settings.backup.value.includeVideo)
        val ledger = settings.vaultId?.let(ledgers::of)
        val stored = ledger?.stored().orEmpty()
        val failed = ledger?.failed().orEmpty()
        val open = items.filter { it.key !in stored }
        _state.update { state ->
            state.copy(
                waiting = if (ledger == null) items.size else CameraRoll.pending(items, ledger).size,
                stored = stored.size,
                failed = open.mapNotNull { item -> failed[item.key]?.let { item.name to it.reason } },
                withoutLocation = ledger?.withoutLocation()?.size ?: 0,
                lastRunAt = settings.lastBackupAt,
            )
        }
    }

    /**
     * Store everything that is waiting, one run at a time.
     *
     * Looks again at the end, because a photo taken during a long run has rung a bell that nobody was free to hear.
     */
    suspend fun run(isStopped: () -> Boolean, onProgress: (Int, Int) -> Unit): CameraRoll.End = turn.withLock {
        // What other devices have put into the folder since the last run counts too.
        repository.refresh()
        withContext(Dispatchers.IO) {
            val media = PhoneMedia(context)
            _state.update { it.copy(problem = null) }
            try {
                var tried = emptySet<String>()
                while (true) {
                    val vault = repository.current() ?: return@withContext CameraRoll.End.Locked
                    val ledger = ledgers.of(vault.vaultId)
                    val items = media.items(repository.settings.backup.value.includeVideo)
                    val todo = CameraRoll.pending(items, ledger).map { it.key }.toSet()
                    if ((todo - tried).isEmpty()) break
                    tried = tried + todo
                    val end = CameraRoll.run(
                        items, media, ledger, { repository.current()?.takeIf { it.vaultId == vault.vaultId } }, { isWanted || isStopped() },
                        onProgress = { done, total ->
                            _state.update { it.copy(running = done to total, waiting = total - done, stored = ledger.count()) }
                            onProgress(done, total)
                        },
                    )
                    if (end is CameraRoll.End.Storage) _state.update { it.copy(problem = explain(end.problem)) }
                    if (end != CameraRoll.End.Done) return@withContext end
                }
                repository.settings.lastBackupAt = System.currentTimeMillis()
                CameraRoll.End.Done
            } finally {
                _state.update { it.copy(running = null) }
                // Leave to see the photos can be taken back at any time, and then there is nothing to count.
                quietly { publish(media) }
            }
        }
    }

    /** Do something with the vault that no backup may get between. A run that is under way ends first, and comes back later. */
    suspend fun <T> meanwhile(act: suspend () -> T): T {
        isWanted = true
        try {
            return turn.withLock {
                isWanted = false
                act()
            }
        } finally {
            isWanted = false
        }
    }

    /** Store once more what was stored without its location. Adds copies and replaces none. */
    suspend fun repeatWithLocations() {
        withContext(Dispatchers.IO) { repository.settings.vaultId?.let(ledgers::of)?.repeatWithoutLocation() }
        count()
    }

    companion object {
        // It holds the application's context, which lives as long as this does.
        @SuppressLint("StaticFieldLeak")
        @Volatile
        private var instance: CameraBackup? = null

        fun get(context: Context): CameraBackup =
            instance ?: synchronized(this) {
                instance ?: CameraBackup(context.applicationContext, VaultRepository.get(context)).also { instance = it }
            }
    }
}
