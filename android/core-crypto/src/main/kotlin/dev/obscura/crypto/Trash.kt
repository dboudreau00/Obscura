package dev.obscura.crypto

import dev.obscura.crypto.ObscuraJson.array
import dev.obscura.crypto.ObscuraJson.string
import java.io.IOException
import java.time.Instant

/** A file in the trash. Path and date are null when nothing recorded where it came from. */
data class TrashItem(val id: String, val originalPath: String?, val size: Long, val deletedAt: Instant?)

/** Something that could not be done, and why. The rest went on. */
data class Failure(val path: String, val reason: String)

/**
 * Trash: a delete you can take back (spec section 7.6).
 *
 * In a vault that nobody else can read, a mistaken delete has no support ticket behind it. So deleting moves the
 * file to `.obscura/trash/<id>` and records where it was in `<id>.json` next to it. Nothing in here expires on a
 * timer the user did not set.
 *
 * One record per item. Versions before 0.6 kept a single shared `index.json`, and two deletes at once lost entries
 * from it. It is still read, and never written.
 */
object Trash {
    private const val FOLDER = "${ObscuraVault.INTERNAL_FOLDER}/trash"
    private const val RECORD_SUFFIX = ".json"
    private const val OLD_INDEX = "index.json"

    /** Where an item goes when nothing says where it came from. */
    private const val RECOVERED_FOLDER = "Recovered"

    private fun fileOf(id: String) = "$FOLDER/$id"

    private fun recordOf(id: String) = "$FOLDER/$id$RECORD_SUFFIX"

    /**
     * Move a file to the trash. Returns the item, so that the app can offer to undo it.
     *
     * The record is written first. Interrupted after that, the file is still in its place and the record is ignored.
     * In the other order the file would be in the trash with its name lost.
     */
    fun move(vault: ObscuraVault, path: String): TrashItem {
        val segments = ObscuraVault.splitPath(path)
        if (segments.firstOrNull() == ObscuraVault.INTERNAL_FOLDER) {
            throw ObscuraException("${ObscuraVault.INTERNAL_FOLDER} is used by Obscura itself and stays where it is.")
        }

        val deletedAt = Instant.now()
        val item = TrashItem(
            id = "trs_${ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(12))}",
            originalPath = segments.joinToString("/"),
            size = vault.apparentSizeOf(path),
            deletedAt = deletedAt,
        )
        val record = ObscuraJson.write(
            mapOf(
                "version" to 1,
                "id" to item.id,
                "originalPath" to item.originalPath,
                "size" to item.size,
                "deletedAt" to ObscuraVault.timestamp(deletedAt),
            ),
        )
        vault.writeFile(recordOf(item.id), record.toByteArray(Charsets.UTF_8))
        try {
            vault.moveFile(path, fileOf(item.id))
        } catch (error: Exception) {
            tryRemoveRecord(vault, item.id)
            throw error
        }
        return item
    }

    /**
     * What is in the trash, newest first.
     *
     * An item is there when its file is. A record without a file is ignored: it belongs to a delete that did not
     * finish. A file without a usable record is listed all the same, because its bytes are intact. Not being able to
     * read the folder or a record is an error. It must not look like an empty trash.
     */
    fun list(vault: ObscuraVault): List<TrashItem> {
        val files = try {
            vault.list(FOLDER).filter { !it.isDirectory }
        } catch (_: NotFoundException) {
            return emptyList()
        }
        val names = files.mapTo(HashSet()) { it.name }
        val old = if (OLD_INDEX in names) readOldIndex(vault) else emptyMap()
        return files
            .filter { !it.name.endsWith(RECORD_SUFFIX) }
            .map { file ->
                (if (file.name + RECORD_SUFFIX in names) readRecord(vault, file.name) else null)
                    ?: old[file.name]
                    ?: TrashItem(file.name, null, file.size ?: 0, null)
            }
            .sortedWith(compareByDescending<TrashItem> { it.deletedAt ?: Instant.MIN }.thenBy { it.id })
    }

    /** Put a file back where it was. Returns the path used: when that place is taken by now, the next free name. */
    fun restore(vault: ObscuraVault, id: String): String {
        if (!vault.exists(fileOf(id))) throw NotFoundException("This file is not in the trash any more.")
        val origin = (readRecord(vault, id) ?: readOldIndex(vault)[id])?.originalPath
        val path = vault.moveFile(fileOf(id), destination(id, origin), IfExists.RENAME)
        tryRemoveRecord(vault, id)
        return path
    }

    /** Destroy one item for good. The record goes last, so a file that will not go keeps its name. */
    fun purge(vault: ObscuraVault, id: String) {
        vault.deletePermanently(fileOf(id))
        tryRemoveRecord(vault, id)
    }

    /** Destroy everything in the trash. What cannot be deleted stays listed, and is returned. */
    fun empty(vault: ObscuraVault): List<Failure> = list(vault).mapNotNull { item ->
        try {
            purge(vault, item.id)
            null
        } catch (error: Exception) {
            if (!isFileProblem(error)) throw error
            Failure(item.originalPath ?: item.id, error.message ?: "could not be deleted")
        }
    }

    data class FolderResult(val items: List<TrashItem>, val failures: List<Failure>)

    /**
     * Delete a folder: move every file in it to the trash, then remove the folders.
     *
     * A folder stays while anything is left in it, including an entry whose name cannot be read. Removing it would
     * put that entry out of reach for good.
     */
    fun moveFolder(vault: ObscuraVault, path: String, onProgress: (Int) -> Unit = {}): FolderResult {
        val items = ArrayList<TrashItem>()
        val failures = ArrayList<Failure>()

        fun walk(folder: String, top: Boolean) {
            val before = failures.size
            val listing = try {
                vault.listDetailed(folder)
            } catch (error: Exception) {
                if (top || !isFileProblem(error)) throw error
                failures += Failure("$folder/", error.message ?: "could not be opened")
                return
            }
            listing.unreadable.forEach { failures += Failure("$folder/$it", "Its name could not be read.") }
            for (entry in listing.entries) {
                val child = "$folder/${entry.name}"
                if (entry.isDirectory) {
                    walk(child, top = false)
                    continue
                }
                try {
                    items += move(vault, child)
                    onProgress(items.size)
                } catch (error: Exception) {
                    if (!isFileProblem(error)) throw error
                    failures += Failure(child, error.message ?: "could not be moved")
                }
            }
            if (failures.size == before && !vault.removeEmptyFolder(folder)) {
                failures += Failure("$folder/", "Something was added to this folder while it was being deleted.")
            }
        }

        walk(ObscuraVault.splitPath(path).joinToString("/"), top = true)
        return FolderResult(items, failures)
    }

    /**
     * A problem with this one file, after which the next one may still work. A locked vault, a missing folder and a
     * permission that has ended are not: every file after that would fail the same way.
     */
    internal fun isFileProblem(error: Exception): Boolean = when (error) {
        is VaultLockedException, is StorageGoneException, is ManifestMissingException, is SignInRequiredException -> false
        is ObscuraException, is IOException -> true
        else -> false
    }

    /**
     * The path a record names, unless it is not one a user's file can have. The record is authenticated, which proves
     * that someone with the key wrote it and not that this code did.
     */
    private fun destination(id: String, originalPath: String?): String {
        val segments = ObscuraVault.splitPath(originalPath.orEmpty())
        val usable = segments.isNotEmpty() && segments[0] != ObscuraVault.INTERNAL_FOLDER &&
            segments.none { it == "." || it == ".." || '\\' in it || '\u0000' in it }
        return if (usable) segments.joinToString("/") else "$RECOVERED_FOLDER/$id"
    }

    private fun tryRemoveRecord(vault: ObscuraVault, id: String) {
        try {
            vault.deletePermanently(recordOf(id))
        } catch (_: ObscuraException) {
            // A record without its file is ignored, so a leftover one does no harm.
        } catch (_: IOException) {
        }
    }

    private fun readRecord(vault: ObscuraVault, id: String): TrashItem? = parse(vault, recordOf(id))?.let { toItem(id, it) }

    private fun readOldIndex(vault: ObscuraVault): Map<String, TrashItem> {
        val entries = parse(vault, "$FOLDER/$OLD_INDEX")?.array("entries").orEmpty()
        return entries.mapNotNull { entry ->
            @Suppress("UNCHECKED_CAST")
            val fields = entry as? Map<String, Any?>
            fields?.string("id")?.let { it to toItem(it, fields) }
        }.toMap()
    }

    /** The JSON object in a file of the trash. Null when it is damaged, or another device removed it since the listing. */
    private fun parse(vault: ObscuraVault, path: String): Map<String, Any?>? = try {
        ObscuraJson.parseObject(String(vault.readFile(path), Charsets.UTF_8))
    } catch (_: ObscuraJson.JsonException) {
        null
    } catch (error: ObscuraException) {
        if (error is IntegrityException || error is FormatException || error is NotFoundException) null else throw error
    }

    private fun toItem(id: String, json: Map<String, Any?>) = TrashItem(
        id = id,
        originalPath = json.string("originalPath"),
        size = (json["size"] as? Number)?.toLong()?.coerceAtLeast(0) ?: 0,
        deletedAt = runCatching { Instant.parse(json.string("deletedAt")) }.getOrNull(),
    )
}
