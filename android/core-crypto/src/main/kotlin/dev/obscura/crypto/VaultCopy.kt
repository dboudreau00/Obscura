package dev.obscura.crypto

import java.io.InputStream

/**
 * Copies a vault to another place, as it is. Nothing is decrypted on the way and no key is needed.
 *
 * The manifest goes last. Until it is there nobody can take the copy for a vault, whatever happens in between, and a
 * second attempt goes on where the first one ended.
 */
object VaultCopy {

    /**
     * Move an open vault out of the app's own storage to [to], where others may be able to look and to write.
     *
     * What version 0.5 left under zeros is rescued first, because nobody looks for it in the new place. What cannot be
     * rescued does not go along: everybody has that key. It stays behind, and never stands in the way of the move.
     *
     * Returns the vault in its new place with a key of its own, or null when [isStopped] ended it. The old one stays open.
     */
    fun move(
        open: ObscuraVault,
        to: StorageBackend,
        isStopped: () -> Boolean = { false },
        onRescued: (ZeroKeyRescue.Result) -> Unit = {},
        onProgress: (done: Long, total: Long) -> Unit = { _, _ -> },
    ): ObscuraVault? {
        try {
            onRescued(ZeroKeyRescue.run(open))
        } catch (error: Exception) {
            if (error is VaultLockedException) throw error
        }
        return if (run(open.backend, to, isStopped, leaveOut = ZeroKeyRescue.leftIn(open), onProgress = onProgress)) open.at(to) else null
    }

    /**
     * Copy everything from [from] to [to], and make sure that it arrived. Fails without touching anything when [to] holds
     * something else. Nothing may write to [from] meanwhile.
     *
     * [onProgress] gets bytes. True when it is complete, false when [isStopped] ended it.
     */
    fun run(
        from: StorageBackend,
        to: StorageBackend,
        isStopped: () -> Boolean = { false },
        leaveOut: Set<String> = emptySet(),
        onProgress: (done: Long, total: Long) -> Unit = { _, _ -> },
    ): Boolean {
        val manifest = from.get(VaultManifest.MANIFEST_PATH)
        if (to.stat(VaultManifest.MANIFEST_PATH) != null && !to.get(VaultManifest.MANIFEST_PATH).contentEquals(manifest)) {
            throw VaultExistsException("There is a vault in that folder already. Choose an empty folder.")
        }
        val wanted = from.listObjects(OBJECTS).filter { it.path !in leaveOut }.associate { it.path to it.size }
        val there = to.listObjects(OBJECTS).associate { it.path to it.size }
        if (!wanted.keys.containsAll(there.keys)) {
            throw VaultExistsException("There are encrypted files of another vault in that folder. Choose an empty folder.")
        }

        val total = wanted.values.sum()
        var done = 0L
        for ((path, size) in wanted) {
            if (isStopped()) return false
            // The same name and size are not enough. A file that was replaced since the last attempt has both.
            if (there[path] != size || !isSame(from, to, path)) from.open(path).use { to.put(path, it, size) }
            done += size
            onProgress(done, total)
        }

        val arrived = to.listObjects(OBJECTS).associate { it.path to it.size }
        if (arrived != wanted) throw StorageException("Not everything arrived in the new folder. The vault is still in its old place. Try again.")
        to.put(VaultManifest.MANIFEST_PATH, manifest)
        return true
    }

    private fun isSame(from: StorageBackend, to: StorageBackend, path: String): Boolean = from.open(path).use { a ->
        to.open(path).use { b -> sameContent(a, b) }
    }

    /** The vault's own objects. The picked folder may hold other things that are none of its business. */
    private const val OBJECTS = "d/"
}

/** Whether two streams give the same bytes to their end. */
internal fun sameContent(a: InputStream, b: InputStream): Boolean {
    val (left, right) = ByteArray(1 shl 16) to ByteArray(1 shl 16)
    while (true) {
        val length = a.readFully(left)
        if (b.readFully(right) != length || !left.contentEquals(right)) return false
        if (length < left.size) return true
    }
}
