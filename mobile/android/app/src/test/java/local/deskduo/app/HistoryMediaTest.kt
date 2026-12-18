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
        for (path in listOf("E:/index.html", "E:/report.docx", "E:/report.pdf", "E:/doc.json. ", "E:/doc.csv/")) {
            assertThrows(HistoryMediaFailure::class.java) { HistoryMediaRequest(session.origin, path, HistoryMedia.DOCUMENT) }
        }
    }

    @Test fun onlyReturnsMatchedTextDocumentData() {
        val request = HistoryMediaRequest(session.origin, "E:/样本/summary.md", HistoryMedia.DOCUMENT)
        val data = JSONObject().put("path", "E:\\样本\\summary.md").put("name", "summary.md")
            .put("kind", "markdown").put("text", "# 标题").put("truncated", true)
            .put("contentUrl", "/api/file-preview/content/E:/summary.md")
        assertEquals(HistoryDocument("summary.md", "# 标题", true), request.document(data))
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("kind", "html")) }
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("path", "E:/other/summary.md")) }
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("name", "other.md")) }
        assertThrows(HistoryMediaFailure::class.java) { request.document(JSONObject(data.toString()).put("truncated", "false")) }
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
