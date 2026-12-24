package dev.obscura.crypto

import dev.obscura.crypto.ObscuraJson.array
import dev.obscura.crypto.ObscuraJson.obj
import dev.obscura.crypto.ObscuraJson.string
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.NoRouteToHostException
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Google will not take the access token, and a fresh one did not help. The user has to allow access again. */
class SignInRequiredException : ObscuraException("Google Drive needs your permission again. Reconnect the account and try again.")

/**
 * Google Drive backend — the Kotlin counterpart of `packages/crypto-core/src/backends/drive.ts`.
 *
 * Scope: `drive.file` **only**. It is non-restricted (no annual CASA assessment) and covers files
 * this app creates plus files the user hands it via the Picker. Never widen it.
 *
 * `HttpURLConnection` rather than the Google API client: the surface needed here is about ten
 * endpoints, and the official client drags in a large dependency tree for no benefit.
 *
 * **Blocking, and living in `:core-crypto`.** Nothing here is Android-specific: it is `java.net` and string
 * handling. Written blocking, it runs against a real HTTP server in the test suite, and `:app` wraps calls
 * in `withContext(Dispatchers.IO)`, where threading policy belongs.
 *
 * What it takes for granted about Drive, from Google's guides as of December 2026 (handle-errors, manage-uploads,
 * files.list):
 *  - Rate limits (403 or 429) and 5xx answers are normal and pass. Wait, longer each time, and ask again.
 *  - A create that got no answer may have worked. With an id made in advance a repeat is safe: 409 means it is there.
 *  - Drive allows two files of one name in one folder and promises no order. The oldest one wins, on every device.
 *  - A file that was just created may be missing from the next listing.
 *
 * None of this has talked to Google. It is tested against a server that behaves as those guides say.
 *
 * @param accessToken called for every request, on whatever thread that is. The argument is null, or the token that
 * Google has just refused, which must not be handed out again.
 * @param knownRootId the root folder's id from an earlier session, so that a second folder of the same name that
 * turns up later is never mistaken for this vault.
 */
class DriveBackend(
    private val accessToken: (refused: String?) -> String,
    private val rootFolderName: String = "Obscura",
    private val files: String = "https://www.googleapis.com/drive/v3/files",
    private val upload: String = "https://www.googleapis.com/upload/drive/v3/files",
    knownRootId: String? = null,
    private val sleep: (Long) -> Unit = Thread::sleep,
) : RevisionCapableBackend {

    override val kind = "googleDrive"

    /** The root folder's id, once it has been needed. Not a secret, and worth keeping for `knownRootId`. */
    @Volatile
    var rootFolderId: String? = null
        private set

    private val expectedRootId = knownRootId
    private val folderIds = ConcurrentHashMap<String, String>()
    private val folderLock = ReentrantLock()

    /** What this session created and a listing may not show yet, and what it deleted and a listing may still show. */
    private val created = ConcurrentHashMap<String, Child>()
    private val deleted: MutableSet<String> = ConcurrentHashMap.newKeySet()

    private val spareIds = ArrayDeque<String>()

    private data class Child(val id: String, val name: String, val mimeType: String?, val size: Long?, val createdTime: String, val modified: Long?) {
        val isFolder get() = mimeType == FOLDER_MIME
    }

    private companion object {
        const val FOLDER_MIME = "application/vnd.google-apps.folder"
        const val BLOB_MIME = "application/octet-stream"
        const val JSON_MIME = "application/json; charset=UTF-8"

        /** Google's own limit for sending metadata and content in one request. */
        const val MULTIPART_LIMIT = 5L * 1024 * 1024

        /**
         * One piece of a resumable upload, and one window of a streamed download. Uploads need a multiple of 256 KiB.
         * It is held in memory, and it is what a dropped connection costs.
         */
        const val PIECE = 4 * 1024 * 1024

        const val CHILD_FIELDS = "id,name,mimeType,size,createdTime,modifiedTime"

        const val MAX_ATTEMPTS = 6
        const val MAX_ATTEMPTS_OFFLINE = 3
        const val MAX_WAIT_MS = 32_000L

        val RATE_LIMITS = setOf("rateLimitExceeded", "userRateLimitExceeded")
    }

    // ── HTTP ─────────────────────────────────────────────────────────────────

    private class Reply(val code: Int, val body: ByteArray, private val header: (String) -> String?) {
        fun header(name: String): String? = header.invoke(name)
        fun json(): Map<String, Any?> = try {
            ObscuraJson.parseObject(String(body, Charsets.UTF_8))
        } catch (_: ObscuraJson.JsonException) {
            throw StorageException("Google Drive sent an answer that could not be read. Try again.")
        }

        /** The `reason` codes of an error answer, which say more than its status. */
        val reasons: List<String> by lazy {
            runCatching {
                val error = ObscuraJson.parseObject(String(body, Charsets.UTF_8)).obj("error")
                error?.array("errors").orEmpty().mapNotNull { (it as? Map<*, *>)?.get("reason") as? String }
            }.getOrDefault(emptyList())
        }

        val isPassing: Boolean get() = code == 429 || code in 500..599 || (code == 403 && reasons.any { it in RATE_LIMITS })
    }

    /** One request, one answer. Nothing is retried here and no status is an error. */
    private fun exchange(
        url: String, method: String, headers: Map<String, String>, token: String?, body: ByteArray?, from: Int, length: Int,
    ): Reply {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            // HttpURLConnection has no PATCH. Google honours the override header.
            requestMethod = if (method == "PATCH") "POST" else method
            if (method == "PATCH") setRequestProperty("X-HTTP-Method-Override", "PATCH")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            headers.forEach { (key, value) -> setRequestProperty(key, value) }
            connectTimeout = 30_000
            readTimeout = 60_000
            // Never for an upload: 308 is Google's "send me more", and following it as a redirect loses that.
            instanceFollowRedirects = method == "GET"
            if (body != null) {
                doOutput = true
                setFixedLengthStreamingMode(length)
            }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body, from, length) }
            val code = connection.responseCode
            val stream = if (code >= 400) connection.errorStream else connection.inputStream
            return Reply(code, stream?.use { it.readBytes() } ?: ByteArray(0), connection::getHeaderField)
        } finally {
            connection.disconnect()
        }
    }

    /**
     * A connection that broke is worth half a minute. Where there was none to begin with, as on a plane, that changes
     * nothing, and someone is looking at the screen.
     */
    private fun attemptsAfter(error: IOException): Int =
        if (error is UnknownHostException || error is ConnectException || error is NoRouteToHostException) MAX_ATTEMPTS_OFFLINE else MAX_ATTEMPTS

    /**
     * Wait before attempt [attempt] + 1: one second, then twice as long each time, never exactly the same, up to half a
     * minute. A `Retry-After` from Google counts for more.
     */
    private fun waitAfter(attempt: Int, reply: Reply?) {
        val asked = reply?.header("Retry-After")?.trim()?.toLongOrNull()?.times(1000)
        val backoff = minOf(MAX_WAIT_MS, 1000L shl (attempt - 1)) + ThreadLocalRandom.current().nextLong(1000)
        sleep(if (asked != null) minOf(asked, 2 * MAX_WAIT_MS) else backoff)
    }

    /**
     * Send a request until it has an answer that means something.
     *
     * Every request made through here is safe to repeat. A create carries an id made in advance, and everything else
     * leaves the same state however often it runs.
     */
    private fun request(
        url: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        accept: (code: Int) -> Boolean = { it in 200..299 },
    ): Reply {
        var token = accessToken(null)
        var refreshed = false
        var attempt = 1
        while (true) {
            val reply = try {
                exchange(url, method, headers, token, body, 0, body?.size ?: 0)
            } catch (error: IOException) {
                if (attempt == attemptsAfter(error)) {
                    throw StorageException("Google Drive cannot be reached. Check the connection and try again.", error)
                }
                waitAfter(attempt++, null)
                continue
            }
            when {
                accept(reply.code) -> return reply
                reply.code == 401 && !refreshed -> {
                    refreshed = true
                    token = accessToken(token)
                }
                reply.isPassing && attempt < MAX_ATTEMPTS -> waitAfter(attempt++, reply)
                else -> throw failure(reply)
            }
        }
    }

    private fun failure(reply: Reply): ObscuraException = when {
        reply.code == 401 -> SignInRequiredException()
        reply.code == 404 -> NotFoundException("This is not in Google Drive any more.")
        "storageQuotaExceeded" in reply.reasons -> StorageException("Your Google Drive is full. Free up space and try again.")
        "dailyLimitExceeded" in reply.reasons ->
            StorageException("Google's daily limit for this app is used up. Try again tomorrow.")
        reply.isPassing -> StorageException("Google Drive is busy and did not answer in time. Try again in a few minutes.")
        reply.code == 403 -> StorageException(
            "Google Drive did not allow this (${reply.reasons.firstOrNull() ?: "no reason given"}).",
        )
        else -> StorageException("Google Drive answered with an error (${reply.code}). Try again.")
    }

    private fun encode(value: String) = URLEncoder.encode(value, "UTF-8")

    /** Drive queries are single-quoted; an unescaped quote in a name would break the query. */
    private fun escape(value: String) = value.replace("\\", "\\\\").replace("'", "\\'")

    private fun jsonBody(value: Map<String, Any?>) = ObscuraJson.write(value).toByteArray(Charsets.UTF_8)

    // ── listing ──────────────────────────────────────────────────────────────

    private fun childOf(file: Map<String, Any?>): Child? {
        return Child(
            id = file.string("id") ?: return null,
            name = file.string("name") ?: return null,
            mimeType = file.string("mimeType"),
            size = file.string("size")?.toLongOrNull(),
            createdTime = file.string("createdTime").orEmpty(),
            modified = runCatching { Instant.parse(file.string("modifiedTime")).toEpochMilli() }.getOrNull(),
        )
    }

    /** Every file a query matches, over as many pages as Google splits it into. */
    private fun search(query: String): List<Child> {
        val found = ArrayList<Child>()
        var page: String? = null
        do {
            val next = page?.let { "&pageToken=${encode(it)}" }.orEmpty()
            val answer = request(
                "$files?q=${encode("$query and trashed=false")}&spaces=drive&pageSize=1000" +
                    "&fields=${encode("nextPageToken,files($CHILD_FIELDS)")}$next",
            ).json()
            @Suppress("UNCHECKED_CAST")
            (answer.array("files").orEmpty() as List<Map<String, Any?>>).mapNotNullTo(found, ::childOf)
            page = answer.string("nextPageToken")?.ifEmpty { null }
        } while (page != null)
        return found.filter { it.id !in deleted }
    }

    /** The oldest first, so that of two files with one name every device picks the same. */
    private val oldestFirst = compareBy<Child>({ it.createdTime }, { it.id })

    private fun findChild(parentId: String, name: String): Child? {
        val listed = try {
            search("'${escape(parentId)}' in parents and name='${escape(name)}'")
        } catch (_: NotFoundException) {
            // The folder itself has gone, so what we remember about folders is out of date.
            folderIds.clear()
            emptyList()
        }
        val ours = created["$parentId/$name"] ?: return listed.minWithOrNull(oldestFirst)
        if (listed.none { it.id == ours.id }) return (listed + ours).minWithOrNull(oldestFirst)
        // Listings know it from now on. When it is missing from a later one it has gone, perhaps with its whole folder.
        created.remove("$parentId/$name", ours)
        return listed.minWithOrNull(oldestFirst)
    }

    // ── folders ──────────────────────────────────────────────────────────────

    private fun root(create: Boolean): String? = rootFolderId ?: folderLock.withLock {
        rootFolderId ?: (findRoot() ?: if (create) createFolder(rootFolderName, null) else null)?.also { rootFolderId = it }
    }

    private fun findRoot(): String? {
        expectedRootId?.let { id ->
            val still = try {
                request("$files/$id?fields=id,trashed").json()["trashed"] != true
            } catch (_: NotFoundException) {
                false
            }
            if (!still) throw StorageGoneException("$rootFolderName in Google Drive")
            return id
        }

        val roots = search("name='${escape(rootFolderName)}' and mimeType='$FOLDER_MIME'").sortedWith(oldestFirst)
        if (roots.size <= 1) return roots.firstOrNull()?.id
        // Two devices that started at the same time. The folder with the vault is the right one.
        val used = roots.filter { findChild(it.id, VaultManifest.MANIFEST_PATH) != null }
        if (used.size > 1) {
            throw StorageException(
                "There are ${used.size} folders called $rootFolderName in your Google Drive, and each holds a vault. " +
                    "Rename the ones you do not want to use here.",
            )
        }
        return (used.firstOrNull() ?: roots.first()).id
    }

    private fun createFolder(name: String, parentId: String?): String {
        val id = newId()
        val made = create("$files?fields=$CHILD_FIELDS", mapOf("Content-Type" to JSON_MIME), jsonBody(metadata(id, name, FOLDER_MIME, parentId)), id)
        if (parentId != null) created["$parentId/$name"] = made
        return id
    }

    /**
     * Send a create and return what Google made of it.
     *
     * The id in it was made in advance. If the answer to the first attempt got lost, a repeat says 409: something with
     * this id exists. That is looked up rather than assumed, because "stored" is the one thing not to guess.
     */
    private fun create(url: String, headers: Map<String, String>, body: ByteArray, id: String): Child {
        val reply = request(url, "POST", headers, body, accept = { it in 200..299 || it == 409 })
        return if (reply.code == 409) describe(id) else reply.child()
    }

    private fun Reply.child(): Child =
        childOf(json()) ?: throw StorageException("Google Drive sent an answer that could not be read. Try again.")

    private fun describe(id: String): Child = request("$files/$id?fields=$CHILD_FIELDS").child()

    private fun metadata(id: String, name: String, mimeType: String, parentId: String?): Map<String, Any?> = buildMap {
        put("id", id)
        put("name", name)
        put("mimeType", mimeType)
        if (parentId != null) put("parents", listOf(parentId))
    }

    /** Ids are made by Google and fetched by the hundred. */
    private fun newId(): String = synchronized(spareIds) {
        if (spareIds.isEmpty()) {
            request("$files/generateIds?count=100&space=drive&type=files").json()
                .array("ids").orEmpty().mapNotNullTo(spareIds) { it as? String }
        }
        spareIds.removeFirstOrNull() ?: throw StorageException("Google Drive sent an answer that could not be read. Try again.")
    }

    private fun segmentsOf(path: String) = path.split("/").filter { it.isNotEmpty() }

    /** The id of a folder given by its path. Null when it is not there and [create] is off. */
    private fun folder(segments: List<String>, create: Boolean): String? {
        var parentId = root(create) ?: return null
        var path = ""
        for (segment in segments) {
            path += "/$segment"
            parentId = folderIds[path] ?: run {
                val found = findChild(parentId, segment)?.id
                if (found == null && !create) return null
                // Serialised, so that two uploads into one new folder do not make it twice. Drive would allow it.
                found ?: folderLock.withLock { folderIds[path] ?: findChild(parentId, segment)?.id ?: createFolder(segment, parentId) }
            }.also { folderIds[path] = it }
        }
        return parentId
    }

    private fun find(path: String): Child? {
        val segments = segmentsOf(path)
        val parentId = folder(segments.dropLast(1), create = false) ?: return null
        return findChild(parentId, segments.last())
    }

    // ── StorageBackend ───────────────────────────────────────────────────────

    override fun put(path: String, data: ByteArray) = put(path, ByteArrayInputStream(data), data.size.toLong())

    override fun put(path: String, source: InputStream, length: Long, replace: Boolean) {
        val segments = segmentsOf(path)
        val parentId = folder(segments.dropLast(1), create = true)!!
        val name = segments.last()
        val existing = findChild(parentId, name)
        if (existing != null && !replace) throw AlreadyExistsException("There is already an object at $path.")

        if (existing != null) {
            if (length < MULTIPART_LIMIT) replaceContent(existing.id, readAll(source, length))
            else uploadInPieces(null, existing.id, source, length)
            return
        }
        val id = newId()
        val metadata = metadata(id, name, BLOB_MIME, parentId)
        val stored = if (length < MULTIPART_LIMIT) {
            createWithContent(metadata, readAll(source, length), id)
        } else {
            uploadInPieces(metadata, null, source, length)
            describe(id)
        }
        if (stored.size != length) throw StorageException("Google Drive did not store the whole file. Try again.")
        created["$parentId/$name"] = stored
    }

    /** Read a source to its very end, which is where it makes its own last checks, before anything is sent. */
    private fun readAll(source: InputStream, length: Long): ByteArray {
        val data = ByteArray(length.toInt())
        if (source.readFully(data) < data.size || source.read() >= 0) throw SourceChangedException()
        return data
    }

    private fun createWithContent(metadata: Map<String, Any?>, data: ByteArray, id: String): Child {
        val boundary = "obscura-${ObscuraCrypto.toHex(ObscuraCrypto.randomBytes(16))}"
        val body = ByteArrayOutputStream(data.size + 1024).apply {
            write("--$boundary\r\nContent-Type: $JSON_MIME\r\n\r\n".toByteArray())
            write(jsonBody(metadata))
            write("\r\n--$boundary\r\nContent-Type: $BLOB_MIME\r\n\r\n".toByteArray())
            write(data)
            write("\r\n--$boundary--".toByteArray())
        }.toByteArray()
        return create(
            "$upload?uploadType=multipart&fields=$CHILD_FIELDS", mapOf("Content-Type" to "multipart/related; boundary=$boundary"), body, id,
        )
    }

    private fun replaceContent(fileId: String, data: ByteArray) {
        request("$upload/$fileId?uploadType=media&fields=id", "PATCH", mapOf("Content-Type" to BLOB_MIME), data)
    }

    /**
     * Upload a large file piece by piece. A dropped connection costs one piece, not the whole video.
     *
     * The file becomes visible when Google has the last byte. So the last piece is sent only after the source has been
     * read to its end, which is where it notices that the vault was locked in the meantime.
     */
    private fun uploadInPieces(metadata: Map<String, Any?>?, fileId: String?, source: InputStream, length: Long) {
        val session = request(
            if (fileId == null) "$upload?uploadType=resumable" else "$upload/$fileId?uploadType=resumable",
            if (fileId == null) "POST" else "PATCH",
            mapOf(
                "Content-Type" to JSON_MIME,
                "X-Upload-Content-Type" to BLOB_MIME,
                "X-Upload-Content-Length" to length.toString(),
            ),
            jsonBody(metadata.orEmpty()),
        ).header("Location") ?: throw StorageException("Google Drive did not start the upload. Try again.")

        val piece = ByteArray(PIECE)
        var sent = 0L
        while (sent < length) {
            val size = minOf(PIECE.toLong(), length - sent).toInt()
            if (source.readFully(piece, size) < size) throw SourceChangedException()
            if (sent + size == length && source.read() >= 0) throw SourceChangedException()
            sendPiece(session, piece, size, sent, length)
            sent += size
        }
    }

    /**
     * Send one piece until Google has all of it.
     *
     * After an error or a dropped connection the only one who knows how much arrived is Google, so ask, and go on from
     * there. The session address is itself the permission, and Google's examples send no token with it.
     */
    private fun sendPiece(session: String, piece: ByteArray, size: Int, start: Long, total: Long) {
        var done = 0
        var attempt = 1
        var ask = false
        while (true) {
            val reply = try {
                if (ask) exchange(session, "PUT", mapOf("Content-Range" to "bytes */$total"), null, ByteArray(0), 0, 0)
                else exchange(
                    session, "PUT",
                    mapOf("Content-Type" to BLOB_MIME, "Content-Range" to "bytes ${start + done}-${start + size - 1}/$total"),
                    null, piece, done, size - done,
                )
            } catch (error: IOException) {
                if (attempt == attemptsAfter(error)) {
                    throw StorageException("Google Drive cannot be reached. Check the connection and try again.", error)
                }
                waitAfter(attempt++, null)
                ask = true
                continue
            }
            when {
                reply.code == 200 || reply.code == 201 -> return
                reply.code == 308 -> {
                    // "bytes=0-42" means that 43 bytes are there. No header means that none are.
                    val arrived = reply.header("Range")?.substringAfterLast('-')?.toLongOrNull()?.plus(1) ?: 0L
                    val complete = arrived >= start + size
                    if (complete && start + size < total) return
                    // What was sent before this piece is no longer in memory.
                    if (arrived < start) throw StorageException("Google Drive lost part of the upload. Try again.")
                    if (!complete && (ask || arrived > start + done)) {
                        // Go on from what is there. Asking again would only say the same.
                        done = (arrived - start).toInt()
                        ask = false
                    } else {
                        // Nothing new arrived, or everything did and the file is not finished yet.
                        if (attempt == MAX_ATTEMPTS) throw StorageException("Google Drive did not finish the upload. Try again.")
                        waitAfter(attempt++, reply)
                        ask = true
                    }
                }
                reply.isPassing && attempt < MAX_ATTEMPTS -> {
                    waitAfter(attempt++, reply)
                    ask = true
                }
                // The session has expired. The source cannot be read again from here, so the whole file has to be.
                reply.code == 404 || reply.code == 410 ->
                    throw StorageException("The upload to Google Drive was interrupted for too long. Try again.")
                else -> throw failure(reply)
            }
        }
    }

    private fun download(fileId: String, range: LongRange?): ByteArray {
        if (range != null && range.isEmpty()) return ByteArray(0)
        val headers = range?.let { mapOf("Range" to "bytes=${it.first}-${it.last}") }.orEmpty()
        // 416: the range starts behind the end of the file, so there is nothing in it.
        val reply = request("$files/$fileId?alt=media", headers = headers, accept = { it in 200..299 || it == 416 })
        return when {
            reply.code == 416 -> ByteArray(0)
            // A server may ignore the range and send everything.
            range != null && reply.code == 200 ->
                reply.body.copyOfRange(
                    minOf(range.first, reply.body.size.toLong()).toInt(), minOf(range.last + 1, reply.body.size.toLong()).toInt(),
                )
            else -> reply.body
        }
    }

    override fun get(path: String, range: LongRange?): ByteArray =
        download((find(path) ?: throw NotFoundException("no such object: $path")).id, range)

    /** The object in windows, each one a request of its own, so that a dropped connection repeats one of them. */
    override fun open(path: String): InputStream {
        val file = find(path) ?: throw NotFoundException("no such object: $path")
        val size = file.size ?: throw StorageException("Google Drive did not say how large this file is. Try again.")
        return object : InputStream() {
            private var window = ByteArray(0)
            private var at = 0
            private var next = 0L

            override fun read(): Int {
                val one = ByteArray(1)
                return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (len == 0) return 0
                if (at == window.size) {
                    if (next >= size) return -1
                    window = download(file.id, next..minOf(next + PIECE, size) - 1)
                    if (window.isEmpty()) return -1
                    next += window.size
                    at = 0
                }
                val take = minOf(len, window.size - at)
                window.copyInto(b, off, at, at + take)
                at += take
                return take
            }
        }
    }

    override fun list(prefix: String): List<String> = listObjects(prefix).map { it.path }

    override fun listObjects(prefix: String): List<StoredObject> {
        val base = segmentsOf(prefix.substringBeforeLast('/', ""))
        val top = folder(base, create = false) ?: return emptyList()
        val found = LinkedHashMap<String, StoredObject>()
        val queue = ArrayDeque(listOf(base.joinToString("") { "$it/" } to top))
        while (queue.isNotEmpty()) {
            val (path, id) = queue.removeFirst()
            for (child in search("'${escape(id)}' in parents").sortedWith(oldestFirst)) {
                if (child.isFolder) queue += "$path${child.name}/" to child.id
                // Of two files with one name the oldest is the one that is read, so it is the one that is listed.
                else found.getOrPut(path + child.name) { StoredObject(path + child.name, child.size ?: 0, child.modified) }
            }
        }
        return found.values.filter { it.path.startsWith(prefix) }.sortedBy { it.path }
    }

    override fun delete(path: String) {
        val file = find(path) ?: return
        request("$files/${file.id}", "DELETE", accept = { it in 200..299 || it == 404 })
        forget(file.id)
    }

    private fun forget(fileId: String) {
        deleted += fileId
        created.values.removeAll { it.id == fileId }
    }

    override fun stat(path: String): Long? = find(path)?.size

    /** Another parent and another name for the same file. The bytes stay where they are. */
    override fun move(from: String, to: String) {
        val source = segmentsOf(from)
        val target = segmentsOf(to)
        val oldParent = folder(source.dropLast(1), create = false)
        val file = oldParent?.let { findChild(it, source.last()) } ?: throw NotFoundException("no such object: $from")
        val newParent = folder(target.dropLast(1), create = true)!!
        if (findChild(newParent, target.last()) != null) throw AlreadyExistsException("There is already an object at $to.")

        val parents = if (oldParent == newParent) "" else "&addParents=${encode(newParent)}&removeParents=${encode(oldParent)}"
        try {
            request(
                "$files/${file.id}?fields=id$parents", "PATCH", mapOf("Content-Type" to JSON_MIME), jsonBody(mapOf("name" to target.last())),
            )
        } catch (error: ObscuraException) {
            // A repeat can fail because the first one worked. What Google has now is the answer.
            val now = runCatching { request("$files/${file.id}?fields=name,parents").json() }.getOrNull() ?: throw error
            if (now.string("name") != target.last() || newParent !in now.array("parents").orEmpty()) throw error
        }
        created.values.removeAll { it.id == file.id }
        created["$newParent/${target.last()}"] = file.copy(name = target.last())
    }

    // ── RevisionCapableBackend ───────────────────────────────────────────────

    override fun getContent(fileId: String): ByteArray = download(fileId, null)

    override fun updateContent(fileId: String, data: ByteArray) {
        if (data.size < MULTIPART_LIMIT) replaceContent(fileId, data)
        else uploadInPieces(null, fileId, ByteArrayInputStream(data), data.size.toLong())
    }

    override fun listRevisions(fileId: String): List<Revision> {
        // Asked for by name. The list has no promised order, so the last one in it may be any of them.
        val head = request("$files/$fileId?fields=headRevisionId").json().string("headRevisionId")
        val ids = ArrayList<String>()
        var page: String? = null
        do {
            val next = page?.let { "&pageToken=${encode(it)}" }.orEmpty()
            val answer = request("$files/$fileId/revisions?pageSize=1000&fields=${encode("nextPageToken,revisions(id)")}$next").json()
            @Suppress("UNCHECKED_CAST")
            (answer.array("revisions").orEmpty() as List<Map<String, Any?>>).mapNotNullTo(ids) { it.string("id") }
            page = answer.string("nextPageToken")?.ifEmpty { null }
        } while (page != null)
        return ids.map { Revision(it, isHead = it == head) }
    }

    override fun deleteRevision(fileId: String, revisionId: String) {
        // Surfaced loudly: a migration that believes it purged the plaintext when it did not is the worst possible
        // failure here. Google refuses to delete the current version, and versions of Google Docs files.
        request("$files/$fileId/revisions/$revisionId", "DELETE", accept = { it in 200..299 || it == 404 })
    }
}
