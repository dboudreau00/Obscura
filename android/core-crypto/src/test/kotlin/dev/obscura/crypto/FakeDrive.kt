package dev.obscura.crypto

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/**
 * Google Drive v3, as far as [DriveBackend] uses it, served over real HTTP.
 *
 * A mock object would prove nothing here — every bug this class can have lives in the bytes on the wire: the query
 * string, the multipart framing, the `Range` header, the resumable handshake, the `X-HTTP-Method-Override` that
 * stands in for PATCH. So this runs a real server (JDK built-in, no dependency) and lets `HttpURLConnection` do its
 * actual work.
 *
 * It is written to be unhelpful in the ways Google's guides say Drive can be: it splits lists into pages, allows two
 * files of one name, returns them in no useful order, is slow to show new files, accepts part of a piece, and loses
 * answers to requests that worked. What it does *not* prove is that Google behaves the way the guides say.
 */
internal class FakeDrive : AutoCloseable {
    class Stored(val id: String, var name: String, val mimeType: String, val parents: MutableSet<String>, val createdTime: String, var hiddenFor: Int) {
        var data = ByteArray(0)
        var trashed = false
        var head = ""
        val revisions = LinkedHashMap<String, ByteArray>()
    }

    private class Session(val metadata: Map<String, Any?>?, val target: String?, val total: Long) {
        val received = ByteArrayOutputStream()
        var done: Stored? = null
    }

    /**
     * What goes wrong with the next [times] requests that match. [status] 0 closes the connection without an answer.
     * With [landed] the request is carried out first, and only its answer is lost.
     */
    class Trouble(val on: Regex, val status: Int, val reason: String = "", val retryAfter: String? = null, val landed: Boolean = false, var times: Int = 1)

    private class Answer(val status: Int, val body: ByteArray = ByteArray(0), val headers: Map<String, String> = emptyMap())

    val stored = LinkedHashMap<String, Stored>()
    val requests = CopyOnWriteArrayList<String>()
    val troubles = CopyOnWriteArrayList<Trouble>()

    /** Runs before a request is looked at, on the server's thread. */
    var onRequest: (String) -> Unit = {}
    var token = "test-token"
    var pageLimit = 1000

    /** How many listings a new file is missing from. */
    var hideNewFor = 0

    /** Most bytes taken from one piece of an upload. The rest has to be sent again. */
    var acceptAtMost = Int.MAX_VALUE

    private val issued = HashSet<String>()
    private val sessions = HashMap<String, Session>()
    private var counter = 0
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        executor = Executors.newCachedThreadPool()
        createContext("/") { exchange ->
            try {
                serve(exchange)
            } catch (error: Throwable) {
                // Without this the client sees only "connection reset", which reads like a network fault.
                println("  !! fake Drive failed: $error")
                error.printStackTrace()
                exchange.close()
            }
        }
        start()
    }
    val base = "http://127.0.0.1:${server.address.port}"

    val waits = CopyOnWriteArrayList<Long>()

    fun client(root: String = "Obscura", knownRootId: String? = null, accessToken: (String?) -> String = { token }) =
        DriveBackend(accessToken, root, "$base/files", "$base/upload", knownRootId, sleep = { waits += it })

    override fun close() = server.stop(0)

    fun named(name: String): List<Stored> = synchronized(this) { stored.values.filter { it.name == name } }

    fun add(name: String, parent: String?, data: ByteArray = ByteArray(0), mimeType: String = "application/octet-stream"): Stored = synchronized(this) {
        store(mapOf("id" to next("made"), "name" to name, "mimeType" to mimeType, "parents" to listOfNotNull(parent)), data)
    }

    private fun next(prefix: String) = "$prefix${++counter}"

    // ── the server ──────────────────────────────────────────────────────────

    private fun serve(exchange: HttpExchange) {
        val method = exchange.requestHeaders.getFirst("X-HTTP-Method-Override") ?: exchange.requestMethod
        val path = exchange.requestURI.path
        val query = exchange.requestURI.rawQuery.orEmpty().split("&").filter { "=" in it }.associate {
            it.substringBefore("=") to URLDecoder.decode(it.substringAfter("="), "UTF-8")
        }
        val line = "$method $path ${query.entries.joinToString("&") { "${it.key}=${it.value}" }}"
        // Always read the body first. Answering a large upload without doing so resets the connection.
        val body = exchange.requestBody.readBytes()
        val range = exchange.requestHeaders.getFirst("Content-Range")
        requests += if (range == null) line else "$line [$range, ${body.size} bytes]"
        onRequest(line)

        val trouble = synchronized(this) { troubles.firstOrNull { it.times > 0 && it.on.containsMatchIn(requests.last()) }?.also { it.times-- } }
        val answer = if (trouble != null && !trouble.landed) null else synchronized(this) { answer(method, path, query, body, exchange) }
        if (trouble == null) return send(exchange, answer!!)
        if (trouble.status == 0) return exchange.close()
        send(exchange, Answer(trouble.status, errorBody(trouble.status, trouble.reason), listOfNotNull(trouble.retryAfter?.let { "Retry-After" to it }).toMap()))
    }

    private fun send(exchange: HttpExchange, answer: Answer) {
        answer.headers.forEach { (key, value) -> exchange.responseHeaders.add(key, value) }
        exchange.sendResponseHeaders(answer.status, if (answer.body.isEmpty()) -1L else answer.body.size.toLong())
        if (answer.body.isNotEmpty()) exchange.responseBody.use { it.write(answer.body) }
        exchange.close()
    }

    private fun errorBody(code: Int, reason: String) =
        """{"error":{"errors":[{"domain":"global","reason":"$reason","message":"$reason"}],"code":$code,"message":"$reason"}}""".toByteArray()

    private fun refuse(code: Int, reason: String) = Answer(code, errorBody(code, reason))

    private fun json(value: Map<String, Any?>) = Answer(200, ObscuraJson.write(value).toByteArray(), mapOf("Content-Type" to "application/json"))

    private fun describe(file: Stored) = json(fields(file))

    /** What is in a deleted folder counts as deleted as well. */
    private fun isTrashed(file: Stored): Boolean = file.trashed || file.parents.any { parent -> stored[parent]?.let(::isTrashed) == true }

    private fun fields(file: Stored) = mapOf(
        "id" to file.id, "name" to file.name, "mimeType" to file.mimeType, "size" to file.data.size.toString(), "trashed" to isTrashed(file),
        "createdTime" to file.createdTime, "modifiedTime" to file.createdTime, "parents" to file.parents.toList(), "headRevisionId" to file.head,
    )

    private fun parse(body: ByteArray) = ObscuraJson.parseObject(String(body, Charsets.UTF_8))

    /** Create a file from its metadata. Null when a parent does not exist. */
    private fun store(metadata: Map<String, Any?>, data: ByteArray): Stored {
        @Suppress("UNCHECKED_CAST")
        val parents = (metadata["parents"] as? List<String>).orEmpty().toMutableSet()
        val time = Instant.ofEpochSecond(1_700_000_000L + ++counter).toString()
        return Stored(metadata["id"] as String, metadata["name"] as String, metadata["mimeType"] as String, parents, time, hideNewFor).also {
            stored[it.id] = it
            setContent(it, data)
        }
    }

    private fun setContent(file: Stored, data: ByteArray) {
        file.data = data
        file.head = next("rev")
        file.revisions[file.head] = data
    }

    private fun checkCreate(metadata: Map<String, Any?>): Answer? {
        val id = metadata["id"] as? String ?: return refuse(400, "a create without an id cannot be repeated safely")
        if (id !in issued) return refuse(400, "this id was not made by generateIds")
        if (id in stored) return refuse(409, "fileIdInUse")
        @Suppress("UNCHECKED_CAST")
        if ((metadata["parents"] as? List<String>).orEmpty().any { it !in stored }) return refuse(404, "notFound")
        return null
    }

    private fun answer(method: String, path: String, query: Map<String, String>, body: ByteArray, exchange: HttpExchange): Answer {
        // Google's guide sends the pieces of an upload without a token: the session address is the permission.
        if (!path.startsWith("/session/") && exchange.requestHeaders.getFirst("Authorization") != "Bearer $token") {
            return refuse(401, "authError")
        }
        val id = path.split("/").getOrNull(2).orEmpty()
        return when {
            path.startsWith("/session/") -> piece(sessions[id], exchange.requestHeaders.getFirst("Content-Range"), body)
            path == "/files/generateIds" -> json(mapOf("ids" to List(query.getValue("count").toInt()) { next("gen").also(issued::add) }))
            path == "/files" && method == "GET" -> list(query)
            path == "/files" && method == "POST" -> parse(body).let { checkCreate(it) ?: describe(store(it, ByteArray(0))) }
            path == "/upload" && query["uploadType"] == "multipart" -> multipart(body, exchange.requestHeaders.getFirst("Content-Type"))
            path == "/upload" && query["uploadType"] == "resumable" ->
                parse(body).let { checkCreate(it) ?: start(Session(it, null, exchange.requestHeaders.getFirst("X-Upload-Content-Length").toLong())) }
            id !in stored -> refuse(404, "notFound")
            path.startsWith("/upload/") && query["uploadType"] == "resumable" && method == "PATCH" ->
                start(Session(null, id, exchange.requestHeaders.getFirst("X-Upload-Content-Length").toLong()))
            path.startsWith("/upload/") && query["uploadType"] == "media" && method == "PATCH" ->
                stored.getValue(id).let { setContent(it, body); describe(it) }
            path.endsWith("/revisions") && method == "GET" -> page(stored.getValue(id).revisions.keys.toList().asReversed(), query, "revisions") { mapOf("id" to it) }
            "/revisions/" in path && method == "DELETE" -> stored.getValue(id).let {
                val revision = path.substringAfterLast("/")
                if (revision == it.head) refuse(400, "cannotDeleteHead")
                else if (it.revisions.remove(revision) == null) refuse(404, "notFound") else Answer(204)
            }
            method == "GET" && query["alt"] == "media" -> media(stored.getValue(id).data, exchange.requestHeaders.getFirst("Range"))
            method == "GET" -> describe(stored.getValue(id))
            method == "PATCH" -> stored.getValue(id).let { file ->
                query["addParents"]?.let { if (it !in stored) return refuse(404, "notFound") else file.parents += it }
                query["removeParents"]?.let { if (!file.parents.remove(it)) return refuse(403, "parentNotFound") }
                (parse(body)["name"] as? String)?.let { file.name = it }
                describe(file)
            }
            method == "DELETE" -> Answer(204).also { stored.remove(id) }
            else -> refuse(404, "no route for $method $path")
        }
    }

    private fun list(query: Map<String, String>): Answer {
        val q = query.getValue("q")
        fun quoted(pattern: String) = Regex(pattern).find(q)?.groupValues?.get(1)?.replace(Regex("\\\\(.)"), "$1")
        val parent = quoted("'((?:[^'\\\\]|\\\\.)*)' in parents")
        val name = quoted("name='((?:[^'\\\\]|\\\\.)*)'")
        val mimeType = quoted("mimeType='([^']*)'")
        if (parent != null && parent !in stored) return refuse(404, "notFound")
        val visible = stored.values.filter { if (it.hiddenFor > 0) { it.hiddenFor--; false } else true }
        // Newest first: a client that takes the first one gets the wrong one.
        val found = visible.reversed().filter {
            !isTrashed(it) && (parent == null || parent in it.parents) && (name == null || it.name == name) && (mimeType == null || it.mimeType == mimeType)
        }
        return page(found, query, "files", ::fields)
    }

    private fun <T> page(all: List<T>, query: Map<String, String>, field: String, describe: (T) -> Map<String, Any?>): Answer {
        val from = query["pageToken"]?.toInt() ?: 0
        val to = minOf(all.size, from + minOf(pageLimit, query["pageSize"]?.toInt() ?: 100))
        val more = if (to < all.size) mapOf("nextPageToken" to "$to") else emptyMap()
        return json(mapOf(field to all.subList(from, to).map(describe)) + more)
    }

    private fun media(data: ByteArray, range: String?): Answer {
        if (range == null) return Answer(200, data)
        val (from, to) = Regex("bytes=(\\d+)-(\\d+)").find(range)!!.destructured
        if (from.toLong() >= data.size) return refuse(416, "requestedRangeNotSatisfiable")
        val end = minOf(to.toLong() + 1, data.size.toLong()).toInt()
        return Answer(206, data.copyOfRange(from.toInt(), end), mapOf("Content-Range" to "bytes $from-${end - 1}/${data.size}"))
    }

    private fun multipart(body: ByteArray, contentType: String): Answer {
        val boundary = "--" + contentType.substringAfter("boundary=")
        // Split as bytes. Decoding ciphertext as text and encoding it again corrupts everything above 0x7F.
        val text = String(body, Charsets.ISO_8859_1)
        val parts = text.split(boundary).drop(1).dropLast(1).map { it.substringAfter("\r\n\r\n").removeSuffix("\r\n") }
        if (body.size > 6 * 1024 * 1024) return refuse(413, "tooLargeForMultipart")
        val metadata = parse(parts[0].toByteArray(Charsets.ISO_8859_1))
        return checkCreate(metadata) ?: describe(store(metadata, parts[1].toByteArray(Charsets.ISO_8859_1)))
    }

    private fun start(session: Session): Answer = next("sess").let {
        sessions[it] = session
        Answer(200, headers = mapOf("Location" to "$base/session/$it"))
    }

    fun forgetSessions() = synchronized(this) { sessions.clear() }

    private fun piece(session: Session?, range: String?, body: ByteArray): Answer {
        if (session == null) return refuse(404, "sessionExpired")
        session.done?.let { return describe(it) }
        val received = session.received
        val exact = Regex("bytes (\\d+)-(\\d+)/(\\d+)").find(range.orEmpty())
        if (exact != null) {
            val (from, to, total) = exact.destructured.toList().map { it.toLong() }
            if (total != session.total || to - from + 1 != body.size.toLong()) return refuse(400, "contentRangeDoesNotFit")
            if (to + 1 < total && body.size % (256 * 1024) != 0) return refuse(400, "pieceIsNoMultipleOf256K")
            if (from == received.size().toLong()) {
                val take = minOf(body.size, acceptAtMost)
                received.write(body, 0, take)
            }
        }
        if (received.size().toLong() < session.total) {
            return Answer(308, headers = if (received.size() == 0) emptyMap() else mapOf("Range" to "bytes=0-${received.size() - 1}"))
        }
        val file = session.target?.let { stored.getValue(it).also { file -> setContent(file, received.toByteArray()) } }
            ?: store(session.metadata!!, received.toByteArray())
        session.done = file
        return describe(file)
    }
}
