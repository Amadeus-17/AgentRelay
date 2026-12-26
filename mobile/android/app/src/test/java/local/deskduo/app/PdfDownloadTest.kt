package local.deskduo.app

import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.CRC32

class PdfDownloadTest {
    private val session = GatewaySession(
        "PC",
        "https://pc.example.ts.net:4546/",
        "session=synthetic",
        0,
        fingerprint = "a".repeat(64),
    )
    private val path = "D:/Test/论文 图表 #100%.PDF"

    @Test fun onlyUsesThePairedComputerAndEscapesPathSegments() {
        val task = PdfDownload(session.origin, path)
        val request = task.request.request(session.copy(lanRoute = "https://192.168.1.2:4547/"))
        assertEquals("192.168.1.2", request.url.host)
        assertEquals(listOf("api", "file-preview", "content") + path.split('/'), request.url.pathSegments)
        assertNull(request.url.fragment)
        assertNull(request.url.query)
        assertEquals("application/pdf", request.header("Accept"))
        assertEquals("identity", request.header("Accept-Encoding"))
        assertEquals(session.cookie, request.header("Cookie"))
        assertThrows(HistoryMediaFailure::class.java) {
            task.request.request(session.copy(origin = "https://other.example.ts.net/"))
        }
        for (bad in listOf(
            "E:/../secret.pdf", "E:/secret.pdf:stream", "https://example.org/f.pdf",
            "file://remote/a.pdf", "E:/report.pdf.bat", "//remote/f.pdf", "D:/fake.png", "D:/sub\\file.pdf",
        )) {
            assertThrows(HistoryMediaFailure::class.java) { PdfDownload(session.origin, bad) }
        }
    }

    private fun response(bytes: ByteArray, code: Int = 200, mime: String = "application/pdf", length: Long? = null): Response {
        val body = if (length == null) bytes.toResponseBody(mime.toMediaType()) else object : ResponseBody() {
            private val buffer = Buffer().write(bytes)
            override fun contentType() = mime.toMediaType()
            override fun contentLength() = length
            override fun source() = buffer
        }
        return Response.Builder().protocol(Protocol.HTTP_1_1).code(code).message("fixture")
            .request(Request.Builder().url(session.origin).build()).body(body).build()
    }

    @Test fun largeFilesAreStreamedAndTheSignatureIsPreserved() {
        val bytes = ByteArray(22 * 1024 * 1024)
        "%PDF-1.7".toByteArray().copyInto(bytes)
        var n = 0
        var previous = -1
        val output = object : OutputStream() {
            override fun write(b: Int) = error("unbuffered")
            override fun write(b: ByteArray, off: Int, len: Int) {
                if (n == 0) assertEquals("%PDF-", String(b, off, 5))
                assertTrue(len in 1..65536)
                n += len
            }
        }
        response(bytes).use {
            copyVerifiedPdf(it, output, bytes.size.toLong(), progress = { p ->
                assertTrue(p > previous)
                previous = p
            })
        }
        assertEquals(bytes.size, n)
        assertEquals(100, previous)
    }

    @Test fun invalidOrIncompleteDownloadsFailAndCancellationStopsTheCopy() {
        val data = "%PDF-1.7 test".toByteArray()
        for (bad in listOf(
            response(data, 401), response(data, 403), response(data, 404), response(data, 206),
            response(data, mime = "text/html"), response("HTML page".toByteArray()),
            response(data, length = 45L), response(data, length = 7L),
        )) {
            bad.use { assertThrows(HistoryMediaFailure::class.java) { copyVerifiedPdf(it, ByteArrayOutputStream(), 1024) } }
        }
        response(data).use { assertThrows(HistoryMediaFailure::class.java) { copyVerifiedPdf(it, ByteArrayOutputStream(), 2) } }
        val task = PdfDownload(session.origin, path)
        task.cancel()
        val output = ByteArrayOutputStream()
        response(data, length = -1L).use {
            assertThrows(HistoryMediaFailure::class.java) { copyVerifiedPdf(it, output, 1024, task::checkActive) }
        }
        assertEquals(0, output.size())
    }

    // --- Synthetic Embedded HTTP Server & Payload Generators ---

    private data class CapturedHttpRequest(
        val method: String,
        val target: String,
        val headers: Map<String, String>,
    )

    private class SyntheticMediaServer(
        private val handler: (attemptIndex: Int, request: CapturedHttpRequest, socket: Socket, out: OutputStream) -> Unit,
    ) : AutoCloseable {
        private val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val closed = AtomicBoolean(false)
        private val pool = Executors.newCachedThreadPool()
        private val counter = AtomicInteger(0)
        val requests = CopyOnWriteArrayList<CapturedHttpRequest>()
        val port: Int get() = server.localPort
        val baseUrl: String get() = "http://127.0.0.1:$port"

        init {
            pool.execute {
                while (!closed.get()) {
                    val socket = try {
                        server.accept()
                    } catch (_: Exception) {
                        break
                    }
                    pool.execute { handleClient(socket) }
                }
            }
        }

        private fun handleClient(socket: Socket) {
            socket.use { sock ->
                sock.soTimeout = 10_000
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.ISO_8859_1))
                val requestLine = reader.readLine() ?: return
                val parts = requestLine.split(' ')
                if (parts.size < 2) return
                val headers = linkedMapOf<String, String>()
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    val sep = line.indexOf(':')
                    if (sep > 0) {
                        headers[line.substring(0, sep).trim().lowercase()] = line.substring(sep + 1).trim()
                    }
                }
                val captured = CapturedHttpRequest(parts[0], parts[1], headers)
                requests.add(captured)
                val index = counter.incrementAndGet()
                try {
                    handler(index, captured, sock, sock.getOutputStream())
                } catch (_: Exception) {
                    // Expected when tests force RST / cancel stalled sockets.
                }
            }
        }

        override fun close() {
            closed.set(true)
            runCatching { server.close() }
            pool.shutdownNow()
        }
    }

    private fun syntheticPdf(sizeBytes: Int, marker: String = "SYNTHETIC-PDF"): ByteArray {
        val header = "%PDF-1.7\n% $marker\n".toByteArray(Charsets.US_ASCII)
        val trailer = "\n%%EOF\n".toByteArray(Charsets.US_ASCII)
        require(sizeBytes > header.size + trailer.size)
        val out = ByteArray(sizeBytes)
        header.copyInto(out, 0)
        var seed = 0x5EED1234
        for (i in header.size until sizeBytes - trailer.size) {
            seed = seed * 1664525 + 1013904223
            out[i] = (32 + ((seed ushr 24) % 90)).toByte()
        }
        trailer.copyInto(out, sizeBytes - trailer.size)
        return out
    }

    /** Valid PNG signature + IHDR + synthetic IDAT + IEND with valid CRC32 checksums. */
    private fun syntheticPng(approxSizeBytes: Int): ByteArray {
        val out = ByteArrayOutputStream(approxSizeBytes + 128)
        // Standard 8-byte PNG signature
        out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
        fun writeChunk(type: String, data: ByteArray) {
            val typeBytes = type.toByteArray(Charsets.US_ASCII)
            out.write(ByteBuffer.allocate(4).putInt(data.size).array())
            out.write(typeBytes)
            out.write(data)
            val crc = CRC32()
            crc.update(typeBytes)
            crc.update(data)
            out.write(ByteBuffer.allocate(4).putInt(crc.value.toInt()).array())
        }
        // IHDR: 64x64, bitDepth=8, colorType=2 (RGB), compression=0, filter=0, interlace=0
        val ihdr = ByteBuffer.allocate(13)
            .putInt(64).putInt(64).put(8).put(2).put(0).put(0).put(0).array()
        writeChunk("IHDR", ihdr)
        val payloadLen = (approxSizeBytes - 64).coerceAtLeast(32)
        val idat = ByteArray(payloadLen) { i -> ((i * 37 + 17) and 0xFF).toByte() }
        writeChunk("IDAT", idat)
        writeChunk("IEND", ByteArray(0))
        return out.toByteArray()
    }

    private fun verifySyntheticPdf(file: File): ByteArray {
        val data = file.readBytes()
        val head = String(data, 0, minOf(5, data.size), Charsets.US_ASCII)
        val tail = String(data, (data.size - 32).coerceAtLeast(0), minOf(32, data.size), Charsets.US_ASCII)
        if (head != "%PDF-" || !tail.contains("%%EOF")) {
            throw MediaTransferException(
                media = MediaTransferKind.PDF,
                stage = MediaTransferStage.DECODE,
                reason = MediaFailureReason.DECODE_FAILED,
                bytesRead = data.size.toLong(),
                totalBytes = data.size.toLong(),
            )
        }
        return data
    }

    private fun verifySyntheticPng(bytes: ByteArray): Pair<Int, Int> {
        val sig = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        if (bytes.size < 33 || !bytes.copyOfRange(0, 8).contentEquals(sig)) {
            throw MediaTransferException(
                media = MediaTransferKind.IMAGE,
                stage = MediaTransferStage.DECODE,
                reason = MediaFailureReason.DECODE_FAILED,
                bytesRead = bytes.size.toLong(),
                totalBytes = bytes.size.toLong(),
            )
        }
        val ihdrType = String(bytes, 12, 4, Charsets.US_ASCII)
        if (ihdrType != "IHDR") {
            throw MediaTransferException(
                media = MediaTransferKind.IMAGE,
                stage = MediaTransferStage.DECODE,
                reason = MediaFailureReason.DECODE_FAILED,
                bytesRead = bytes.size.toLong(),
                totalBytes = bytes.size.toLong(),
            )
        }
        val width = ByteBuffer.wrap(bytes, 16, 4).int
        val height = ByteBuffer.wrap(bytes, 20, 4).int
        return width to height
    }

    private fun testClient(readTimeoutSec: Long = 30L): OkHttpClient = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(readTimeoutSec, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build()

    private fun writeHeaders(out: OutputStream, statusLine: String, headers: Map<String, String>) {
        val text = buildString {
            append("HTTP/1.1 ").append(statusLine).append("\r\n")
            for ((k, v) in headers) append(k).append(": ").append(v).append("\r\n")
            append("Connection: close\r\n\r\n")
        }
        out.write(text.toByteArray(Charsets.ISO_8859_1))
        out.flush()
    }

    private fun parseRangeStart(header: String?): Long? {
        val match = Regex("^bytes=(\\d+)-$").matchEntire(header?.trim().orEmpty()) ?: return null
        return match.groupValues[1].toLongOrNull()
    }

    private fun newTempDir(): File = Files.createTempDirectory("deskduo-media-test-").toFile()

    // --- 1. Slow Drip Transfer (Sub-1% Byte Progress, Immediate Stage Progression) ---

    @Test fun slowDripTransferEmitsImmediateStagesAndSubOnePercentByteProgressForPdfAndPng() {
        // First verify exact 21.3 MB formatting (09:24 incident size class) never freezes at bare 0% once bytes arrive.
        val total21Mb = 21_334_397L
        val firstChunkProgress = MediaTransferProgress(
            media = MediaTransferKind.PDF,
            stage = MediaTransferStage.TRANSFER,
            bytesRead = 131_072L,
            totalBytes = total21Mb,
        )
        assertEquals("传输中 · 128 KB / 20.3 MB · 0.6%", firstChunkProgress.formatStatus())
        val tinyChunkProgress = firstChunkProgress.copy(bytesRead = 4_096L)
        assertEquals("传输中 · 4 KB / 20.3 MB · <0.1%", tinyChunkProgress.formatStatus())

        val pdfPayload = syntheticPdf(2 * 1024 * 1024 + 256 * 1024) // 2.25 MB synthetic PDF
        val pngPayload = syntheticPng(1_071_173) // ~1.07 MB synthetic PNG (same order as 09:24 incident)
        val tempDir = newTempDir()
        val client = testClient()
        val recorder = MediaTransferRecorder()

        try {
            SyntheticMediaServer { _, req, _, out ->
                val isPng = req.target.startsWith("/api/local-image")
                val body = if (isPng) pngPayload else pdfPayload
                val mime = if (isPng) "image/png" else "application/pdf"
                writeHeaders(
                    out,
                    "200 OK",
                    mapOf(
                        "Content-Type" to mime,
                        "Content-Length" to body.size.toString(),
                        "Accept-Ranges" to "bytes",
                        "Last-Modified" to "Sat, 26 Dec 2026 09:24:30 GMT",
                    ),
                )
                // Slow drip in small 16 KB chunks to prove progress updates well before 1%.
                var offset = 0
                val step = 16 * 1024
                while (offset < body.size) {
                    val len = minOf(step, body.size - offset)
                    out.write(body, offset, len)
                    out.flush()
                    offset += len
                    if (offset <= 64 * 1024) Thread.sleep(15)
                }
            }.use { server ->
                val pdfProgresses = CopyOnWriteArrayList<MediaTransferProgress>()
                val pdfTask = PdfDownload(session.origin, path)
                val downloadedPdf = pdfTask.downloadResumable(
                    directory = tempDir,
                    initialRoute = server.baseUrl,
                    policy = MediaTransferPolicy(
                        stallTimeoutMs = 5_000L,
                        watchdogPollMs = 25L,
                        progressMinIntervalMs = 0L,
                        progressMinBytesDelta = 16L * 1024L,
                        chunkBytes = 16 * 1024,
                    ),
                    recorder = recorder,
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/file-preview/content/synthetic.pdf")
                            .header("Accept", "application/pdf").build()
                    },
                    onProgress = { pdfProgresses.add(it) },
                    decode = { file, _ ->
                        val bytes = verifySyntheticPdf(file)
                        file.delete()
                        bytes
                    },
                )
                assertArrayEquals(pdfPayload, downloadedPdf)
                val stages = pdfProgresses.map { it.stage }.distinct()
                assertEquals(
                    listOf(
                        MediaTransferStage.REQUEST,
                        MediaTransferStage.TTFB,
                        MediaTransferStage.TRANSFER,
                        MediaTransferStage.DECODE,
                    ),
                    stages,
                )
                val subOnePercent = pdfProgresses.firstOrNull {
                    it.stage == MediaTransferStage.TRANSFER && it.bytesRead in 1L until (pdfPayload.size / 100L)
                }
                assertNotNull("Must emit sub-1% byte progress right from first chunk", subOnePercent)
                val formatted = subOnePercent!!.formatStatus()
                assertTrue("Formatted status should show KB/MB and decimal percent: $formatted", formatted.contains("KB") && !formatted.endsWith("· 0%"))

                // Verify PNG slow-drip transfer stages & byte-exact decode as well.
                val pngProgresses = CopyOnWriteArrayList<MediaTransferProgress>()
                val decodedSize = downloadResumableImage(
                    initialRoute = server.baseUrl,
                    policy = MediaTransferPolicy(
                        stallTimeoutMs = 5_000L,
                        watchdogPollMs = 25L,
                        progressMinIntervalMs = 0L,
                        progressMinBytesDelta = 16L * 1024L,
                        chunkBytes = 16 * 1024,
                    ),
                    recorder = recorder,
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/local-image?path=synthetic.png").build()
                    },
                    onProgress = { pngProgresses.add(it) },
                    decode = { bytes, mime ->
                        assertEquals("image/png", mime)
                        assertArrayEquals(pngPayload, bytes)
                        verifySyntheticPng(bytes)
                    },
                )
                assertEquals(64 to 64, decodedSize)
                assertEquals(
                    listOf(
                        MediaTransferStage.REQUEST,
                        MediaTransferStage.TTFB,
                        MediaTransferStage.TRANSFER,
                        MediaTransferStage.DECODE,
                    ),
                    pngProgresses.map { it.stage }.distinct(),
                )
                val records = recorder.snapshot()
                assertEquals(2, records.size)
                assertEquals("ok", records[0].outcome)
                assertEquals(pdfPayload.size.toLong(), records[0].bytesRead)
                assertEquals("ok", records[1].outcome)
                assertEquals(pngPayload.size.toLong(), records[1].bytesRead)
            }
        } finally {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 2. Mid-Stream Stall & TTFB Stall Watchdog ---

    @Test fun midStreamStallAndTtfbStallAreCaughtByActiveWatchdogWithStageAndBytes() {
        val pdfPayload = syntheticPdf(1024 * 1024) // 1 MB
        val stallAfter = 131_072 // 128 KB
        val tempDir = newTempDir()
        // Intentionally long OkHttp readTimeout (30s) to PROVE our active stall watchdog unblocks in ~200ms!
        val client = testClient(readTimeoutSec = 30L)
        val recorder = MediaTransferRecorder()
        val releaseStall = CountDownLatch(1)

        try {
            SyntheticMediaServer { _, req, _, out ->
                if (req.target.contains("ttfb-hang")) {
                    // Accept request headers, then stay silent without sending response headers.
                    releaseStall.await(5, TimeUnit.SECONDS)
                    return@SyntheticMediaServer
                }
                val start = parseRangeStart(req.headers["range"]) ?: 0L
                if (start == 0L) {
                    writeHeaders(
                        out,
                        "200 OK",
                        mapOf(
                            "Content-Type" to "application/pdf",
                            "Content-Length" to pdfPayload.size.toString(),
                            "Accept-Ranges" to "bytes",
                            "Last-Modified" to "Sat, 26 Dec 2026 09:24:00 GMT",
                        ),
                    )
                    out.write(pdfPayload, 0, stallAfter)
                    out.flush()
                    // Freeze TCP stream silently without closing or sending RST!
                    releaseStall.await(5, TimeUnit.SECONDS)
                } else {
                    // Second attempt also stalls immediately after 206 headers so terminal failure surfaces cleanly.
                    writeHeaders(
                        out,
                        "206 Partial Content",
                        mapOf(
                            "Content-Type" to "application/pdf",
                            "Content-Range" to "bytes $start-${pdfPayload.size - 1}/${pdfPayload.size}",
                            "Content-Length" to (pdfPayload.size - start).toString(),
                            "Accept-Ranges" to "bytes",
                            "Last-Modified" to "Sat, 26 Dec 2026 09:24:00 GMT",
                        ),
                    )
                    releaseStall.await(5, TimeUnit.SECONDS)
                }
            }.use { server ->
                val fastPolicy = MediaTransferPolicy(
                    ttfbTimeoutMs = 220L,
                    stallTimeoutMs = 220L,
                    watchdogPollMs = 25L,
                    maxRetries = 1,
                    retryDelaysMs = listOf(10L),
                )

                // 2a: Mid-stream transfer stall after 128 KB.
                val t0 = System.currentTimeMillis()
                val pdfTask = PdfDownload(session.origin, path)
                val stallError = assertThrows(MediaTransferException::class.java) {
                    pdfTask.downloadResumable(
                        directory = tempDir,
                        initialRoute = server.baseUrl,
                        policy = fastPolicy,
                        recorder = recorder,
                        clientForRoute = { client },
                        requestForRoute = { origin ->
                            Request.Builder().url("$origin/api/file-preview/content/stalled.pdf").build()
                        },
                        decode = { file, _ -> file.readBytes() },
                    )
                }
                val elapsed = System.currentTimeMillis() - t0
                assertTrue("Watchdog should catch stall quickly (<4s), took ${elapsed}ms", elapsed < 4_000L)
                assertEquals(MediaTransferStage.TRANSFER, stallError.stage)
                assertEquals(MediaFailureReason.TRANSFER_STALL, stallError.reason)
                assertEquals(stallAfter.toLong(), stallError.bytesRead)
                assertEquals(pdfPayload.size.toLong(), stallError.totalBytes)
                assertTrue(stallError.canResume)
                assertTrue("Error should name stage, bytes and stall cause: ${stallError.message}",
                    stallError.message!!.contains("传输中") && stallError.message!!.contains("128 KB"))
                // Partial file is preserved for manual retry while dialog remains open, then deleted on cancel().
                assertTrue(pdfTask.hasResumablePartial())
                pdfTask.cancel()
                assertFalse(pdfTask.hasResumablePartial())

                // 2b: TTFB stall before any response headers arrive.
                val ttfbTask = PdfDownload(session.origin, path)
                val ttfbError = assertThrows(MediaTransferException::class.java) {
                    ttfbTask.downloadResumable(
                        directory = tempDir,
                        initialRoute = server.baseUrl,
                        policy = fastPolicy.copy(maxRetries = 0),
                        recorder = recorder,
                        clientForRoute = { client },
                        requestForRoute = { origin ->
                            Request.Builder().url("$origin/api/file-preview/content/ttfb-hang.pdf").build()
                        },
                        decode = { file, _ -> file.readBytes() },
                    )
                }
                assertEquals(MediaTransferStage.TTFB, ttfbError.stage)
                assertEquals(MediaFailureReason.TTFB_TIMEOUT, ttfbError.reason)
                assertEquals(0L, ttfbError.bytesRead)
                assertTrue(ttfbError.message!!.contains("等待首字节"))
            }
        } finally {
            releaseStall.countDown()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 3. Mid-Stream TCP Reset -> Automatic Idempotent HTTP Range Resume + Validator Safety ---

    @Test fun midStreamTcpResetAutomaticallyResumesViaHttpRangeToByteExactFile() {
        val pdfPayload = syntheticPdf(2 * 1024 * 1024 + 512 * 1024) // 2.5 MB synthetic PDF
        val pngPayload = syntheticPng(1_100_000) // 1.1 MB synthetic PNG
        val pdfCutAt = 393_216 // 384 KB
        val pngCutAt = 262_144 // 256 KB
        val tempDir = newTempDir()
        val client = testClient()
        val recorder = MediaTransferRecorder()
        val pdfLastMod = "Sat, 26 Dec 2026 09:24:00 GMT"
        val pngEtag = "\"synthetic-png-v1\""

        try {
            // 3a: PDF TCP reset mid-stream -> resumes via Range: bytes=<received>- without If-Range (compatible with AgentRelay gateway).
            SyntheticMediaServer { attempt, req, sock, out ->
                val start = parseRangeStart(req.headers["range"]) ?: 0L
                if (attempt == 1) {
                    writeHeaders(
                        out,
                        "200 OK",
                        mapOf(
                            "Content-Type" to "application/pdf",
                            "Content-Length" to pdfPayload.size.toString(),
                            "Accept-Ranges" to "bytes",
                            "Last-Modified" to pdfLastMod,
                        ),
                    )
                    out.write(pdfPayload, 0, pdfCutAt)
                    out.flush()
                    // Brief pause so headers + body bytes reach the client before hard kernel TCP RST fires.
                    Thread.sleep(20)
                    sock.setSoLinger(true, 0)
                    sock.close()
                } else {
                    writeHeaders(
                        out,
                        "206 Partial Content",
                        mapOf(
                            "Content-Type" to "application/pdf",
                            "Content-Range" to "bytes $start-${pdfPayload.size - 1}/${pdfPayload.size}",
                            "Content-Length" to (pdfPayload.size - start).toString(),
                            "Accept-Ranges" to "bytes",
                            "Last-Modified" to pdfLastMod,
                        ),
                    )
                    out.write(pdfPayload, start.toInt(), pdfPayload.size - start.toInt())
                    out.flush()
                }
            }.use { server ->
                val progresses = CopyOnWriteArrayList<MediaTransferProgress>()
                val pdfTask = PdfDownload(session.origin, path)
                val result = pdfTask.downloadResumable(
                    directory = tempDir,
                    initialRoute = server.baseUrl,
                    policy = MediaTransferPolicy(maxRetries = 2, retryDelaysMs = listOf(10L, 10L)),
                    recorder = recorder,
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/file-preview/content/reset.pdf").build()
                    },
                    onProgress = { progresses.add(it) },
                    decode = { file, _ ->
                        val bytes = verifySyntheticPdf(file)
                        file.delete()
                        bytes
                    },
                )
                assertArrayEquals(pdfPayload, result)
                assertEquals(2, server.requests.size)
                assertNull(server.requests[0].headers["range"])
                val resumedFrom = parseRangeStart(server.requests[1].headers["range"])
                assertNotNull("Second attempt must carry Range resume header", resumedFrom)
                assertTrue("Resumed offset ($resumedFrom) must be within 1..$pdfCutAt", resumedFrom!! in 1L..pdfCutAt.toLong())
                assertNull("Without strong ETag, omit If-Range so AgentRelay sendOpenedFile serves 206", server.requests[1].headers["if-range"])
                assertTrue("Progress should report retrying state", progresses.any { it.retrying && it.bytesRead == resumedFrom })
                val rec = recorder.snapshot().last()
                assertEquals("ok", rec.outcome)
                assertEquals(2, rec.attempts)
                assertEquals(resumedFrom, rec.resumedBytes)
                assertEquals(pdfPayload.size.toLong(), rec.bytesRead)
            }

            // 3b: PNG TCP reset mid-stream with strong ETag -> sends Range + If-Range and completes byte-exact PNG.
            SyntheticMediaServer { attempt, req, sock, out ->
                val start = parseRangeStart(req.headers["range"]) ?: 0L
                if (attempt == 1) {
                    writeHeaders(
                        out,
                        "200 OK",
                        mapOf(
                            "Content-Type" to "image/png",
                            "Content-Length" to pngPayload.size.toString(),
                            "Accept-Ranges" to "bytes",
                            "ETag" to pngEtag,
                        ),
                    )
                    out.write(pngPayload, 0, pngCutAt)
                    out.flush()
                    Thread.sleep(20)
                    sock.setSoLinger(true, 0)
                    sock.close()
                } else {
                    writeHeaders(
                        out,
                        "206 Partial Content",
                        mapOf(
                            "Content-Type" to "image/png",
                            "Content-Range" to "bytes $start-${pngPayload.size - 1}/${pngPayload.size}",
                            "Content-Length" to (pngPayload.size - start).toString(),
                            "Accept-Ranges" to "bytes",
                            "ETag" to pngEtag,
                        ),
                    )
                    out.write(pngPayload, start.toInt(), pngPayload.size - start.toInt())
                    out.flush()
                }
            }.use { server ->
                val decoded = downloadResumableImage(
                    initialRoute = server.baseUrl,
                    policy = MediaTransferPolicy(maxRetries = 2, retryDelaysMs = listOf(10L)),
                    recorder = recorder,
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/local-image?path=reset.png").build()
                    },
                    decode = { bytes, mime ->
                        assertEquals("image/png", mime)
                        assertArrayEquals(pngPayload, bytes)
                        verifySyntheticPng(bytes)
                    },
                )
                assertEquals(64 to 64, decoded)
                assertEquals(2, server.requests.size)
                val pngResumed = parseRangeStart(server.requests[1].headers["range"])
                assertNotNull(pngResumed)
                assertTrue("PNG resumed offset ($pngResumed) must be within 1..$pngCutAt", pngResumed!! in 1L..pngCutAt.toLong())
                assertEquals(pngEtag, server.requests[1].headers["if-range"])
            }

            // 3c: Last-Modified changed mid-resume -> never splices stale bytes; cleanly restarts from byte 0.
            val versionA = syntheticPdf(256 * 1024, "VERSION-A")
            val versionB = syntheticPdf(256 * 1024, "VERSION-B")
            SyntheticMediaServer { attempt, req, sock, out ->
                val start = parseRangeStart(req.headers["range"]) ?: 0L
                when (attempt) {
                    1 -> {
                        writeHeaders(
                            out,
                            "200 OK",
                            mapOf(
                                "Content-Type" to "application/pdf",
                                "Content-Length" to versionA.size.toString(),
                                "Accept-Ranges" to "bytes",
                                "Last-Modified" to "Sat, 26 Dec 2026 09:24:00 GMT",
                            ),
                        )
                        out.write(versionA, 0, 65_536)
                        out.flush()
                        Thread.sleep(20)
                        sock.close()
                    }
                    2 -> {
                        // Server returns 206 with a NEW Last-Modified -> client must reject splice and restart full GET!
                        writeHeaders(
                            out,
                            "206 Partial Content",
                            mapOf(
                                "Content-Type" to "application/pdf",
                                "Content-Range" to "bytes $start-${versionB.size - 1}/${versionB.size}",
                                "Content-Length" to (versionB.size - start).toString(),
                                "Accept-Ranges" to "bytes",
                                "Last-Modified" to "Sat, 26 Dec 2026 09:25:00 GMT",
                            ),
                        )
                        out.write(versionB, start.toInt(), versionB.size - start.toInt())
                        out.flush()
                    }
                    else -> {
                        assertNull("Clean full restart must omit Range header", req.headers["range"])
                        writeHeaders(
                            out,
                            "200 OK",
                            mapOf(
                                "Content-Type" to "application/pdf",
                                "Content-Length" to versionB.size.toString(),
                                "Accept-Ranges" to "bytes",
                                "Last-Modified" to "Sat, 26 Dec 2026 09:25:00 GMT",
                            ),
                        )
                        out.write(versionB)
                        out.flush()
                    }
                }
            }.use { server ->
                val task = PdfDownload(session.origin, path)
                val result = task.downloadResumable(
                    directory = tempDir,
                    initialRoute = server.baseUrl,
                    policy = MediaTransferPolicy(maxRetries = 2, maxVersionResetRetries = 1, retryDelaysMs = listOf(10L)),
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/file-preview/content/changed.pdf").build()
                    },
                    decode = { file, _ ->
                        val bytes = verifySyntheticPdf(file)
                        file.delete()
                        bytes
                    },
                )
                assertArrayEquals("Must contain pure versionB without spliced versionA prefix", versionB, result)
                assertEquals(3, server.requests.size)
            }

            // 3d: Strict idempotency guard rejects non-GET requests (never replays send/approval POSTs!).
            assertThrows(IllegalStateException::class.java) {
                executeResumableMediaGet(
                    media = MediaTransferKind.PDF,
                    initialRoute = "http://127.0.0.1:1",
                    sink = MemoryMediaSink(1024),
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/send").post("{}".toRequestBody("application/json".toMediaType())).build()
                    },
                    validateMime = ::pdfMediaMime,
                    decode = { _, _, _ -> Unit },
                )
            }
        } finally {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 4. Simulated Network Switch / Abort & Manual Retry Recovery ---

    @Test fun simulatedNetworkSwitchAbortPreservesPartialBytesForManualRetryOnNewRoute() {
        val pdfPayload = syntheticPdf(1536 * 1024) // 1.5 MB
        val firstRouteBytes = 327_680 // 320 KB delivered before cellular/VPN handoff aborts the socket
        val tempDir = newTempDir()
        val client = testClient()
        val recorder = MediaTransferRecorder()
        val lastMod = "Sat, 26 Dec 2026 09:24:15 GMT"
        val holdAfterCut = CountDownLatch(1)

        try {
            // Route A ("5G/VPN") delivers 320 KB then stalls while Android ConnectivityManager cancels active reads.
            SyntheticMediaServer { _, _, _, out ->
                writeHeaders(
                    out,
                    "200 OK",
                    mapOf(
                        "Content-Type" to "application/pdf",
                        "Content-Length" to pdfPayload.size.toString(),
                        "Accept-Ranges" to "bytes",
                        "Last-Modified" to lastMod,
                    ),
                )
                out.write(pdfPayload, 0, firstRouteBytes)
                out.flush()
                holdAfterCut.await(5, TimeUnit.SECONDS)
            }.use { cellularServer ->
                // Route B ("LAN Wi-Fi") accepts Range resume cleanly after manual retry!
                SyntheticMediaServer { _, req, _, out ->
                    val start = parseRangeStart(req.headers["range"]) ?: 0L
                    writeHeaders(
                        out,
                        "206 Partial Content",
                        mapOf(
                            "Content-Type" to "application/pdf",
                            "Content-Range" to "bytes $start-${pdfPayload.size - 1}/${pdfPayload.size}",
                            "Content-Length" to (pdfPayload.size - start).toString(),
                            "Accept-Ranges" to "bytes",
                            "Last-Modified" to lastMod,
                        ),
                    )
                    out.write(pdfPayload, start.toInt(), pdfPayload.size - start.toInt())
                    out.flush()
                }.use { lanServer ->
                    val task = PdfDownload(session.origin, path)
                    val reached320Kb = CountDownLatch(1)
                    val activeCallRef = AtomicReference<Call?>(null)
                    val switchExec = Executors.newSingleThreadExecutor()
                    try {
                        // Simulate ConnectivityManager network switch cancelling the in-flight Call once 320 KB arrived.
                        switchExec.execute {
                            if (reached320Kb.await(5, TimeUnit.SECONDS)) {
                                activeCallRef.get()?.cancel()
                            }
                        }
                        val aborted = assertThrows(MediaTransferException::class.java) {
                            task.downloadResumable(
                                directory = tempDir,
                                initialRoute = cellularServer.baseUrl,
                                policy = MediaTransferPolicy(
                                    maxRetries = 0,
                                    stallTimeoutMs = 5_000L,
                                    progressMinIntervalMs = 0L,
                                    progressMinBytesDelta = 1L,
                                ),
                                recorder = recorder,
                                onCallChanged = { activeCallRef.set(it) },
                                clientForRoute = { client },
                                requestForRoute = { origin ->
                                    Request.Builder().url("$origin/api/file-preview/content/switch.pdf").build()
                                },
                                onProgress = { p ->
                                    if (p.stage == MediaTransferStage.TRANSFER && p.bytesRead >= firstRouteBytes) {
                                        reached320Kb.countDown()
                                    }
                                },
                                decode = { _, _ -> error("Should abort before decode") },
                            )
                        }
                        assertEquals(MediaTransferStage.TRANSFER, aborted.stage)
                        assertEquals(MediaFailureReason.NETWORK_CHANGED, aborted.reason)
                        assertEquals(firstRouteBytes.toLong(), aborted.bytesRead)
                        assertTrue(aborted.canResume)
                        assertTrue(task.hasResumablePartial())
                        assertTrue(aborted.message!!.contains("网络切换") && aborted.message!!.contains("320 KB"))

                        // User taps manual retry ("继续加载") after network settles on LAN Wi-Fi!
                        task.prepareForManualRetry()
                        val resumedBytes = task.downloadResumable(
                            directory = tempDir,
                            initialRoute = lanServer.baseUrl,
                            policy = MediaTransferPolicy(maxRetries = 1, retryDelaysMs = listOf(10L)),
                            recorder = recorder,
                            clientForRoute = { client },
                            requestForRoute = { origin ->
                                Request.Builder().url("$origin/api/file-preview/content/switch.pdf").build()
                            },
                            decode = { file, _ ->
                                val bytes = verifySyntheticPdf(file)
                                file.delete()
                                bytes
                            },
                        )
                        assertArrayEquals(pdfPayload, resumedBytes)
                        assertFalse(task.hasResumablePartial())
                        assertEquals(1, lanServer.requests.size)
                        assertEquals("bytes=$firstRouteBytes-", lanServer.requests[0].headers["range"])
                        assertEquals("ok", recorder.snapshot().last().outcome)
                        assertEquals(firstRouteBytes.toLong(), recorder.snapshot().last().resumedBytes)
                    } finally {
                        switchExec.shutdownNow()
                        task.cancel()
                    }
                }
            }
        } finally {
            holdAfterCut.countDown()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 5. Corrupt Payload Decode Failure & Non-Retryable 4xx (Zero Retry Loop) ---

    @Test fun corruptPayloadFailsInDecodeStageWithoutRetryAndClientErrorsNeverRetry() {
        val tempDir = newTempDir()
        val client = testClient()
        val recorder = MediaTransferRecorder()
        val unauthorizedHits = AtomicInteger(0)

        try {
            SyntheticMediaServer { _, req, _, out ->
                when {
                    req.target.contains("corrupt-pdf") -> {
                        val corrupt = "%PDF-1.7\nCORRUPT_TRUNCATED_BODY_WITHOUT_TRAILER".toByteArray(Charsets.US_ASCII)
                        writeHeaders(out, "200 OK", mapOf("Content-Type" to "application/pdf", "Content-Length" to corrupt.size.toString()))
                        out.write(corrupt)
                        out.flush()
                    }
                    req.target.contains("html-as-pdf") -> {
                        val html = "<html><body>Error</body></html>".toByteArray(Charsets.US_ASCII)
                        writeHeaders(out, "200 OK", mapOf("Content-Type" to "application/pdf", "Content-Length" to html.size.toString()))
                        out.write(html)
                        out.flush()
                    }
                    req.target.contains("corrupt-png") -> {
                        val badPng = "NOT_A_REAL_PNG_PAYLOAD_1234567890".toByteArray(Charsets.US_ASCII)
                        writeHeaders(out, "200 OK", mapOf("Content-Type" to "image/png", "Content-Length" to badPng.size.toString()))
                        out.write(badPng)
                        out.flush()
                    }
                    req.target.contains("status-401") -> writeHeaders(out, "401 Unauthorized", mapOf("Content-Length" to "0"))
                    req.target.contains("status-403") -> writeHeaders(out, "403 Forbidden", mapOf("Content-Length" to "0"))
                    req.target.contains("status-404") -> writeHeaders(out, "404 Not Found", mapOf("Content-Length" to "0"))
                }
            }.use { server ->
                val policy = MediaTransferPolicy(maxRetries = 3, retryDelaysMs = listOf(10L, 10L, 10L))

                // 5a: Corrupt PDF fails in DECODE stage with attempts == 1 and temp file cleaned up.
                val corruptTask = PdfDownload(session.origin, path)
                val decodeErr = assertThrows(MediaTransferException::class.java) {
                    corruptTask.downloadResumable(
                        directory = tempDir,
                        initialRoute = server.baseUrl,
                        policy = policy,
                        recorder = recorder,
                        clientForRoute = { client },
                        requestForRoute = { origin -> Request.Builder().url("$origin/corrupt-pdf.pdf").build() },
                        decode = { file, _ -> verifySyntheticPdf(file) },
                    )
                }
                assertEquals(MediaTransferStage.DECODE, decodeErr.stage)
                assertEquals(MediaFailureReason.DECODE_FAILED, decodeErr.reason)
                assertEquals(1, decodeErr.record?.attempts)
                assertFalse(decodeErr.canResume)
                assertFalse(corruptTask.hasResumablePartial())
                assertTrue(decodeErr.message!!.contains("解析渲染"))

                // 5b: HTML returned with application/pdf Content-Type fails magic check without retrying.
                val beforeHtml = server.requests.size
                val badMagicErr = assertThrows(MediaTransferException::class.java) {
                    PdfDownload(session.origin, path).downloadResumable(
                        directory = tempDir,
                        initialRoute = server.baseUrl,
                        policy = policy,
                        recorder = recorder,
                        clientForRoute = { client },
                        requestForRoute = { origin -> Request.Builder().url("$origin/html-as-pdf.pdf").build() },
                        decode = { file, _ -> verifySyntheticPdf(file) },
                    )
                }
                assertEquals(MediaTransferStage.DECODE, badMagicErr.stage)
                assertEquals(MediaFailureReason.INVALID_FORMAT, badMagicErr.reason)
                assertEquals(beforeHtml + 1, server.requests.size)

                // 5c: Corrupt PNG fails in DECODE stage without retrying.
                val beforePng = server.requests.size
                val badPngErr = assertThrows(MediaTransferException::class.java) {
                    downloadResumableImage(
                        initialRoute = server.baseUrl,
                        policy = policy,
                        recorder = recorder,
                        clientForRoute = { client },
                        requestForRoute = { origin -> Request.Builder().url("$origin/corrupt-png.png").build() },
                        decode = { bytes, _ -> verifySyntheticPng(bytes) },
                    )
                }
                assertEquals(MediaTransferStage.DECODE, badPngErr.stage)
                assertEquals(MediaFailureReason.DECODE_FAILED, badPngErr.reason)
                assertEquals(beforePng + 1, server.requests.size)

                // 5d: 401/403/404 never retry; 401 triggers onUnauthorized once.
                for ((endpoint, expectedReason, expectedStatus) in listOf(
                    Triple("status-401", MediaFailureReason.AUTH_EXPIRED, 401),
                    Triple("status-403", MediaFailureReason.FORBIDDEN, 403),
                    Triple("status-404", MediaFailureReason.NOT_FOUND, 404),
                )) {
                    val before = server.requests.size
                    val err = assertThrows(MediaTransferException::class.java) {
                        PdfDownload(session.origin, path).downloadResumable(
                            directory = tempDir,
                            initialRoute = server.baseUrl,
                            policy = policy,
                            recorder = recorder,
                            onUnauthorized = { unauthorizedHits.incrementAndGet() },
                            clientForRoute = { client },
                            requestForRoute = { origin -> Request.Builder().url("$origin/$endpoint").build() },
                            decode = { file, _ -> file.readBytes() },
                        )
                    }
                    assertEquals(expectedReason, err.reason)
                    assertEquals(expectedStatus, err.httpStatus)
                    assertEquals("HTTP $expectedStatus must never retry", before + 1, server.requests.size)
                }
                assertEquals(1, unauthorizedHits.get())
                assertEquals("All temp files should be cleaned up on non-resumable errors", 0, tempDir.listFiles()?.size ?: 0)
            }
        } finally {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 6. Zero-PII Diagnostic Privacy Check ---

    @Test fun diagnosticRecordsLogsAndUserErrorsNeverLeakPathsBodiesTokensOrPairingInfo() {
        val canaryPath = "D:/PrivateCanaryFolder/SECRET_PAPER_NAME_991.pdf"
        val canaryToken = "codex_remote_session=SUPER_SECRET_TOKEN_XYZ_777"
        val canaryBody = "PRIVATE_BODY_CONTENT_CANARY_888"
        val canaryHost = "private-host-canary.example.ts.net"
        val canaryIp = "100.64.88.99"
        val canaryFingerprint = "f".repeat(64)

        val tempDir = newTempDir()
        val client = testClient()
        val recorder = MediaTransferRecorder()
        val observedStatuses = CopyOnWriteArrayList<String>()

        try {
            val payload = syntheticPdf(32 * 1024, canaryBody)
            SyntheticMediaServer { attempt, _, _, out ->
                if (attempt == 1) {
                    writeHeaders(out, "200 OK", mapOf("Content-Type" to "application/pdf", "Content-Length" to payload.size.toString()))
                    out.write(payload)
                    out.flush()
                } else {
                    writeHeaders(out, "403 Forbidden", mapOf("Content-Length" to "0"))
                }
            }.use { server ->
                // 1) Successful download carrying sensitive path, cookie, and body canary.
                val task = PdfDownload("https://$canaryHost:4546/", canaryPath)
                task.downloadResumable(
                    directory = tempDir,
                    initialRoute = server.baseUrl,
                    recorder = recorder,
                    clientForRoute = { client },
                    requestForRoute = { origin ->
                        Request.Builder().url("$origin/api/file-preview/content/$canaryPath")
                            .header("Cookie", canaryToken)
                            .header("X-Pairing-Pin", canaryFingerprint)
                            .build()
                    },
                    onProgress = { observedStatuses.add(it.formatStatus()) },
                    decode = { file, _ ->
                        val bytes = verifySyntheticPdf(file)
                        file.delete()
                        bytes
                    },
                )

                // 2) Failed 403 download carrying sensitive headers/path.
                val forbiddenErr = assertThrows(MediaTransferException::class.java) {
                    PdfDownload("https://$canaryHost:4546/", canaryPath).downloadResumable(
                        directory = tempDir,
                        initialRoute = server.baseUrl,
                        recorder = recorder,
                        clientForRoute = { client },
                        requestForRoute = { origin ->
                            Request.Builder().url("$origin/api/file-preview/content/$canaryPath")
                                .header("Cookie", canaryToken)
                                .build()
                        },
                        decode = { file, _ -> file.readBytes() },
                    )
                }

                // 3) Malicious/noisy errorClass input containing URL, path, IP, and token must be sanitized.
                val noisyRecord = MediaTransferRecord(
                    at = 1_766_741_070_000L,
                    media = MediaTransferKind.IMAGE,
                    stage = MediaTransferStage.TRANSFER,
                    outcome = "failed",
                    httpStatus = null,
                    bytesRead = 4096L,
                    totalBytes = 1_071_173L,
                    errorClass = "IOException: https://$canaryHost/api/local-image?path=$canaryPath $canaryIp $canaryToken",
                    reason = MediaFailureReason.CONNECTION_RESET,
                )
                recorder.record(noisyRecord)

                val allSurfaces = buildList {
                    add(recorder.toJsonArray().toString())
                    for (rec in recorder.snapshot()) {
                        add(rec.toJson().toString())
                        add(rec.toSanitizedLogLine())
                    }
                    addAll(observedStatuses)
                    add(forbiddenErr.message.orEmpty())
                }
                val combined = allSurfaces.joinToString("\n")
                for (canary in listOf(canaryPath, "PrivateCanaryFolder", "SECRET_PAPER_NAME_991", canaryToken, "SUPER_SECRET_TOKEN_XYZ_777", canaryBody, canaryHost, canaryIp, canaryFingerprint)) {
                    assertFalse("PII canary leaked into diagnostics/UI: $canary\n$combined", combined.contains(canary))
                }
                assertEquals("UnknownError", noisyRecord.toJson().getString("errorClass"))
                // Verify opaque mediaProgressKey matches mobile JS bit-for-bit and never leaks host/path.
                assertEquals("m_45a55d4708b3e073", mediaProgressKey("https://pc.example.ts.net:4546/", "D:/Test/论文.png"))
                val canaryKey = mediaProgressKey("https://$canaryHost:4546/", canaryPath)
                assertTrue(canaryKey.matches(Regex("^m_[0-9a-f]{16}$")))
                assertFalse(canaryKey.contains("Private") || canaryKey.contains("canary"))
            }
        } finally {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 7. Mid-Body Call Tracking Fix in enqueuePoolGuardedAttempt ---

    @Test fun enqueuePoolGuardedAttemptKeepsCallRegisteredDuringBodyStreaming() {
        val client = testClient()
        val bodyEntered = CountDownLatch(1)
        val allowFinish = CountDownLatch(1)
        val finishedBeforeBodyDone = AtomicBoolean(false)
        val activeCalls = java.util.concurrent.ConcurrentHashMap.newKeySet<Call>()
        val result = java.util.concurrent.CompletableFuture<String>()

        try {
            SyntheticMediaServer { _, _, _, out ->
                val payload = "synthetic-body-chunk".toByteArray(Charsets.US_ASCII)
                writeHeaders(out, "200 OK", mapOf("Content-Type" to "text/plain", "Content-Length" to payload.size.toString()))
                out.write(payload)
                out.flush()
            }.use { server ->
                enqueuePoolGuardedAttempt(
                    transport = client,
                    pool = client.connectionPool,
                    httpRequest = Request.Builder().url("${server.baseUrl}/body-track").get().build(),
                    readOnly = true,
                    lastHttpSuccessAt = { 0L },
                    recordHttpSuccessAt = {},
                    clock = System::currentTimeMillis,
                    onCallStarted = { activeCalls.add(it) },
                    onCallFinished = { activeCalls.remove(it) },
                    consume = { response ->
                        if (activeCalls.isEmpty()) finishedBeforeBodyDone.set(true)
                        bodyEntered.countDown()
                        allowFinish.await(5, TimeUnit.SECONDS)
                        response.body!!.string()
                    },
                    ok = result::complete,
                    fail = result::completeExceptionally,
                )
                assertTrue(bodyEntered.await(5, TimeUnit.SECONDS))
                assertEquals("Active read call must stay registered while streaming body", 1, activeCalls.size)
                allowFinish.countDown()
                assertEquals("synthetic-body-chunk", result.get(5, TimeUnit.SECONDS))
                // Wait briefly for finally block to execute on OkHttp dispatcher thread.
                val deadline = System.currentTimeMillis() + 2_000L
                while (activeCalls.isNotEmpty() && System.currentTimeMillis() < deadline) Thread.sleep(10)
                assertFalse("onCallFinished must not run before body streaming completes", finishedBeforeBodyDone.get())
                assertTrue("Active read call must be cleaned up after body finishes", activeCalls.isEmpty())
            }
        } finally {
            allowFinish.countDown()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }
}
