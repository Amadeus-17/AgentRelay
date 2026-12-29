package local.deskduo.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class HistoryMediaTest {
    private val session = GatewaySession("PC", "http://pc.example.ts.net:4546/", "session=synthetic", 0)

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
            image.request(session.copy(origin = "http://other.example.ts.net:4546/"))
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

    @Test fun pageRequestsValidatePathsRangesAndReturnedMetadata() {
        for (ext in listOf("pptx", "docx", "xlsx", "PDF", "rtf", "odt", "ods", "odp", "doc", "ppt", "xls")) {
            val path = "E:/样本/report.$ext"
            val info = HistoryMediaRequest(session.origin, path, HistoryMedia.DOCUMENT_PAGES)
            assertEquals("/api/file-preview/pages", info.request(session).url.encodedPath)
            val payload = JSONObject().put("path", path.replace('/', '\\')).put("name", "report.$ext")
                .put("revision", "r1").put("pageCount", 500)
            assertEquals(HistoryDocumentPages("report.$ext", 500, "r1"), info.documentPages(payload))
            for ((key, value) in listOf("name" to "wrong", "path" to "E:/report.$ext", "revision" to "",
                "pageCount" to 0, "pageCount" to 501, "pageCount" to 1.5, "pageCount" to "1")) {
                assertThrows(HistoryMediaFailure::class.java) {
                    info.documentPages(JSONObject(payload.toString()).put(key, value))
                }
            }
            val page = HistoryMediaRequest(session.origin, path, HistoryMedia.DOCUMENT_PAGE, 500, 1800).request(session)
            assertEquals("/api/file-preview/page", page.url.encodedPath)
            assertEquals("500", page.url.queryParameter("page"))
            assertEquals("1800", page.url.queryParameter("width"))
            assertEquals("image/webp,image/png", page.header("Accept"))
        }
        for ((page, width) in listOf(null to null, 0 to null, 501 to null, 1 to 479, 2 to 1801)) {
            assertThrows(HistoryMediaFailure::class.java) {
                HistoryMediaRequest(session.origin, "E:/a.pdf", HistoryMedia.DOCUMENT_PAGE, page, width)
            }
        }
        for (path in listOf("a.pdf", "E:/../a.pdf", "E:/a.exe", "https://example.org/a.pdf", "E:/a.txt:b.doc")) {
            assertThrows(HistoryMediaFailure::class.java) {
                HistoryMediaRequest(session.origin, path, HistoryMedia.DOCUMENT_PAGE, 1)
            }
        }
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

    @Test fun validatesTransferPathsAndResolvesCommonMimeTypes() {
        assertTrue(isValidTransferPath("D:/work/报告.pdf"))
        assertTrue(isValidTransferPath("E:/data/metrics.xlsx"))
        assertTrue(isValidTransferPath("C:/tmp/archive.zip"))
        assertFalse(isValidTransferPath("relative/file.pdf"))
        assertFalse(isValidTransferPath("D:/work/../secret.txt"))
        assertFalse(isValidTransferPath("D:/work/bad:name.txt"))
        assertEquals("application/pdf", mimeTypeForFilename("report.PDF"))
        assertEquals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", mimeTypeForFilename("data.xlsx"))
        assertEquals("application/vnd.openxmlformats-officedocument.wordprocessingml.document", mimeTypeForFilename("paper.docx"))
        assertEquals("application/octet-stream", mimeTypeForFilename("raw.bin"))
    }
}
