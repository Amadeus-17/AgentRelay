package local.deskduo.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class HistoryMediaTest {
    private val session = GatewaySession("PC", "https://pc.example.ts.net:4546/", "session=synthetic", 0, fingerprint = "a".repeat(64))

    @Test fun onlyThePairedGatewayAndDedicatedEndpointsReceivePaths() {
        val path = "E:/样本/桌面截图 #100%.PNG"
        val image = HistoryMediaRequest(session.origin, path, HistoryMedia.IMAGE)
        val request = image.request(session)
        assertEquals("GET", request.method)
        assertEquals("pc.example.ts.net", request.url.host)
        assertEquals("/api/local-image", request.url.encodedPath)
        assertEquals(path, request.url.queryParameter("path"))
        assertEquals(session.cookie, request.header("Cookie"))
        assertEquals("GATEWAY_CHANGED", assertThrows(HistoryMediaFailure::class.java) {
            image.request(session.copy(origin = "https://other.example.ts.net:4546/"))
        }.code)
        val fallback = session.copy(fallbackIp = "100.99.1.2", useFallback = true)
        val document = HistoryMediaRequest(displayedGateway(fallback), "E:/样本/summary.md", HistoryMedia.DOCUMENT)
        assertEquals("/api/file-preview", document.request(fallback).url.encodedPath)
        assertEquals(session.cookie, document.request(fallback).header("Cookie"))
        assertFalse(newGatewayHttpClient().followRedirects)
        assertFalse(newGatewayHttpClient().followSslRedirects)
    }

    @Test fun deniesUnqualifiedAndUnsupportedPaths() {
        for (path in listOf("https://other.example.ts.net/plot.png", "../plot.png", "E:/./plot.png",
            "E:/data/../plot.png", "E:/data//plot.png", "E:/src.txt:plot.png", "E:/plot.svg", "E:/log.txt")) {
            assertThrows(HistoryMediaFailure::class.java) { HistoryMediaRequest(session.origin, path, HistoryMedia.IMAGE) }
        }
        for (path in listOf("E:/report.docx", "E:/report.pdf", "E:/doc.json. ", "E:/doc.csv/", "E:/page.html.exe")) {
            assertThrows(HistoryMediaFailure::class.java) { HistoryMediaRequest(session.origin, path, HistoryMedia.DOCUMENT) }
        }
    }

    @Test fun onlyReturnsMatchedTextDocumentData() {
        val request = HistoryMediaRequest(session.origin, "E:/样本/summary.md", HistoryMedia.DOCUMENT)
        val data = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "markdown").put("text", "# 标题").put("truncated", true)
            .put("contentUrl", "/api/file-preview/content/E:/summary.md")
        assertEquals(HistoryDocument("summary.md", "# 标题", true, kind = "markdown"), request.document(data))
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("kind", "html")) }
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("path", "E:/other/summary.md")) }
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("name", "other.md")) }
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("truncated", "false")) }
    }

    @Test fun rejectsBareNullBytesAndValidatesSanitizedNullsMetadata() {
        val request = HistoryMediaRequest(session.origin, "E:/样本/summary.md", HistoryMedia.DOCUMENT)
        val bareNull = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "markdown").put("text", "# 标题\u0000正文").put("truncated", false)
        val bareError = assertThrows(HistoryMediaFailure::class.java) { request.document(bareNull) }
        assertEquals("DOCUMENT_FORMAT", bareError.code)
        assertEquals("format", bareError.reason)

        val sanitized = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "markdown").put("text", "# 标题\uFFFD正文").put("truncated", false)
            .put("sanitizedNulls", JSONObject().put("count", 1).put("firstOffset", 197).put("firstLine", 3).put("firstColumn", 73))
        assertEquals(
            HistoryDocument("summary.md", "# 标题\uFFFD正文", false, HistorySanitizedNulls(1, 197, 3, 73), kind = "markdown"),
            request.document(sanitized),
        )

        val invalidMetadata = listOf(
            "bad-string",
            JSONObject().put("count", 0).put("firstOffset", 0).put("firstLine", 1).put("firstColumn", 1),
            JSONObject().put("count", 1).put("firstOffset", -1).put("firstLine", 1).put("firstColumn", 1),
            JSONObject().put("count", 1).put("firstOffset", 0).put("firstLine", 0).put("firstColumn", 1),
            JSONObject().put("count", 1).put("firstOffset", 0).put("firstLine", 1).put("firstColumn", 0),
            JSONObject().put("count", 1.5).put("firstOffset", 0).put("firstLine", 1).put("firstColumn", 1),
            JSONObject().put("count", "1").put("firstOffset", 0).put("firstLine", 1).put("firstColumn", 1),
        )
        for (bad in invalidMetadata) {
            val payload = JSONObject(sanitized.toString()).put("sanitizedNulls", bad)
            val err = assertThrows(HistoryMediaFailure::class.java) { request.document(payload) }
            assertEquals("DOCUMENT_FORMAT", err.code)
            assertEquals("format", err.reason)
        }

        val oversized = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "markdown").put("text", "a".repeat(1024 * 1024 + 1)).put("truncated", true)
        val sizeError = assertThrows(HistoryMediaFailure::class.java) { request.document(oversized) }
        assertEquals("DOCUMENT_TOO_LARGE", sizeError.code)
        assertEquals("too_large", sizeError.reason)

        val badJson = assertThrows(HistoryMediaFailure::class.java) { request.parseDocument("{broken") }
        assertEquals("DOCUMENT_FORMAT", badJson.code)
        assertEquals("format", badJson.reason)
    }

    @Test fun propagatesDistinctMachineReadableErrorReasonsForBinaryAndHttpErrors() {
        val request = HistoryMediaRequest(session.origin, "E:/样本/summary.md", HistoryMedia.DOCUMENT)
        val binary = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "binary").put("reason", "binary").put("truncated", false)
        val binErr = assertThrows(HistoryMediaFailure::class.java) { request.document(binary) }
        assertEquals("DOCUMENT_BINARY", binErr.code)
        assertEquals("binary", binErr.reason)

        val legacyBinary = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "binary").put("truncated", false)
        val legacyErr = assertThrows(HistoryMediaFailure::class.java) { request.document(legacyBinary) }
        assertEquals("DOCUMENT_BINARY", legacyErr.code)
        assertEquals("binary", legacyErr.reason)

        val badUtf8 = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "binary").put("reason", "invalid_utf8").put("truncated", false)
        val utf8Err = assertThrows(HistoryMediaFailure::class.java) { request.document(badUtf8) }
        assertEquals("DOCUMENT_INVALID_UTF8", utf8Err.code)
        assertEquals("format", utf8Err.reason)

        assertEquals("forbidden", historyHttpFailure(403, JSONObject().put("reason", "forbidden")).reason)
        assertEquals("DOCUMENT_FORBIDDEN", historyHttpFailure(403).code)
        assertEquals("not_found", historyHttpFailure(404, JSONObject().put("reason", "not_found")).reason)
        assertEquals("DOCUMENT_NOT_FOUND", historyHttpFailure(404).code)
        assertEquals("too_large", historyHttpFailure(413, JSONObject().put("reason", "too_large")).reason)
        assertEquals("DOCUMENT_TOO_LARGE", historyHttpFailure(413).code)
        assertEquals("binary", historyHttpFailure(422, JSONObject().put("reason", "binary")).reason)
        assertEquals("format", historyHttpFailure(422, JSONObject().put("reason", "invalid_utf8")).reason)
        assertEquals("format", historyHttpFailure(422).reason)
        assertEquals("network", historyHttpFailure(503).reason)
        assertEquals("NETWORK_TRANSIENT", historyHttpFailure(503).code)
        assertEquals("network", historyHttpFailure(429).reason)
        assertEquals("SESSION_EXPIRED", historyHttpFailure(401).code)
    }

    @Test fun acceptsRasterTypesAndCapsDimensionsBeforeDecoding() {
        assertEquals("image/png", historyImageMime("Image/PNG ; encoding=binary"))
        assertEquals("image/bmp", historyImageMime("image/x-ms-bmp"))
        assertNull(historyImageMime("image/svg+xml"))
        assertNull(historyImageMime("text/html"))
        assertTrue(historyImageWithinDecodeBounds(2400, 1600))
        assertFalse(historyImageWithinDecodeBounds(0, 720))
        assertFalse(historyImageWithinDecodeBounds(8193, 1))
        assertFalse(historyImageWithinDecodeBounds(6000, 6000))
    }
}
