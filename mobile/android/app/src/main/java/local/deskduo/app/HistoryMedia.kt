package local.deskduo.app

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.json.JSONObject

internal const val MAX_HISTORY_IMAGE_BYTES = 8L * 1024 * 1024
internal const val MAX_HISTORY_DOCUMENT_RESPONSE = 2L * 1024 * 1024 + 4096
internal const val MAX_HISTORY_DOWNLOAD_BYTES = 200L * 1024 * 1024
internal const val MAX_UPLOAD_FILE_BYTES = 20L * 1024 * 1024
private const val MAX_HISTORY_DOCUMENT_TEXT = 1024 * 1024
private const val MAX_HISTORY_IMAGE_SIDE = 8192
private const val MAX_HISTORY_IMAGE_PIXELS = 24L * 1024 * 1024
private val drivePath = Regex("[A-Za-z]:/.+")
private val pagedExtensions = setOf("pdf", "ppt", "pptx", "doc", "docx", "xls", "xlsx", "odt", "ods", "odp", "rtf")

internal enum class HistoryMedia(
    val endpoint: String, val accept: String, val extensions: Set<String>,
) {
    IMAGE("api/local-image", "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif",
        setOf("png", "jpg", "jpeg", "webp", "gif", "bmp", "avif")),
    DOCUMENT("api/file-preview", "application/json", setOf("md", "markdown", "txt", "csv", "tsv", "json", "log")),
    DOCUMENT_PAGES("api/file-preview/pages", "application/json", pagedExtensions),
    DOCUMENT_PAGE("api/file-preview/page", "image/webp,image/png", pagedExtensions),
}

internal class HistoryMediaFailure(val code: String, message: String) : Exception(message)

internal class HistoryMediaRequest(
    private val gateway: String, private val path: String, val media: HistoryMedia,
    private val page: Int? = null, private val width: Int? = null, private val revision: String? = null,
) {
    init {
        val valid = gateway.isNotBlank() && gateway.length <= 1024 &&
            path.length <= 4096 && drivePath.matches(path) &&
            path.substring(3).split('/').all { part ->
                part.isNotEmpty() && !part.endsWith('.') && !part.endsWith(' ') &&
                    part.none { it.code < 32 || it.code == 127 || it in "\\<>:\"|?*" }
            } && path.substringAfterLast('.', "").lowercase() in media.extensions
        if (!valid) throw HistoryMediaFailure("INVALID_ATTACHMENT", "附件路径或格式无效。")
        if (media == HistoryMedia.DOCUMENT_PAGE) {
            if (page == null || page !in 1..500 || (width != null && width !in 480..1800) ||
                (revision != null && (revision.isBlank() || revision.length > 256))) {
                throw HistoryMediaFailure("INVALID_ATTACHMENT", "文档页码或图片宽度无效。")
            }
        } else if (page != null || width != null || revision != null) {
            throw HistoryMediaFailure("INVALID_ATTACHMENT", "此附件不支持分页参数。")
        }
    }

    fun request(session: GatewaySession): Request {
        if (displayedGateway(session) != gateway) {
            throw HistoryMediaFailure("GATEWAY_CHANGED", "配对电脑已变化，请重新打开对话。")
        }
        val url = session.origin.toHttpUrl().newBuilder().addPathSegments(media.endpoint)
            .addQueryParameter("path", path)
        if (page != null) url.addQueryParameter("page", page.toString())
        if (width != null) url.addQueryParameter("width", width.toString())
        if (revision != null) url.addQueryParameter("revision", revision)
        return Request.Builder().url(url.build()).header("Cookie", session.cookie)
            .header("Accept", media.accept)
            .build()
    }

    fun documentPages(payload: JSONObject): HistoryDocumentPages {
        val returnedPath = (payload.opt("path") as? String)?.replace('\\', '/')
        val name = payload.opt("name") as? String
        val pageCount = payload.opt("pageCount") as? Int
        val revision = payload.opt("revision") as? String
        if (media != HistoryMedia.DOCUMENT_PAGES || !path.equals(returnedPath, ignoreCase = true) ||
            name == null || !name.equals(path.substringAfterLast('/'), ignoreCase = true) ||
            pageCount == null || pageCount !in 1..500 || revision.isNullOrBlank() || revision.length > 256) {
            throw HistoryMediaFailure("DOCUMENT_FORMAT", "电脑返回的文档预览信息无效。")
        }
        return HistoryDocumentPages(name, pageCount, revision)
    }

    fun document(payload: JSONObject): HistoryDocument {
        val returnedPath = (payload.opt("path") as? String)?.replace('\\', '/')
        val name = payload.opt("name") as? String
        val text = payload.opt("text") as? String
        val truncated = payload.opt("truncated") as? Boolean
        val kind = when (path.substringAfterLast('.').lowercase()) {
            "md", "markdown" -> "markdown"
            else -> "text"
        }
        if (media != HistoryMedia.DOCUMENT || payload.opt("kind") != kind ||
            !path.equals(returnedPath, ignoreCase = true) ||
            name == null || !name.equals(path.substringAfterLast('/'), ignoreCase = true) ||
            text == null || text.length > MAX_HISTORY_DOCUMENT_TEXT || '\u0000' in text || truncated == null) {
            throw HistoryMediaFailure("DOCUMENT_FORMAT", "电脑返回的文件不符合文本预览格式。")
        }
        return HistoryDocument(name, text, truncated)
    }
}

internal data class HistoryDocument(val name: String, val text: String, val truncated: Boolean)
internal data class HistoryDocumentPages(val name: String, val pageCount: Int, val revision: String)

internal fun historyImageMime(value: String?): String? = when (value?.substringBefore(';')?.trim()?.lowercase()) {
    "image/png" -> "image/png"
    "image/jpeg" -> "image/jpeg"
    "image/webp" -> "image/webp"
    "image/gif" -> "image/gif"
    "image/bmp", "image/x-ms-bmp" -> "image/bmp"
    "image/avif" -> "image/avif"
    else -> null
}

internal fun historyImageWithinDecodeBounds(width: Int, height: Int) =
    width in 1..MAX_HISTORY_IMAGE_SIDE && height in 1..MAX_HISTORY_IMAGE_SIDE &&
        width.toLong() * height <= MAX_HISTORY_IMAGE_PIXELS

internal fun isValidTransferPath(path: String): Boolean =
    path.length in 4..4096 && drivePath.matches(path) &&
        path.substring(3).split('/').all { part ->
            part.isNotEmpty() && part != "." && part != ".." &&
                !part.endsWith('.') && !part.endsWith(' ') &&
                part.none { it.code < 32 || it.code == 127 || it in "\\<>:\"|?*" }
        }

internal fun mimeTypeForFilename(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
    "pdf" -> "application/pdf"
    "doc" -> "application/msword"
    "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    "xls" -> "application/vnd.ms-excel"
    "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    "ppt" -> "application/vnd.ms-powerpoint"
    "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    "odt" -> "application/vnd.oasis.opendocument.text"
    "ods" -> "application/vnd.oasis.opendocument.spreadsheet"
    "odp" -> "application/vnd.oasis.opendocument.presentation"
    "rtf" -> "application/rtf"
    "png" -> "image/png"
    "jpg", "jpeg" -> "image/jpeg"
    "webp" -> "image/webp"
    "gif" -> "image/gif"
    "bmp" -> "image/bmp"
    "avif" -> "image/avif"
    "svg" -> "image/svg+xml"
    "md", "markdown" -> "text/markdown"
    "txt", "log" -> "text/plain"
    "csv" -> "text/csv"
    "tsv" -> "text/tab-separated-values"
    "json" -> "application/json"
    "html", "htm" -> "text/html"
    "xml" -> "application/xml"
    "zip" -> "application/zip"
    "gz" -> "application/gzip"
    "tar" -> "application/x-tar"
    else -> "application/octet-stream"
}
