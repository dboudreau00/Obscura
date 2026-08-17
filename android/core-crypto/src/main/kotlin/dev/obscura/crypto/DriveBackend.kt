package dev.obscura.crypto

import dev.obscura.crypto.ObscuraJson.array
import dev.obscura.crypto.ObscuraJson.string
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Google Drive backend — the Kotlin counterpart of `packages/crypto-core/src/backends/drive.ts`.
 *
 * Scope: `drive.file` **only**. It is non-restricted (no annual CASA assessment) and covers files
 * this app creates plus files the user hands it via the Picker. Never widen it.
 *
 * `HttpURLConnection` rather than the Google API client: the surface needed here is about six
 * endpoints, and the official client drags in a large dependency tree for no benefit.
 *
 * **Blocking, and living in `:core-crypto`.** It was previously `suspend` and in `:app`, which made
 * it impossible to compile or test without the Android SDK — leaving the single largest piece of
 * untrusted I/O in the project completely unverified. Nothing here is Android-specific: it is
 * `java.net` and string handling. Written blocking, it runs against a real HTTP server in the test
 * suite, and `:app` wraps calls in `withContext(Dispatchers.IO)`, where threading policy belongs.
 *
 * [baseUrl] is injectable for exactly that reason. Production uses Google's endpoints.
 */
class DriveBackend(
    private val accessTokenProvider: () -> String,
    private val rootFolderName: String = "Obscura",
    filesEndpoint: String = "https://www.googleapis.com/drive/v3/files",
    uploadEndpoint: String = "https://www.googleapis.com/upload/drive/v3/files",
) : RevisionCapableBackend {

    override val kind = "googleDrive"

    private val files = filesEndpoint
    private val upload = uploadEndpoint

    private companion object {
        const val FOLDER_MIME = "application/vnd.google-apps.folder"
        const val BLOB_MIME = "application/octet-stream"
        /** Above this, use a resumable session so a dropped mobile connection can continue. */
        const val RESUMABLE_THRESHOLD = 5 * 1024 * 1024
    }

    private val pathCache = mutableMapOf<String, String>()
    private val cacheLock = ReentrantLock()
    private var rootFolderId: String? = null

    // ── HTTP ─────────────────────────────────────────────────────────────────

    private fun open(
        url: String,
        method: String,
        headers: Map<String, String> = emptyMap(),
    ): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = if (method == "PATCH") "POST" else method
            // HttpURLConnection has no native PATCH; Google honours the override header.
            if (method == "PATCH") setRequestProperty("X-HTTP-Method-Override", "PATCH")
            setRequestProperty("Authorization", "Bearer ${accessTokenProvider()}")
            headers.forEach { (key, value) -> setRequestProperty(key, value) }
            connectTimeout = 30_000
            readTimeout = 60_000
        }

    private fun HttpURLConnection.checkStatus() {
        when (responseCode) {
            in 200..299 -> Unit
            401 -> throw StorageException("Drive rejected the access token — re-authorise the account")
            403 -> {
                val body = errorStream?.bufferedReader()?.readText().orEmpty()
                throw StorageException(
                    if (body.contains("storageQuotaExceeded")) "Google Drive storage quota exceeded"
                    else "Drive refused the request (403). Check the drive.file scope.",
                )
            }
            404 -> throw NotFoundException("Drive resource not found")
            else -> throw StorageException("Drive request failed ($responseCode)")
        }
    }

    private fun getJson(url: String): Map<String, Any?> {
        val connection = open(url, "GET")
        return try {
            connection.checkStatus()
            ObscuraJson.parseObject(connection.inputStream.bufferedReader().readText())
        } finally {
            connection.disconnect()
        }
    }

    private fun postJson(url: String, body: String, method: String = "POST"): Map<String, Any?> {
        val connection = open(url, method, mapOf("Content-Type" to "application/json; charset=UTF-8"))
        connection.doOutput = true
        return try {
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            connection.checkStatus()
            ObscuraJson.parseObject(connection.inputStream.bufferedReader().readText())
        } finally {
            connection.disconnect()
        }
    }

    /** Drive queries are single-quoted; an unescaped quote in a name would break the query. */
    private fun escape(value: String) = value.replace("\\", "\\\\").replace("'", "\\'")

    private fun encode(value: String) = URLEncoder.encode(value, "UTF-8")

    private fun fileMetadataJson(name: String, mimeType: String, parentId: String?): String {
        val parents = if (parentId != null) ",\"parents\":[${ObscuraJson.quote(parentId)}]" else ""
        return "{\"name\":${ObscuraJson.quote(name)},\"mimeType\":${ObscuraJson.quote(mimeType)}$parents}"
    }

    @Suppress("UNCHECKED_CAST")
    private fun fileList(response: Map<String, Any?>): List<Map<String, Any?>> =
        (response.array("files") ?: emptyList()) as List<Map<String, Any?>>

    // ── Folders ──────────────────────────────────────────────────────────────

    private fun ensureRoot(): String {
        rootFolderId?.let { return it }
        return cacheLock.withLock {
            rootFolderId?.let { return it }
            val query = "name='${escape(rootFolderName)}' and mimeType='$FOLDER_MIME' and trashed=false"
            val found = fileList(getJson("$files?q=${encode(query)}&fields=files(id,name)&spaces=drive"))

            val id = found.firstOrNull()?.string("id")
                ?: postJson(files, fileMetadataJson(rootFolderName, FOLDER_MIME, null)).string("id")
                ?: throw StorageException("Drive did not return an id for the root folder")
            rootFolderId = id
            id
        }
    }

    private fun findChild(parentId: String, name: String): Map<String, Any?>? {
        val query = "'$parentId' in parents and name='${escape(name)}' and trashed=false"
        return fileList(
            getJson("$files?q=${encode(query)}&fields=files(id,name,mimeType,size)&spaces=drive"),
        ).firstOrNull()
    }

    private fun ensureFolder(parentId: String, name: String, cacheKey: String): String {
        cacheLock.withLock { pathCache[cacheKey] }?.let { return it }

        // Serialised through the cache lock so two concurrent uploads into the same directory do not
        // race and create duplicate folders — which Drive permits, and which would split a vault
        // directory across two folders that neither side can reconcile.
        return cacheLock.withLock {
            pathCache[cacheKey]?.let { return it }
            val id = findChild(parentId, name)?.string("id")
                ?: postJson(files, fileMetadataJson(name, FOLDER_MIME, parentId)).string("id")
                ?: throw StorageException("Drive did not return an id for folder $name")
            pathCache[cacheKey] = id
            id
        }
    }

    private fun resolveParent(path: String, create: Boolean): String? {
        var parentId = ensureRoot()
        var cacheKey = ""
        for (segment in path.split("/").filter { it.isNotEmpty() }.dropLast(1)) {
            cacheKey = if (cacheKey.isEmpty()) segment else "$cacheKey/$segment"
            parentId = if (create) {
                ensureFolder(parentId, segment, cacheKey)
            } else {
                cacheLock.withLock { pathCache[cacheKey] }
                    ?: findChild(parentId, segment)?.string("id")?.also {
                        cacheLock.withLock { pathCache[cacheKey] = it }
                    }
                    ?: return null
            }
        }
        return parentId
    }

    private fun findFile(path: String): Map<String, Any?>? {
        val parentId = resolveParent(path, create = false) ?: return null
        val name = path.split("/").lastOrNull { it.isNotEmpty() } ?: return null
        return findChild(parentId, name)
    }

    // ── StorageBackend ───────────────────────────────────────────────────────

    override fun put(path: String, data: ByteArray) {
        val parentId = resolveParent(path, create = true)
            ?: throw StorageException("could not resolve parent folder for $path")
        val name = path.split("/").last { it.isNotEmpty() }

        val existing = findChild(parentId, name)?.string("id")
        if (existing != null) {
            updateContent(existing, data)
            return
        }

        val metadata = fileMetadataJson(name, BLOB_MIME, parentId)
        if (data.size >= RESUMABLE_THRESHOLD) resumableUpload(metadata, data, null)
        else multipartUpload(metadata, data)
    }

    private fun multipartUpload(metadata: String, data: ByteArray) {
        val boundary = "obscura${System.nanoTime()}"
        val connection = open(
            "$upload?uploadType=multipart&fields=id,name,size",
            "POST",
            mapOf("Content-Type" to "multipart/related; boundary=$boundary"),
        )
        connection.doOutput = true
        try {
            connection.outputStream.use { out: OutputStream ->
                out.write(
                    ("--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
                        "$metadata\r\n--$boundary\r\nContent-Type: $BLOB_MIME\r\n\r\n")
                        .toByteArray(Charsets.UTF_8),
                )
                out.write(data)
                out.write("\r\n--$boundary--".toByteArray(Charsets.UTF_8))
            }
            connection.checkStatus()
            connection.inputStream.bufferedReader().readText()
        } finally {
            connection.disconnect()
        }
    }

    /**
     * Resumable upload — essential on mobile, where a large video upload will outlive the current
     * network. [fileId] non-null replaces existing content in place, preserving the file's identity.
     */
    private fun resumableUpload(metadata: String?, data: ByteArray, fileId: String?) {
        val url = if (fileId != null) "$upload/$fileId?uploadType=resumable" else "$upload?uploadType=resumable"
        val initiate = open(
            url,
            if (fileId != null) "PATCH" else "POST",
            mapOf(
                "Content-Type" to "application/json; charset=UTF-8",
                "X-Upload-Content-Type" to BLOB_MIME,
                "X-Upload-Content-Length" to data.size.toString(),
            ),
        )
        initiate.doOutput = true

        val sessionUrl: String
        try {
            initiate.outputStream.use { it.write((metadata ?: "{}").toByteArray(Charsets.UTF_8)) }
            initiate.checkStatus()
            sessionUrl = initiate.getHeaderField("Location")
                ?: throw StorageException("Drive did not return a resumable session URL")
        } finally {
            initiate.disconnect()
        }

        val session = (URL(sessionUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "PUT"
            setRequestProperty("Content-Type", BLOB_MIME)
            setRequestProperty("Content-Range", "bytes 0-${maxOf(0, data.size - 1)}/${data.size}")
            doOutput = true
            // Streams rather than buffering: a 4 GB video must not be held in memory twice.
            setFixedLengthStreamingMode(data.size)
        }
        try {
            session.outputStream.use { it.write(data) }
            if (session.responseCode !in 200..299) {
                throw StorageException("Drive resumable upload failed (${session.responseCode})")
            }
        } finally {
            session.disconnect()
        }
    }

    override fun get(path: String, range: LongRange?): ByteArray {
        val file = findFile(path) ?: throw NotFoundException("no such object: $path")
        val id = file.string("id") ?: throw StorageException("Drive returned a file with no id")
        return getContentById(id, range)
    }

    private fun getContentById(fileId: String, range: LongRange? = null): ByteArray {
        val headers = range?.let { mapOf("Range" to "bytes=${it.first}-${it.last}") } ?: emptyMap()
        val connection = open("$files/$fileId?alt=media", "GET", headers)
        return try {
            // 206 is the success case for a ranged read and must not be treated as an error.
            if (connection.responseCode !in listOf(200, 206)) connection.checkStatus()
            connection.inputStream.readBytes()
        } finally {
            connection.disconnect()
        }
    }

    override fun list(prefix: String): List<String> {
        val folderPath = prefix.trimEnd('/')
        var parentId = ensureRoot()
        var cacheKey = ""
        for (segment in folderPath.split("/").filter { it.isNotEmpty() }) {
            cacheKey = if (cacheKey.isEmpty()) segment else "$cacheKey/$segment"
            parentId = cacheLock.withLock { pathCache[cacheKey] }
                ?: findChild(parentId, segment)?.string("id")?.also {
                    cacheLock.withLock { pathCache[cacheKey] = it }
                }
                ?: return emptyList()
        }

        val out = mutableListOf<String>()
        var pageToken: String? = null
        do {
            val query = "'$parentId' in parents and trashed=false"
            val tokenParam = pageToken?.let { "&pageToken=${encode(it)}" } ?: ""
            val page = getJson(
                "$files?q=${encode(query)}&fields=nextPageToken,files(id,name,mimeType)&pageSize=1000$tokenParam",
            )
            for (file in fileList(page)) {
                if (file.string("mimeType") == FOLDER_MIME) continue
                val name = file.string("name") ?: continue
                out += if (folderPath.isEmpty()) name else "$folderPath/$name"
            }
            pageToken = page.string("nextPageToken")?.ifEmpty { null }
        } while (pageToken != null)

        return out.sorted()
    }

    override fun delete(path: String) {
        val id = findFile(path)?.string("id") ?: return
        val connection = open("$files/$id", "DELETE")
        try {
            if (connection.responseCode !in listOf(200, 204, 404)) connection.checkStatus()
        } finally {
            connection.disconnect()
        }
    }

    override fun stat(path: String): Long? {
        val file = findFile(path) ?: return null
        file.string("size")?.toLongOrNull()?.let { return it }
        val id = file.string("id") ?: return null
        return getJson("$files/$id?fields=size").string("size")?.toLongOrNull()
    }

    // ── RevisionCapableBackend ───────────────────────────────────────────────

    override fun getContent(fileId: String): ByteArray = getContentById(fileId)

    override fun updateContent(fileId: String, data: ByteArray) {
        if (data.size >= RESUMABLE_THRESHOLD) {
            resumableUpload(null, data, fileId)
            return
        }
        val connection = open(
            "$upload/$fileId?uploadType=media&fields=id,size",
            "PATCH",
            mapOf("Content-Type" to BLOB_MIME),
        )
        connection.doOutput = true
        try {
            connection.outputStream.use { it.write(data) }
            connection.checkStatus()
        } finally {
            connection.disconnect()
        }
    }

    @Suppress("UNCHECKED_CAST")
    override fun listRevisions(fileId: String): List<Revision> {
        val revisions = getJson("$files/$fileId/revisions?fields=revisions(id)")
            .array("revisions") as? List<Map<String, Any?>> ?: return emptyList()
        return revisions.mapIndexedNotNull { index, revision ->
            revision.string("id")?.let { Revision(it, isHead = index == revisions.size - 1) }
        }
    }

    override fun deleteRevision(fileId: String, revisionId: String) {
        val connection = open("$files/$fileId/revisions/$revisionId", "DELETE")
        try {
            if (connection.responseCode !in listOf(200, 204, 404)) {
                // Surfaced loudly: a migration that believes it purged the plaintext when it did not
                // is the worst possible failure here.
                throw StorageException(
                    "Drive revision delete failed (${connection.responseCode}) — Workspace documents " +
                        "and the head revision cannot be deleted, so plaintext may still be recoverable",
                )
            }
        } finally {
            connection.disconnect()
        }
    }
}

