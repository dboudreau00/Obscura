package dev.obscura.crypto

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.URLDecoder

/**
 * Exercises [DriveBackend] against a fake Drive v3 served over real HTTP.
 *
 * A mock object would prove nothing here — every bug this class can have lives in the bytes on the
 * wire: the query string, the multipart body framing, the `Range` header, the resumable handshake,
 * the `X-HTTP-Method-Override` that stands in for PATCH. So this runs a real
 * `com.sun.net.httpserver` (JDK built-in, no dependency), speaks the subset of the Drive API the
 * backend uses, and lets `HttpURLConnection` do its actual work.
 *
 * What it does *not* prove: that Google behaves the way this fake does. Quota responses, eventual
 * consistency in folder listings, and 429 backoff are all real behaviours this cannot model. It
 * catches logic errors, not API-contract surprises.
 */

private var drivePassed = 0
private var driveFailed = 0

private fun ok(name: String, condition: Boolean, detail: String = "") {
    if (condition) {
        drivePassed++
        println("  PASS  $name")
    } else {
        driveFailed++
        println("  FAIL  $name${if (detail.isEmpty()) "" else " — $detail"}")
    }
}

private fun eq(name: String, expected: Any?, actual: Any?) =
    ok(name, expected == actual, "expected $expected, got $actual")

private fun throws(name: String, expected: Class<out Exception>, body: () -> Unit) {
    try {
        body()
        ok(name, false, "no exception thrown")
    } catch (error: Exception) {
        ok(name, expected.isInstance(error), "threw ${error::class.simpleName}: ${error.message}")
    }
}

/** A minimal, in-memory Google Drive. */
private class FakeDrive {
    class Entry(
        val id: String,
        var name: String,
        val mimeType: String,
        val parent: String?,
        var data: ByteArray = ByteArray(0),
        val revisions: MutableList<Pair<String, ByteArray>> = mutableListOf(),
    )

    val entries = LinkedHashMap<String, Entry>()
    val requests = mutableListOf<String>()
    /** Set to reject the next content read, to prove errors surface rather than returning garbage. */
    var failNextDownloadWith = 0
    private var counter = 0
    private val pendingSessions = LinkedHashMap<String, String?>()

    val server: HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val port: Int get() = server.address.port

    fun start() {
        server.createContext("/") { exchange ->
            // Without this, a throw inside a handler is swallowed by the JDK server and the client
            // sees only "Connection reset" — which reads like a network fault rather than a bug in
            // the fake, and costs an hour.
            try {
                handle(exchange)
            } catch (error: Throwable) {
                println("  !! fake Drive handler failed: ${error::class.simpleName}: ${error.message}")
                runCatching { send(exchange, 500, "handler failed: $error".toByteArray()) }
            }
        }
        server.executor = null
        server.start()
    }

    fun stop() = server.stop(0)

    private fun nextId(prefix: String) = "$prefix${++counter}"

    private fun send(exchange: HttpExchange, status: Int, body: ByteArray, headers: Map<String, String> = emptyMap()) {
        headers.forEach { (key, value) -> exchange.responseHeaders.add(key, value) }
        exchange.sendResponseHeaders(status, if (body.isEmpty()) -1L else body.size.toLong())
        if (body.isNotEmpty()) exchange.responseBody.use { it.write(body) }
        exchange.close()
    }

    private fun sendJson(exchange: HttpExchange, json: String) =
        send(exchange, 200, json.toByteArray(Charsets.UTF_8), mapOf("Content-Type" to "application/json"))

    private fun quote(value: String) = ObscuraJson.quote(value)

    private fun entryJson(entry: Entry): String =
        "{\"id\":${quote(entry.id)},\"name\":${quote(entry.name)}," +
            "\"mimeType\":${quote(entry.mimeType)},\"size\":${quote(entry.data.size.toString())}}"

    /** Parses the subset of Drive query syntax the backend emits. */
    private fun matching(query: String): List<Entry> {
        val name = Regex("name='((?:[^'\\\\]|\\\\.)*)'").find(query)?.groupValues?.get(1)
            ?.replace("\\'", "'")?.replace("\\\\", "\\")
        val mime = Regex("mimeType='([^']*)'").find(query)?.groupValues?.get(1)
        val parent = Regex("'([^']*)' in parents").find(query)?.groupValues?.get(1)

        return entries.values.filter { entry ->
            (name == null || entry.name == name) &&
                (mime == null || entry.mimeType == mime) &&
                (parent == null || entry.parent == parent) &&
                // A root-folder lookup has no parent clause; it must not match nested files.
                (parent != null || name != null)
        }
    }

    private fun handle(exchange: HttpExchange) {
        val method = exchange.requestHeaders.getFirst("X-HTTP-Method-Override") ?: exchange.requestMethod
        val uri = exchange.requestURI
        val path = uri.path
        val rawQuery = uri.rawQuery.orEmpty()
        requests += "$method $path?$rawQuery"

        // A resumable session URI is itself the authenticated channel — Google's upload guide shows
        // the PUT carrying only Content-Length and Content-Range, no bearer token. Demanding one
        // here would fail a client that is behaving correctly.
        if (!path.startsWith("/session/") &&
            exchange.requestHeaders.getFirst("Authorization") != "Bearer test-token"
        ) {
            // Drain first. Responding to a large upload without reading its body gives the client a
            // connection reset instead of the 401, which reads as a network fault and hides the
            // real cause.
            exchange.requestBody.readBytes()
            send(exchange, 401, "unauthorised".toByteArray())
            return
        }

        val params = rawQuery.split("&").filter { it.contains("=") }.associate {
            val (key, value) = it.split("=", limit = 2)
            key to URLDecoder.decode(value, "UTF-8")
        }

        when {
            // Resumable session upload target.
            path.startsWith("/session/") && method == "PUT" -> {
                val id = pendingSessions.remove(path.removePrefix("/session/"))
                val body = exchange.requestBody.readBytes()
                if (id != null) {
                    val entry = entries[id]!!
                    entry.revisions += nextId("rev") to entry.data
                    entry.data = body
                } else {
                    // A create-style resumable session: the metadata was stashed under the session.
                    send(exchange, 500, "session had no target".toByteArray())
                    return
                }
                sendJson(exchange, "{\"id\":${quote(id)}}")
            }

            path.endsWith("/upload") && params["uploadType"] == "resumable" && method == "POST" -> {
                val metadata = ObscuraJson.parseObject(String(exchange.requestBody.readBytes(), Charsets.UTF_8))
                val id = nextId("file")
                entries[id] = Entry(
                    id,
                    metadata["name"] as String,
                    metadata["mimeType"] as String,
                    (metadata["parents"] as? List<*>)?.firstOrNull() as String?,
                )
                val session = nextId("sess")
                pendingSessions[session] = id
                send(exchange, 200, ByteArray(0), mapOf("Location" to "http://127.0.0.1:$port/session/$session"))
            }

            path.startsWith("/upload/") && params["uploadType"] == "resumable" && method == "PATCH" -> {
                val id = path.removePrefix("/upload/")
                exchange.requestBody.readBytes()
                if (entries[id] == null) {
                    send(exchange, 404, ByteArray(0))
                    return
                }
                val session = nextId("sess")
                pendingSessions[session] = id
                send(exchange, 200, ByteArray(0), mapOf("Location" to "http://127.0.0.1:$port/session/$session"))
            }

            path.endsWith("/upload") && params["uploadType"] == "multipart" && method == "POST" -> {
                val contentType = exchange.requestHeaders.getFirst("Content-Type") ?: ""
                val boundary = Regex("boundary=(\\S+)").find(contentType)?.groupValues?.get(1)
                if (boundary == null) {
                    send(exchange, 400, "no boundary".toByteArray())
                    return
                }
                val body = exchange.requestBody.readBytes()
                val (metadataJson, content) = splitMultipart(body, boundary)
                val metadata = ObscuraJson.parseObject(metadataJson)
                val id = nextId("file")
                entries[id] = Entry(
                    id,
                    metadata["name"] as String,
                    metadata["mimeType"] as String,
                    (metadata["parents"] as? List<*>)?.firstOrNull() as String?,
                    content,
                )
                sendJson(exchange, entryJson(entries[id]!!))
            }

            path.startsWith("/upload/") && params["uploadType"] == "media" && method == "PATCH" -> {
                val id = path.removePrefix("/upload/")
                val entry = entries[id]
                if (entry == null) {
                    send(exchange, 404, ByteArray(0))
                    return
                }
                entry.revisions += nextId("rev") to entry.data
                entry.data = exchange.requestBody.readBytes()
                sendJson(exchange, entryJson(entry))
            }

            path == "/files" && method == "POST" -> {
                val metadata = ObscuraJson.parseObject(String(exchange.requestBody.readBytes(), Charsets.UTF_8))
                val id = nextId("folder")
                entries[id] = Entry(
                    id,
                    metadata["name"] as String,
                    metadata["mimeType"] as String,
                    (metadata["parents"] as? List<*>)?.firstOrNull() as String?,
                )
                sendJson(exchange, entryJson(entries[id]!!))
            }

            path == "/files" && method == "GET" -> {
                val found = matching(params["q"].orEmpty())
                sendJson(exchange, "{\"files\":[${found.joinToString(",") { entryJson(it) }}]}")
            }

            Regex("^/files/[^/]+/revisions$").matches(path) && method == "GET" -> {
                val entry = entries[path.split("/")[2]]
                if (entry == null) {
                    send(exchange, 404, ByteArray(0))
                    return
                }
                val all = entry.revisions.map { it.first } + listOf("head")
                sendJson(exchange, "{\"revisions\":[${all.joinToString(",") { "{\"id\":${quote(it)}}" }}]}")
            }

            Regex("^/files/[^/]+/revisions/[^/]+$").matches(path) && method == "DELETE" -> {
                val parts = path.split("/")
                val entry = entries[parts[2]]
                if (parts[4] == "head") {
                    // Drive refuses to delete the head revision — the case that must never be
                    // mistaken for a successful purge.
                    send(exchange, 400, "cannot delete head".toByteArray())
                    return
                }
                entry?.revisions?.removeAll { it.first == parts[4] }
                send(exchange, 204, ByteArray(0))
            }

            path.startsWith("/files/") && method == "GET" && params["alt"] == "media" -> {
                if (failNextDownloadWith != 0) {
                    val status = failNextDownloadWith
                    failNextDownloadWith = 0
                    send(exchange, status, "{\"error\":\"storageQuotaExceeded\"}".toByteArray())
                    return
                }
                val entry = entries[path.removePrefix("/files/")]
                if (entry == null) {
                    send(exchange, 404, ByteArray(0))
                    return
                }
                val range = exchange.requestHeaders.getFirst("Range")
                if (range == null) {
                    send(exchange, 200, entry.data)
                } else {
                    val (from, to) = Regex("bytes=(\\d+)-(\\d+)").find(range)!!.destructured
                    val start = from.toInt().coerceIn(0, entry.data.size)
                    val end = (to.toInt() + 1).coerceIn(start, entry.data.size)
                    send(exchange, 206, entry.data.copyOfRange(start, end))
                }
            }

            path.startsWith("/files/") && method == "GET" -> {
                val entry = entries[path.removePrefix("/files/")]
                if (entry == null) send(exchange, 404, ByteArray(0))
                else sendJson(exchange, entryJson(entry))
            }

            path.startsWith("/files/") && method == "DELETE" -> {
                entries.remove(path.removePrefix("/files/"))
                send(exchange, 204, ByteArray(0))
            }

            else -> send(exchange, 404, "no route for $method $path".toByteArray())
        }
    }

    /**
     * Splits a `multipart/related` body at the byte level.
     *
     * Deliberately not via a String round-trip: decoding binary content as text and re-encoding it
     * corrupts anything above 0x7F, and the payloads here are ciphertext. That exact bug already bit
     * the TypeScript fake once.
     */
    private fun splitMultipart(body: ByteArray, boundary: String): Pair<String, ByteArray> {
        val separator = "\r\n\r\n".toByteArray(Charsets.US_ASCII)
        val firstBlank = indexOf(body, separator, 0)
        val metadataEnd = indexOf(body, "\r\n--$boundary".toByteArray(Charsets.US_ASCII), firstBlank)
        val metadata = String(body, firstBlank + 4, metadataEnd - firstBlank - 4, Charsets.UTF_8)

        val contentHeaderEnd = indexOf(body, separator, metadataEnd)
        val contentStart = contentHeaderEnd + 4
        val contentEnd = lastIndexOf(body, "\r\n--$boundary--".toByteArray(Charsets.US_ASCII))
        return metadata to body.copyOfRange(contentStart, contentEnd)
    }

    private fun indexOf(haystack: ByteArray, needle: ByteArray, from: Int): Int {
        outer@ for (i in from..haystack.size - needle.size) {
            for (j in needle.indices) if (haystack[i + j] != needle[j]) continue@outer
            return i
        }
        return -1
    }

    private fun lastIndexOf(haystack: ByteArray, needle: ByteArray): Int {
        outer@ for (i in haystack.size - needle.size downTo 0) {
            for (j in needle.indices) if (haystack[i + j] != needle[j]) continue@outer
            return i
        }
        return -1
    }
}

/** Runs the Drive backend checks. Returns the failure count. */
fun runDriveBackendChecks(): Int {
    drivePassed = 0
    driveFailed = 0
    println("\nDriveBackend (against a fake Drive over real HTTP)")

    val fake = FakeDrive()
    fake.start()
    try {
        val base = "http://127.0.0.1:${fake.port}"
        val backend = DriveBackend(
            accessTokenProvider = { "test-token" },
            rootFolderName = "Obscura",
            filesEndpoint = "$base/files",
            uploadEndpoint = "$base/upload",
        )

        // ── round trip ──────────────────────────────────────────────────────
        val payload = "encrypted-bytes".toByteArray()
        backend.put("d/AB/CDEF/file.obs", payload)
        ok("round trip", backend.get("d/AB/CDEF/file.obs").contentEquals(payload))
        eq("stat reports size", payload.size.toLong(), backend.stat("d/AB/CDEF/file.obs"))
        eq("stat of a missing object", null, backend.stat("d/AB/CDEF/nope.obs"))

        // The vault reads a 92-byte header before downloading anything — if Range is wrong, every
        // size lookup and every video seek is wrong.
        ok("ranged read", backend.get("d/AB/CDEF/file.obs", 0L..8L).contentEquals("encrypted".toByteArray()))
        ok("ranged read mid-file", backend.get("d/AB/CDEF/file.obs", 10L..14L).contentEquals("bytes".toByteArray()))

        // ── folder mapping ──────────────────────────────────────────────────
        backend.put("d/AB/CDEF/second.obs", "two".toByteArray())
        backend.put("d/AB/OTHER/third.obs", "three".toByteArray())
        eq(
            "list is scoped to one directory",
            listOf("d/AB/CDEF/file.obs", "d/AB/CDEF/second.obs"),
            backend.list("d/AB/CDEF/"),
        )
        eq("list of a missing directory is empty", emptyList<String>(), backend.list("d/ZZ/NOPE/"))
        // Folders must be reused, not recreated: one Obscura root, one d, one AB, CDEF and OTHER.
        eq(
            "folders are created once and cached",
            5,
            fake.entries.values.count { it.mimeType == "application/vnd.google-apps.folder" },
        )

        // ── overwrite in place ──────────────────────────────────────────────
        val before = fake.entries.values.first { it.name == "file.obs" }.id
        backend.put("d/AB/CDEF/file.obs", "replaced".toByteArray())
        val after = fake.entries.values.first { it.name == "file.obs" }.id
        eq("put over an existing path keeps the file id", before, after)
        ok("content was replaced", backend.get("d/AB/CDEF/file.obs").contentEquals("replaced".toByteArray()))

        // ── revisions ───────────────────────────────────────────────────────
        val revisions = backend.listRevisions(before)
        ok("revisions are listed", revisions.isNotEmpty())
        ok("last revision is marked head", revisions.last().isHead)
        backend.deleteRevision(before, revisions.first().id)
        ok("non-head revision deleted", backend.listRevisions(before).size < revisions.size)
        // Drive refuses to delete the head revision. Silently treating that as success would tell a
        // user their plaintext was purged when it was not.
        throws("head revision deletion is surfaced", StorageException::class.java) {
            backend.deleteRevision(before, "head")
        }

        // ── large upload takes the resumable path ───────────────────────────
        val large = ByteArray(6 * 1024 * 1024) { (it % 251).toByte() }
        backend.put("d/AB/CDEF/large.obs", large)
        ok("resumable upload round trip", backend.get("d/AB/CDEF/large.obs").contentEquals(large))
        ok(
            "large upload used a resumable session",
            fake.requests.any { it.contains("uploadType=resumable") },
        )

        // ── delete ──────────────────────────────────────────────────────────
        backend.delete("d/AB/CDEF/second.obs")
        eq("deleted object is gone", listOf("d/AB/CDEF/file.obs", "d/AB/CDEF/large.obs"), backend.list("d/AB/CDEF/"))
        backend.delete("d/AB/CDEF/already-gone.obs") // must not throw

        // ── failures ────────────────────────────────────────────────────────
        throws("missing object throws NotFound", NotFoundException::class.java) {
            backend.get("d/AB/CDEF/never-existed.obs")
        }
        fake.failNextDownloadWith = 403
        throws("quota errors surface", StorageException::class.java) { backend.get("d/AB/CDEF/file.obs") }

        val badToken = DriveBackend({ "wrong" }, "Obscura", "$base/files", "$base/upload")
        throws("a rejected token surfaces", StorageException::class.java) { badToken.list("") }

        // ── names that would break a naive query ────────────────────────────
        val quoted = DriveBackend({ "test-token" }, "Obscura's \"folder\"", "$base/files", "$base/upload")
        quoted.put("odd/it's a name.obs", "quoted".toByteArray())
        ok("apostrophes in names survive the query", quoted.get("odd/it's a name.obs").contentEquals("quoted".toByteArray()))
    } finally {
        fake.stop()
    }

    println("\n${"=".repeat(60)}")
    println("drive checks — passed: $drivePassed   failed: $driveFailed")
    return driveFailed
}
