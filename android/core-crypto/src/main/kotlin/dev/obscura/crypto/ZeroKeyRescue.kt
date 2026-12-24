package dev.obscura.crypto

import java.io.OutputStream
import java.security.MessageDigest

/**
 * Finds photos that version 0.5 stored under a key of zeros, and stores them properly.
 *
 * That version overwrote the key when the vault was locked and went on with the backup. Everything after that moment
 * was encrypted under zeros: anyone with the folder can read it, and it is missing from the vault, where the app
 * counted it as done. All of it hangs from the folder that zeros derive for the top of the vault, so one listing tells
 * whether there is any.
 *
 * That version kept the vault inside the app and nowhere else. Zeros are a key that everybody has, so what is found under
 * them in a folder or in a cloud may come from anyone who can write there. It is left alone.
 */
object ZeroKeyRescue {
    /** Where the rescued files go. Not to their old places: there may be a proper copy by now. */
    const val FOLDER = "Recovered"

    data class Result(val rescued: Int, val failures: List<Failure>)

    /**
     * Move everything stored under zeros into [FOLDER] of [vault].
     *
     * An object goes only after its new copy has been read back and compared, so this can be interrupted at any point
     * and picks up at the next unlock.
     */
    fun run(vault: ObscuraVault, onProgress: (Int) -> Unit = {}): Result {
        if (!vault.backend.isPrivate) return Result(0, emptyList())
        val lost = underZeros(vault)
        val top = lost.folderPrefix(ObscuraVault.ROOT_DIR_ID)
        if (vault.backend.list(top).isEmpty()) return Result(0, emptyList())

        var rescued = 0
        val failures = mutableListOf<Failure>()
        fun attempt(path: String, act: () -> Unit) = try {
            act()
        } catch (error: Exception) {
            if (!Trash.isFileProblem(error)) throw error
            failures += Failure(path, error.message ?: "could not be read")
        }

        fun walk(folder: String) {
            val prefix = if (folder.isEmpty()) "" else "$folder/"
            val listing = lost.listDetailed(folder)
            listing.unreadable.forEach { failures += Failure(prefix + it, "Its name could not be read.") }
            for (entry in listing.entries) {
                val path = prefix + entry.name
                attempt(path) {
                    if (entry.isDirectory) {
                        walk(path)
                        lost.removeEmptyFolder(path)
                    } else {
                        rescue(lost, vault, path)
                        onProgress(++rescued)
                    }
                }
            }
        }
        walk("")

        val marker = "$top.dir"
        if (vault.backend.list(top) == listOf(marker)) vault.backend.delete(marker)
        return Result(rescued, failures)
    }

    private fun underZeros(vault: ObscuraVault) = ObscuraVault.attach(vault.manifest, ObscuraCrypto.MasterKey.ofZeros(), vault.backend)

    /** The objects that are still under zeros because they could not be rescued. */
    internal fun leftIn(vault: ObscuraVault): Set<String> {
        val lost = underZeros(vault)
        val left = mutableSetOf<String>()
        fun walk(folder: String) {
            left += lost.objectsIn(folder)
            for (entry in lost.listDetailed(folder).entries) {
                try {
                    if (entry.isDirectory) walk(if (folder.isEmpty()) entry.name else "$folder/${entry.name}")
                } catch (_: IntegrityException) {
                    // A damaged folder does not tell what is in it.
                }
            }
        }
        walk("")
        return left
    }

    private fun rescue(lost: ObscuraVault, vault: ObscuraVault, path: String) {
        val content = digest(lost, path)
        val target = "$FOLDER/$path"
        // There already, when the last attempt ended between the copy and the removal.
        val stored = if (vault.exists(target) && digest(vault, target).contentEquals(content)) {
            target
        } else {
            val file = lost.openFile(path)
            vault.writeFile(target, file.size, file.stream(), IfExists.RENAME)
        }
        if (!digest(vault, stored).contentEquals(content)) throw IntegrityException("The new copy is not the same as the old one.")
        lost.deletePermanently(path)
    }

    private fun digest(vault: ObscuraVault, path: String): ByteArray {
        val digest = MessageDigest.getInstance("SHA-256")
        vault.readTo(path, object : OutputStream() {
            override fun write(b: Int) = digest.update(b.toByte())
            override fun write(b: ByteArray, off: Int, len: Int) = digest.update(b, off, len)
        })
        return digest.digest()
    }
}
