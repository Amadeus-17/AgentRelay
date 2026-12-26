package local.deskduo.app

import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.ProtocolException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Zero-PII stage telemetry, formatting, stall detection, and idempotent HTTP Range resume
 * primitives shared by Android PDF and image media transfers.
 *
 * Privacy invariant: diagnostic records and formatted logs NEVER include file body bytes,
 * full local paths, URLs, IP addresses, pairing info, cookies, or auth tokens.
 */
internal enum class MediaTransferStage(val wire: String, val label: String) {
    REQUEST("request", "连接请求"),
    TTFB("ttfb", "等待首字节"),
    TRANSFER("transfer", "传输中"),
    DECODE("decode", "解析渲染"),
}

internal enum class MediaTransferKind(val wire: String, val label: String) {
    PDF("pdf", "PDF"),
    IMAGE("image", "图片"),
    DOCUMENT("document", "文档"),
}

internal enum class MediaFailureReason(val wire: String, val retryable: Boolean) {
    CONNECT_TIMEOUT("connect_timeout", true),
    TTFB_TIMEOUT("ttfb_timeout", true),
    TRANSFER_STALL("transfer_stall", true),
    CONNECTION_RESET("connection_reset", true),
    NETWORK_CHANGED("network_changed", true),
    DNS_FAILED("dns_failed", true),
    UNREACHABLE("unreachable", true),
    HTTP_TRANSIENT("http_transient", true),
    INCOMPLETE_BODY("incomplete_body", true),
    IO_ERROR("io_error", true),
    PIN_MISMATCH("pin_mismatch", false),
    AUTH_EXPIRED("auth_expired", false),
    FORBIDDEN("forbidden", false),
    NOT_FOUND("not_found", false),
    HTTP_CLIENT_ERROR("http_client_error", false),
    TOO_LARGE("too_large", false),
    STORAGE_FULL("storage_full", false),
    INVALID_FORMAT("invalid_format", false),
    DECODE_FAILED("decode_failed", false),
    PASSWORD_PROTECTED("password_protected", false),
    CANCELLED("cancelled", false),
}

internal data class MediaTransferProgress(
    val media: MediaTransferKind,
    val stage: MediaTransferStage,
    val bytesRead: Long,
    val totalBytes: Long?,
    val attempt: Int = 1,
    val resumedBytes: Long = 0L,
    val retrying: Boolean = false,
    val retryReason: MediaFailureReason? = null,
) {
    val percentInt: Int
        get() = if (totalBytes != null && totalBytes > 0L) {
            ((bytesRead.coerceIn(0L, totalBytes) * 100L) / totalBytes).toInt()
        } else {
            -1
        }

    fun formatStatus(): String = formatMediaTransferStatus(this)
}

internal data class MediaTransferRecord(
    val at: Long,
    val media: MediaTransferKind,
    val stage: MediaTransferStage,
    val outcome: String,
    val httpStatus: Int? = null,
    val bytesRead: Long = 0L,
    val totalBytes: Long? = null,
    val resumedBytes: Long = 0L,
    val attempts: Int = 1,
    val elapsedMs: Long = 0L,
    val ttfbMs: Long? = null,
    val errorClass: String? = null,
    val reason: MediaFailureReason? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("at", at)
        put("media", media.wire)
        put("stage", stage.wire)
        put("outcome", outcome)
        httpStatus?.let { put("httpStatus", it) }
        put("bytesRead", bytesRead.coerceAtLeast(0L))
        totalBytes?.takeIf { it >= 0L }?.let { put("totalBytes", it) }
        put("resumedBytes", resumedBytes.coerceAtLeast(0L))
        put("attempts", attempts.coerceAtLeast(1))
        put("elapsedMs", elapsedMs.coerceAtLeast(0L))
        ttfbMs?.let { put("ttfbMs", it.coerceAtLeast(0L)) }
        errorClass?.let { put("errorClass", sanitizeDiagnosticErrorClass(it)) }
        reason?.let { put("reason", it.wire) }
    }

    fun toSanitizedLogLine(): String = buildString {
        append("media=").append(media.wire)
        append(" stage=").append(stage.wire)
        append(" outcome=").append(outcome)
        httpStatus?.let { append(" status=").append(it) }
        append(" bytes=").append(bytesRead.coerceAtLeast(0L))
        totalBytes?.takeIf { it >= 0L }?.let { append('/').append(it) }
        if (resumedBytes > 0L) append(" resumed=").append(resumedBytes)
        append(" attempts=").append(attempts.coerceAtLeast(1))
        append(" elapsedMs=").append(elapsedMs.coerceAtLeast(0L))
        ttfbMs?.let { append(" ttfbMs=").append(it.coerceAtLeast(0L)) }
        reason?.let { append(" reason=").append(it.wire) }
        errorClass?.let { append(" errorClass=").append(sanitizeDiagnosticErrorClass(it)) }
    }
}

internal class MediaTransferRecorder(
    private val maxEntries: Int = 50,
    private val onRecorded: (MediaTransferRecord) -> Unit = {},
) {
    private val lock = Any()
    private val entries = ArrayDeque<MediaTransferRecord>(maxEntries)

    fun record(entry: MediaTransferRecord) {
        synchronized(lock) {
            while (entries.size >= maxEntries) entries.removeFirst()
            entries.addLast(entry)
        }
        onRecorded(entry)
    }

    fun snapshot(): List<MediaTransferRecord> = synchronized(lock) { entries.toList() }

    fun toJsonArray(): JSONArray = JSONArray().apply {
        for (entry in snapshot()) put(entry.toJson())
    }

    fun clear() = synchronized(lock) { entries.clear() }
}

internal fun mapMediaReasonToHistoryReason(reason: MediaFailureReason): String = when (reason) {
    MediaFailureReason.FORBIDDEN, MediaFailureReason.PIN_MISMATCH -> HistoryMediaReason.FORBIDDEN.wire
    MediaFailureReason.NOT_FOUND -> HistoryMediaReason.NOT_FOUND.wire
    MediaFailureReason.TOO_LARGE, MediaFailureReason.STORAGE_FULL -> HistoryMediaReason.TOO_LARGE.wire
    MediaFailureReason.INVALID_FORMAT, MediaFailureReason.DECODE_FAILED,
    MediaFailureReason.PASSWORD_PROTECTED, MediaFailureReason.HTTP_CLIENT_ERROR -> HistoryMediaReason.FORMAT.wire
    else -> HistoryMediaReason.NETWORK.wire
}

/**
 * Deterministic, opaque, zero-PII correlation ID matching mobile JS `mediaProgressKey(gateway, path)`
 * over UTF-16 code units so live `mediaProgress` events need neither raw paths nor extra request keys.
 */
internal fun mediaProgressKey(gateway: String, path: String): String {
    val input = "$gateway\u0000$path"
    var h1 = 0x811c9dc5u
    var h2 = 0x9e3779b9u
    for (i in 0 until input.length) {
        val code = input[i].code.toUInt()
        h1 = (h1 xor code) * 0x01000193u
        h2 = (h2 xor code) * 0x85ebca6bu
    }
    return "m_" + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

internal class MediaStallException(
    val stage: MediaTransferStage,
    val bytesRead: Long,
    val totalBytes: Long?,
) : IOException("Media transfer stalled")

internal class MediaTransferException(
    val media: MediaTransferKind,
    val stage: MediaTransferStage,
    val reason: MediaFailureReason,
    val bytesRead: Long = 0L,
    val totalBytes: Long? = null,
    val httpStatus: Int? = null,
    val record: MediaTransferRecord? = null,
    val legacyCode: String = defaultMediaErrorCode(media, reason),
    val canResume: Boolean = reason.retryable && bytesRead > 0L,
    cause: Throwable? = null,
    customMessage: String? = null,
) : Exception(
    customMessage ?: formatMediaFailureMessage(media, stage, reason, bytesRead, totalBytes, httpStatus),
    cause,
) {
    fun toHistoryMediaFailure(): HistoryMediaFailure = HistoryMediaFailure(legacyCode, message ?: "媒体加载失败。")
}

internal data class MediaTransferPolicy(
    val ttfbTimeoutMs: Long = 15_000L,
    val stallTimeoutMs: Long = 12_000L,
    val watchdogPollMs: Long = 500L,
    val maxRetries: Int = 3,
    val maxVersionResetRetries: Int = 1,
    val retryDelaysMs: List<Long> = listOf(250L, 700L, 1_500L),
    val progressMinIntervalMs: Long = 100L,
    val progressMinBytesDelta: Long = 64L * 1024L,
    val chunkBytes: Int = 64 * 1024,
)

internal data class HttpContentRange(
    val start: Long,
    val end: Long,
    val total: Long,
) {
    val length: Long get() = end - start + 1L
}

private val SAFE_ERROR_CLASS_REGEX = Regex("^[A-Za-z][A-Za-z0-9_.$]{0,63}$")
private val CONTENT_RANGE_REGEX = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+)$", RegexOption.IGNORE_CASE)

internal fun sanitizeDiagnosticErrorClass(raw: String?): String {
    val trimmed = raw?.trim().orEmpty()
    return if (SAFE_ERROR_CLASS_REGEX.matches(trimmed)) trimmed else "UnknownError"
}

internal fun parseHttpContentRange(header: String?): HttpContentRange? {
    val match = header?.trim()?.let(CONTENT_RANGE_REGEX::matchEntire) ?: return null
    val start = match.groupValues[1].toLongOrNull() ?: return null
    val end = match.groupValues[2].toLongOrNull() ?: return null
    val total = match.groupValues[3].toLongOrNull() ?: return null
    if (start < 0L || end < start || total <= end) return null
    return HttpContentRange(start, end, total)
}

internal fun isStrongEtag(etag: String?): Boolean {
    val trimmed = etag?.trim().orEmpty()
    return trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")
}

internal fun formatTransferBytes(bytes: Long): String {
    val safe = bytes.coerceAtLeast(0L)
    return when {
        safe < 1024L -> "$safe B"
        safe < 1024L * 1024L -> {
            val kb = ((safe + 512L) / 1024L).coerceIn(1L, 1023L)
            "$kb KB"
        }
        else -> String.format(Locale.US, "%.1f MB", safe.toDouble() / (1024.0 * 1024.0))
    }
}

internal fun formatTransferPercent(bytesRead: Long, totalBytes: Long): String {
    if (totalBytes <= 0L) return ""
    val clamped = bytesRead.coerceIn(0L, totalBytes)
    if (clamped == 0L) return "0%"
    if (clamped >= totalBytes) return "100%"
    val percent = (clamped.toDouble() * 100.0) / totalBytes.toDouble()
    return when {
        percent < 0.1 -> "<0.1%"
        percent < 10.0 -> String.format(Locale.US, "%.1f%%", percent)
        else -> "${percent.toInt()}%"
    }
}

private fun formatTransferProgressSummary(bytesRead: Long, totalBytes: Long?): String {
    val readText = formatTransferBytes(bytesRead)
    return if (totalBytes != null && totalBytes > 0L) {
        "$readText / ${formatTransferBytes(totalBytes)}"
    } else {
        readText
    }
}

private fun shortRetryReasonLabel(reason: MediaFailureReason?): String = when (reason) {
    MediaFailureReason.CONNECT_TIMEOUT -> "连接超时"
    MediaFailureReason.TTFB_TIMEOUT -> "响应超时"
    MediaFailureReason.TRANSFER_STALL -> "传输停顿"
    MediaFailureReason.CONNECTION_RESET -> "连接重置"
    MediaFailureReason.NETWORK_CHANGED -> "网络切换"
    MediaFailureReason.DNS_FAILED -> "域名解析异常"
    MediaFailureReason.UNREACHABLE -> "暂未连上电脑"
    MediaFailureReason.HTTP_TRANSIENT -> "服务繁忙"
    MediaFailureReason.INCOMPLETE_BODY -> "数据未传完"
    else -> "连接中断"
}

internal fun formatMediaTransferStatus(progress: MediaTransferProgress): String {
    if (progress.retrying) {
        val why = shortRetryReasonLabel(progress.retryReason)
        return if (progress.bytesRead > 0L) {
            "$why，正在第 ${progress.attempt} 次续传（已传 ${formatTransferProgressSummary(progress.bytesRead, progress.totalBytes)}）…"
        } else {
            "$why，正在第 ${progress.attempt} 次重试…"
        }
    }
    return when (progress.stage) {
        MediaTransferStage.REQUEST -> if (progress.attempt > 1 && progress.resumedBytes > 0L) {
            "连接请求 · 第 ${progress.attempt} 次续传（已传 ${formatTransferProgressSummary(progress.resumedBytes, progress.totalBytes)}）…"
        } else {
            "连接请求 · 正在连接电脑…"
        }
        MediaTransferStage.TTFB -> if (progress.resumedBytes > 0L) {
            "等待首字节 · 正在从 ${formatTransferBytes(progress.resumedBytes)} 处续传…"
        } else {
            "等待首字节 · 正在等待电脑响应…"
        }
        MediaTransferStage.TRANSFER -> {
            val total = progress.totalBytes
            if (total != null && total > 0L) {
                "传输中 · ${formatTransferBytes(progress.bytesRead)} / ${formatTransferBytes(total)} · ${formatTransferPercent(progress.bytesRead, total)}"
            } else {
                "传输中 · 已接收 ${formatTransferBytes(progress.bytesRead)}"
            }
        }
        MediaTransferStage.DECODE -> if (progress.bytesRead > 0L) {
            "解析渲染 · 正在打开 ${progress.media.label}（${formatTransferBytes(progress.bytesRead)}）…"
        } else {
            "解析渲染 · 正在解析 ${progress.media.label}…"
        }
    }
}

internal fun defaultMediaErrorCode(media: MediaTransferKind, reason: MediaFailureReason): String = when (reason) {
    MediaFailureReason.CANCELLED -> "CANCELLED"
    MediaFailureReason.AUTH_EXPIRED -> "SESSION_EXPIRED"
    MediaFailureReason.PIN_MISMATCH -> "LAN_PIN_MISMATCH"
    MediaFailureReason.FORBIDDEN -> "FORBIDDEN"
    MediaFailureReason.NOT_FOUND -> "NOT_FOUND"
    MediaFailureReason.TOO_LARGE -> when (media) {
        MediaTransferKind.IMAGE -> "IMAGE_TOO_LARGE"
        MediaTransferKind.DOCUMENT -> "DOCUMENT_TOO_LARGE"
        MediaTransferKind.PDF -> "PDF_TOO_LARGE"
    }
    MediaFailureReason.STORAGE_FULL -> "STORAGE_FULL"
    MediaFailureReason.INVALID_FORMAT, MediaFailureReason.DECODE_FAILED, MediaFailureReason.PASSWORD_PROTECTED -> when (media) {
        MediaTransferKind.IMAGE -> "IMAGE_FORMAT"
        MediaTransferKind.DOCUMENT -> "DOCUMENT_FORMAT"
        MediaTransferKind.PDF -> "PDF_DECODE_FAILED"
    }
    MediaFailureReason.TRANSFER_STALL, MediaFailureReason.TTFB_TIMEOUT, MediaFailureReason.CONNECT_TIMEOUT -> "TRANSFER_TIMEOUT"
    MediaFailureReason.CONNECTION_RESET, MediaFailureReason.NETWORK_CHANGED, MediaFailureReason.INCOMPLETE_BODY -> "TRANSFER_INTERRUPTED"
    else -> when (media) {
        MediaTransferKind.PDF -> "PDF_UNAVAILABLE"
        else -> "OFFLINE"
    }
}

internal fun formatMediaFailureMessage(
    media: MediaTransferKind,
    stage: MediaTransferStage,
    reason: MediaFailureReason,
    bytesRead: Long,
    totalBytes: Long?,
    httpStatus: Int? = null,
): String {
    val bytesNote = when {
        bytesRead > 0L -> "（已传 ${formatTransferProgressSummary(bytesRead, totalBytes)}）"
        totalBytes != null && totalBytes > 0L && (stage == MediaTransferStage.TRANSFER || stage == MediaTransferStage.DECODE) ->
            "（已传 0 B / ${formatTransferBytes(totalBytes)}）"
        else -> ""
    }
    return when (reason) {
        MediaFailureReason.CONNECT_TIMEOUT ->
            "${stage.label}阶段超时：连接电脑超时，请检查网络或 VPN 后重试。"
        MediaFailureReason.TTFB_TIMEOUT ->
            "${stage.label}阶段超时$bytesNote：请求已发出但电脑长时间未响应，请稍后重试。"
        MediaFailureReason.TRANSFER_STALL ->
            "${stage.label}阶段停顿超时$bytesNote：连接长时间未收到新数据，可重试继续。"
        MediaFailureReason.CONNECTION_RESET ->
            "${stage.label}阶段连接被重置$bytesNote：网络波动导致中断，可重试继续。"
        MediaFailureReason.NETWORK_CHANGED ->
            "${stage.label}阶段因网络切换中断$bytesNote：网络恢复后可重试继续。"
        MediaFailureReason.DNS_FAILED ->
            "${stage.label}阶段域名解析失败：暂时无法解析电脑地址，请检查网络或 VPN。"
        MediaFailureReason.UNREACHABLE ->
            "${stage.label}阶段无法连接电脑：请确认电脑 AgentRelay 在线且网络互通。"
        MediaFailureReason.HTTP_TRANSIENT ->
            "${stage.label}阶段电脑服务暂不可用（HTTP ${httpStatus ?: 503}）$bytesNote，请稍后重试。"
        MediaFailureReason.INCOMPLETE_BODY ->
            "${stage.label}阶段未传输完整$bytesNote：连接提前结束，可重试继续。"
        MediaFailureReason.PIN_MISMATCH ->
            "安全校验失败：电脑证书指纹与配对信息不符，请核对后重新配对。"
        MediaFailureReason.AUTH_EXPIRED ->
            "手机配对已失效（HTTP 401），请重新连接电脑。"
        MediaFailureReason.FORBIDDEN ->
            "电脑拒绝预览该${media.label}（HTTP 403）：文件不在允许预览的范围内。"
        MediaFailureReason.NOT_FOUND ->
            "电脑上未找到该${media.label}（HTTP 404）：文件可能已移动或删除。"
        MediaFailureReason.HTTP_CLIENT_ERROR ->
            "电脑无法提供该${media.label}（HTTP ${httpStatus ?: 400}），请在电脑查看原文件。"
        MediaFailureReason.TOO_LARGE ->
            "${media.label}体积超出手机预览上限$bytesNote，请在电脑查看原文件。"
        MediaFailureReason.STORAGE_FULL ->
            "${stage.label}阶段失败$bytesNote：手机存储空间不足，清理后重试。"
        MediaFailureReason.INVALID_FORMAT ->
            "${stage.label}阶段格式无效$bytesNote：返回内容不是有效的 ${media.label}，请确认电脑文件已生成完整。"
        MediaFailureReason.DECODE_FAILED ->
            "${stage.label}阶段解析失败$bytesNote：${media.label}内容损坏或无法解码，请在电脑检查原文件。"
        MediaFailureReason.PASSWORD_PROTECTED ->
            "${stage.label}阶段失败：PDF 受密码保护，请在电脑上打开。"
        MediaFailureReason.CANCELLED ->
            "已关闭预览。"
        MediaFailureReason.IO_ERROR ->
            "${stage.label}阶段传输异常$bytesNote：请检查网络连接后重试。"
    }
}

internal fun classifyMediaIoFailure(
    error: Throwable,
    stage: MediaTransferStage,
    networkInterrupted: Boolean = false,
): MediaFailureReason {
    if (error is MediaStallException) {
        return when (error.stage) {
            MediaTransferStage.REQUEST -> MediaFailureReason.CONNECT_TIMEOUT
            MediaTransferStage.TTFB -> MediaFailureReason.TTFB_TIMEOUT
            MediaTransferStage.TRANSFER, MediaTransferStage.DECODE -> MediaFailureReason.TRANSFER_STALL
        }
    }
    if (phonePinMismatch(error)) return MediaFailureReason.PIN_MISMATCH
    if (networkInterrupted) return MediaFailureReason.NETWORK_CHANGED
    val chain = generateSequence(error) { it.cause }.toList()
    if (chain.any { it is UnknownHostException }) return MediaFailureReason.DNS_FAILED
    if (chain.any { it is ConnectException || it is NoRouteToHostException }) return MediaFailureReason.UNREACHABLE
    if (chain.any { it is SocketTimeoutException || it is InterruptedIOException }) {
        return when (stage) {
            MediaTransferStage.REQUEST -> MediaFailureReason.CONNECT_TIMEOUT
            MediaTransferStage.TTFB -> MediaFailureReason.TTFB_TIMEOUT
            MediaTransferStage.TRANSFER, MediaTransferStage.DECODE -> MediaFailureReason.TRANSFER_STALL
        }
    }
    if (chain.any { it is EOFException || it is ProtocolException }) return MediaFailureReason.CONNECTION_RESET
    if (chain.any { err ->
            val name = err.javaClass.simpleName
            val msg = err.message?.lowercase(Locale.US).orEmpty()
            name == "StreamResetException" ||
                (err is SocketException && (
                    "reset" in msg || "broken pipe" in msg || "abort" in msg || "closed" in msg || "eof" in msg
                    ))
        }
    ) {
        return MediaFailureReason.CONNECTION_RESET
    }
    return MediaFailureReason.IO_ERROR
}

internal interface ResumableMediaSink : Closeable {
    val bytesWritten: Long
    val maxCapacity: Long
    fun write(buffer: ByteArray, offset: Int, length: Int)
    fun reset()
    fun readPrefix(length: Int): ByteArray
    fun discard()
}

internal class TempFileMediaSink(
    val file: File,
    override val maxCapacity: Long,
) : ResumableMediaSink {
    private var raf: RandomAccessFile? = RandomAccessFile(file, "rw")
    override var bytesWritten: Long = file.length()
        private set

    init {
        raf?.seek(bytesWritten)
    }

    override fun write(buffer: ByteArray, offset: Int, length: Int) {
        if (length <= 0) return
        if (bytesWritten + length > maxCapacity) throw MediaStorageLimitException()
        val handle = raf ?: throw IOException("Temp file sink is closed")
        handle.write(buffer, offset, length)
        bytesWritten += length
    }

    override fun reset() {
        val handle = raf ?: RandomAccessFile(file, "rw").also { raf = it }
        handle.setLength(0L)
        handle.seek(0L)
        bytesWritten = 0L
    }

    override fun readPrefix(length: Int): ByteArray {
        val count = minOf(length.toLong(), bytesWritten).toInt().coerceAtLeast(0)
        if (count == 0) return ByteArray(0)
        val handle = raf ?: throw IOException("Temp file sink is closed")
        val saved = handle.filePointer
        val out = ByteArray(count)
        try {
            handle.seek(0L)
            handle.readFully(out)
        } finally {
            handle.seek(saved)
        }
        return out
    }

    override fun close() {
        val handle = raf
        raf = null
        runCatching { handle?.close() }
    }

    override fun discard() {
        close()
        runCatching { file.delete() }
    }
}

internal class MemoryMediaSink(override val maxCapacity: Long) : ResumableMediaSink {
    private var data = ByteArray(0)
    private var size = 0
    override val bytesWritten: Long get() = size.toLong()

    override fun write(buffer: ByteArray, offset: Int, length: Int) {
        if (length <= 0) return
        val next = size.toLong() + length.toLong()
        if (next > maxCapacity) throw MediaPayloadLimitException()
        val target = next.toInt()
        if (target > data.size) {
            var newCap = if (data.isEmpty()) maxOf(8192, target) else data.size * 2
            while (newCap < target) newCap = minOf(maxCapacity.toInt(), newCap * 2)
            data = data.copyOf(newCap.coerceAtMost(maxCapacity.toInt()))
        }
        System.arraycopy(buffer, offset, data, size, length)
        size = target
    }

    override fun reset() {
        size = 0
    }

    override fun readPrefix(length: Int): ByteArray {
        val count = minOf(length, size).coerceAtLeast(0)
        return data.copyOf(count)
    }

    fun toByteArray(): ByteArray = data.copyOf(size)

    override fun close() = Unit

    override fun discard() {
        size = 0
        data = ByteArray(0)
    }
}

internal class MediaResumeCursor {
    @Volatile var expectedTotalBytes: Long? = null
    @Volatile var validatorEtag: String? = null
    @Volatile var validatorLastModified: String? = null
    @Volatile var acceptsRanges: Boolean = true
    @Volatile var validatedMime: String? = null

    fun clear() {
        expectedTotalBytes = null
        validatorEtag = null
        validatorLastModified = null
        acceptsRanges = true
        validatedMime = null
    }
}

internal class MediaStorageLimitException : IOException("Storage capacity exceeded")
internal class MediaPayloadLimitException : IOException("Payload size limit exceeded")
private class TransientHttpStatusException(val statusCode: Int) : IOException("Transient HTTP status")
private class IncompleteBodyTransferException : IOException("Incomplete transfer body")
private class RangeVersionMismatchException : IOException("Range validator changed")

internal object MediaWatchdogExecutor {
    val shared: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "AgentRelay-MediaWatchdog").apply { isDaemon = true }
    }
}

/**
 * Executes an idempotent HTTP GET media transfer with:
 * - Explicit stage emissions: request -> ttfb -> transfer -> decode
 * - Active TTFB and mid-stream stall watchdog (cancels stalled TCP sockets immediately)
 * - Bounded backoff retry with HTTP Range resume and ETag/Last-Modified/Content-Range validation
 * - Zero-PII diagnostic recording on completion, failure, or cancellation
 */
internal fun <Route, Result> executeResumableMediaGet(
    media: MediaTransferKind,
    initialRoute: Route,
    sink: ResumableMediaSink,
    cursor: MediaResumeCursor = MediaResumeCursor(),
    policy: MediaTransferPolicy = MediaTransferPolicy(),
    recorder: MediaTransferRecorder? = null,
    scheduler: ScheduledExecutorService = MediaWatchdogExecutor.shared,
    clock: () -> Long = System::currentTimeMillis,
    wallClock: () -> Long = System::currentTimeMillis,
    sleep: (Long) -> Unit = { ms -> if (ms > 0L) Thread.sleep(ms) },
    isCancelled: () -> Boolean = { false },
    onBindCall: (Call?) -> Unit = {},
    onUnauthorized: (Route) -> Unit = {},
    recoverRoute: ((Route, MediaFailureReason) -> Route?)? = null,
    clientForRoute: (Route) -> OkHttpClient,
    requestForRoute: (Route) -> Request,
    validateMime: (String?) -> String?,
    requiredPrefix: ByteArray? = null,
    onProgress: (MediaTransferProgress) -> Unit = {},
    decode: (ResumableMediaSink, String, Long?) -> Result,
): Result {
    val startedAt = clock()
    var currentRoute = initialRoute
    var attempts = 0
    var transientRetries = 0
    var versionResetRetries = 0
    var resumedBytes = 0L
    var firstTtfbMs: Long? = null
    var lastHttpStatus: Int? = null
    val chunkBuffer = ByteArray(policy.chunkBytes.coerceIn(4096, 256 * 1024))

    fun recordTerminal(
        stage: MediaTransferStage,
        outcome: String,
        httpStatus: Int? = lastHttpStatus,
        errorClass: String? = null,
        reason: MediaFailureReason? = null,
    ): MediaTransferRecord {
        val entry = MediaTransferRecord(
            at = wallClock(),
            media = media,
            stage = stage,
            outcome = outcome,
            httpStatus = httpStatus,
            bytesRead = sink.bytesWritten,
            totalBytes = cursor.expectedTotalBytes,
            resumedBytes = resumedBytes,
            attempts = attempts.coerceAtLeast(1),
            elapsedMs = (clock() - startedAt).coerceAtLeast(0L),
            ttfbMs = firstTtfbMs,
            errorClass = errorClass,
            reason = reason,
        )
        recorder?.record(entry)
        return entry
    }

    fun failTerminal(
        stage: MediaTransferStage,
        reason: MediaFailureReason,
        httpStatus: Int? = lastHttpStatus,
        errorClass: String? = null,
        cause: Throwable? = null,
        customMessage: String? = null,
    ): Nothing {
        val outcome = if (reason == MediaFailureReason.CANCELLED) "cancelled" else "failed"
        val rec = recordTerminal(stage, outcome, httpStatus, errorClass, reason)
        throw MediaTransferException(
            media = media,
            stage = stage,
            reason = reason,
            bytesRead = sink.bytesWritten,
            totalBytes = cursor.expectedTotalBytes,
            httpStatus = httpStatus,
            record = rec,
            canResume = reason.retryable && sink.bytesWritten > 0L,
            cause = cause,
            customMessage = customMessage,
        )
    }

    while (true) {
        if (isCancelled()) failTerminal(MediaTransferStage.REQUEST, MediaFailureReason.CANCELLED, errorClass = "Cancelled")
        attempts++
        if (sink.bytesWritten > 0L && !cursor.acceptsRanges) {
            sink.reset()
            cursor.clear()
        }
        val requestedOffset = if (sink.bytesWritten > 0L && cursor.acceptsRanges) sink.bytesWritten else 0L
        val baseRequest = try {
            requestForRoute(currentRoute)
        } catch (error: HistoryMediaFailure) {
            val reason = when (error.code) {
                "CANCELLED" -> MediaFailureReason.CANCELLED
                "GATEWAY_CHANGED" -> MediaFailureReason.AUTH_EXPIRED
                else -> MediaFailureReason.INVALID_FORMAT
            }
            failTerminal(MediaTransferStage.REQUEST, reason, errorClass = error.javaClass.simpleName, cause = error, customMessage = error.message)
        } catch (error: MediaTransferException) {
            failTerminal(error.stage, error.reason, error.httpStatus, error.javaClass.simpleName, error, error.message)
        }

        // Strict idempotency guard: NEVER retry or Range-resume non-GET calls.
        if (!baseRequest.method.equals("GET", ignoreCase = true)) {
            throw IllegalStateException("Resumable media transfer only permits idempotent GET requests")
        }

        val httpRequest = if (requestedOffset > 0L) {
            baseRequest.newBuilder().apply {
                header("Range", "bytes=$requestedOffset-")
                val strongEtag = cursor.validatorEtag?.takeIf(::isStrongEtag)
                if (strongEtag != null) header("If-Range", strongEtag)
            }.build()
        } else {
            baseRequest
        }

        val currentStage = AtomicReference(MediaTransferStage.REQUEST)
        val lastActivityAt = AtomicLong(clock())
        val stalledAtStage = AtomicReference<MediaTransferStage?>(null)

        onProgress(
            MediaTransferProgress(
                media = media,
                stage = MediaTransferStage.REQUEST,
                bytesRead = sink.bytesWritten,
                totalBytes = cursor.expectedTotalBytes,
                attempt = attempts,
                resumedBytes = requestedOffset,
            ),
        )

        val listener = object : EventListener() {
            override fun connectStart(call: Call, inetSocketAddress: java.net.InetSocketAddress, proxy: java.net.Proxy) {
                lastActivityAt.set(clock())
            }

            override fun secureConnectStart(call: Call) {
                lastActivityAt.set(clock())
            }

            override fun requestHeadersEnd(call: Call, request: Request) {
                lastActivityAt.set(clock())
                if (currentStage.compareAndSet(MediaTransferStage.REQUEST, MediaTransferStage.TTFB)) {
                    onProgress(
                        MediaTransferProgress(
                            media = media,
                            stage = MediaTransferStage.TTFB,
                            bytesRead = sink.bytesWritten,
                            totalBytes = cursor.expectedTotalBytes,
                            attempt = attempts,
                            resumedBytes = requestedOffset,
                        ),
                    )
                }
            }

            override fun responseHeadersStart(call: Call) {
                val now = clock()
                lastActivityAt.set(now)
                if (firstTtfbMs == null) firstTtfbMs = (now - startedAt).coerceAtLeast(0L)
            }
        }

        val baseClient = clientForRoute(currentRoute)
        val attemptClient = baseClient.newBuilder().eventListener(listener).build()
        val call = attemptClient.newCall(httpRequest)
        onBindCall(call)
        if (isCancelled()) {
            call.cancel()
            onBindCall(null)
            failTerminal(MediaTransferStage.REQUEST, MediaFailureReason.CANCELLED, errorClass = "Cancelled")
        }

        val pollMs = policy.watchdogPollMs.coerceAtLeast(10L)
        var watchdog: ScheduledFuture<*>? = null
        if (policy.ttfbTimeoutMs > 0L || policy.stallTimeoutMs > 0L) {
            watchdog = runCatching {
                scheduler.scheduleWithFixedDelay({
                    val stage = currentStage.get()
                    if (stage == MediaTransferStage.DECODE) return@scheduleWithFixedDelay
                    val budget = when (stage) {
                        MediaTransferStage.REQUEST, MediaTransferStage.TTFB -> policy.ttfbTimeoutMs
                        MediaTransferStage.TRANSFER -> policy.stallTimeoutMs
                        MediaTransferStage.DECODE -> Long.MAX_VALUE
                    }
                    if (budget > 0L && clock() - lastActivityAt.get() >= budget) {
                        if (stalledAtStage.compareAndSet(null, stage)) {
                            call.cancel()
                        }
                    }
                }, pollMs, pollMs, TimeUnit.MILLISECONDS)
            }.getOrNull()
        }

        var attemptCompletedTransfer = false
        var finalMime: String? = cursor.validatedMime
        var retryableFailure: Pair<MediaFailureReason, Throwable>? = null

        try {
            call.execute().use { response ->
                val headersAt = clock()
                lastActivityAt.set(headersAt)
                if (firstTtfbMs == null) firstTtfbMs = (headersAt - startedAt).coerceAtLeast(0L)
                lastHttpStatus = response.code

                if (response.header("Accept-Ranges")?.trim()?.equals("none", ignoreCase = true) == true) {
                    cursor.acceptsRanges = false
                }

                when (response.code) {
                    401 -> {
                        onUnauthorized(currentRoute)
                        failTerminal(currentStage.get(), MediaFailureReason.AUTH_EXPIRED, 401, "HttpStatus")
                    }
                    403 -> failTerminal(currentStage.get(), MediaFailureReason.FORBIDDEN, 403, "HttpStatus")
                    404 -> failTerminal(currentStage.get(), MediaFailureReason.NOT_FOUND, 404, "HttpStatus")
                    413 -> failTerminal(currentStage.get(), MediaFailureReason.TOO_LARGE, 413, "HttpStatus")
                    415, 422 -> failTerminal(currentStage.get(), MediaFailureReason.INVALID_FORMAT, response.code, "HttpStatus")
                    416 -> {
                        if (requestedOffset > 0L && versionResetRetries < policy.maxVersionResetRetries) {
                            throw RangeVersionMismatchException()
                        }
                        failTerminal(currentStage.get(), MediaFailureReason.HTTP_CLIENT_ERROR, 416, "HttpStatus")
                    }
                    408, 429, 500, 502, 503, 504 -> throw TransientHttpStatusException(response.code)
                    200, 206 -> Unit
                    else -> failTerminal(currentStage.get(), MediaFailureReason.HTTP_CLIENT_ERROR, response.code, "HttpStatus")
                }

                val body = response.body ?: failTerminal(
                    MediaTransferStage.TRANSFER,
                    MediaFailureReason.INVALID_FORMAT,
                    response.code,
                    "EmptyBody",
                )
                val mime = validateMime(body.contentType()?.toString()) ?: failTerminal(
                    MediaTransferStage.DECODE,
                    MediaFailureReason.INVALID_FORMAT,
                    response.code,
                    "InvalidContentType",
                )
                finalMime = mime
                cursor.validatedMime = mime

                val contentLength = body.contentLength()
                var expectedAttemptEnd: Long? = null

                if (response.code == 206) {
                    if (requestedOffset == 0L) {
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.INVALID_FORMAT, 206, "UnexpectedPartial")
                    }
                    val range = parseHttpContentRange(response.header("Content-Range"))
                    val respEtag = response.header("ETag")
                    val respLastMod = response.header("Last-Modified")
                    val etagChanged = cursor.validatorEtag != null && respEtag != null && cursor.validatorEtag != respEtag
                    val lastModChanged = cursor.validatorLastModified != null && respLastMod != null && cursor.validatorLastModified != respLastMod
                    val totalChanged = cursor.expectedTotalBytes != null && range != null && range.total != cursor.expectedTotalBytes
                    if (range == null || range.start != requestedOffset || etagChanged || lastModChanged || totalChanged) {
                        if (versionResetRetries < policy.maxVersionResetRetries) {
                            throw RangeVersionMismatchException()
                        }
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.INVALID_FORMAT, 206, "RangeMismatch")
                    }
                    if (contentLength >= 0L && contentLength != range.length) {
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.INVALID_FORMAT, 206, "LengthMismatch")
                    }
                    if (range.total > sink.maxCapacity) {
                        val limitReason = if (media == MediaTransferKind.PDF) MediaFailureReason.STORAGE_FULL else MediaFailureReason.TOO_LARGE
                        failTerminal(MediaTransferStage.TRANSFER, limitReason, 206, "SizeLimit")
                    }
                    cursor.expectedTotalBytes = range.total
                    cursor.validatorEtag = cursor.validatorEtag ?: respEtag
                    cursor.validatorLastModified = cursor.validatorLastModified ?: respLastMod
                    resumedBytes = maxOf(resumedBytes, requestedOffset)
                    expectedAttemptEnd = range.end + 1L
                } else {
                    // 200 OK full response: reset any partial buffer before streaming from byte 0.
                    if (requestedOffset > 0L) {
                        sink.reset()
                    }
                    if (contentLength == 0L) {
                        failTerminal(MediaTransferStage.DECODE, MediaFailureReason.INVALID_FORMAT, 200, "EmptyPayload")
                    }
                    if (contentLength > sink.maxCapacity) {
                        val limitReason = if (media == MediaTransferKind.PDF) MediaFailureReason.STORAGE_FULL else MediaFailureReason.TOO_LARGE
                        failTerminal(MediaTransferStage.TRANSFER, limitReason, 200, "SizeLimit")
                    }
                    cursor.expectedTotalBytes = contentLength.takeIf { it >= 0L }
                    cursor.validatorEtag = response.header("ETag")
                    cursor.validatorLastModified = response.header("Last-Modified")
                    expectedAttemptEnd = contentLength.takeIf { it >= 0L }
                }

                currentStage.set(MediaTransferStage.TRANSFER)
                lastActivityAt.set(clock())
                onProgress(
                    MediaTransferProgress(
                        media = media,
                        stage = MediaTransferStage.TRANSFER,
                        bytesRead = sink.bytesWritten,
                        totalBytes = cursor.expectedTotalBytes,
                        attempt = attempts,
                        resumedBytes = resumedBytes,
                    ),
                )

                val source = body.source()
                if (sink.bytesWritten == 0L && requiredPrefix != null && requiredPrefix.isNotEmpty()) {
                    val hasPrefix = source.request(requiredPrefix.size.toLong())
                    if (!hasPrefix) {
                        if (cursor.expectedTotalBytes != null && cursor.expectedTotalBytes!! > 0L) {
                            throw IncompleteBodyTransferException()
                        }
                        failTerminal(MediaTransferStage.DECODE, MediaFailureReason.INVALID_FORMAT, response.code, "InvalidMagic")
                    }
                    val actualPrefix = source.peek().readByteArray(requiredPrefix.size.toLong())
                    if (!actualPrefix.contentEquals(requiredPrefix)) {
                        failTerminal(MediaTransferStage.DECODE, MediaFailureReason.INVALID_FORMAT, response.code, "InvalidMagic")
                    }
                }

                var emittedChunk = false
                var lastEmitBytes = sink.bytesWritten
                var lastEmitAt = clock()

                while (true) {
                    if (isCancelled()) failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.CANCELLED, response.code, "Cancelled")
                    val n = source.read(chunkBuffer)
                    if (n < 0) break
                    if (n == 0) continue
                    val now = clock()
                    lastActivityAt.set(now)
                    val total = cursor.expectedTotalBytes
                    if (total != null && sink.bytesWritten + n > total) {
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.INVALID_FORMAT, response.code, "LengthOverflow")
                    }
                    try {
                        sink.write(chunkBuffer, 0, n)
                    } catch (_: MediaStorageLimitException) {
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.STORAGE_FULL, response.code, "StorageLimit")
                    } catch (_: MediaPayloadLimitException) {
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.TOO_LARGE, response.code, "PayloadLimit")
                    } catch (writeError: IOException) {
                        failTerminal(MediaTransferStage.TRANSFER, MediaFailureReason.STORAGE_FULL, response.code, writeError.javaClass.simpleName, writeError)
                    }
                    val bytesDelta = sink.bytesWritten - lastEmitBytes
                    val timeDelta = now - lastEmitAt
                    val doneNow = total != null && sink.bytesWritten >= total
                    if (!emittedChunk || doneNow || bytesDelta >= policy.progressMinBytesDelta || timeDelta >= policy.progressMinIntervalMs) {
                        emittedChunk = true
                        lastEmitBytes = sink.bytesWritten
                        lastEmitAt = now
                        onProgress(
                            MediaTransferProgress(
                                media = media,
                                stage = MediaTransferStage.TRANSFER,
                                bytesRead = sink.bytesWritten,
                                totalBytes = total,
                                attempt = attempts,
                                resumedBytes = resumedBytes,
                            ),
                        )
                    }
                }

                if (sink.bytesWritten == 0L) {
                    if (expectedAttemptEnd != null && expectedAttemptEnd > 0L) throw IncompleteBodyTransferException()
                    failTerminal(MediaTransferStage.DECODE, MediaFailureReason.INVALID_FORMAT, response.code, "EmptyPayload")
                }
                if (expectedAttemptEnd != null && sink.bytesWritten != expectedAttemptEnd) {
                    throw IncompleteBodyTransferException()
                }
                if (requiredPrefix != null && requiredPrefix.isNotEmpty()) {
                    val prefix = sink.readPrefix(requiredPrefix.size)
                    if (!prefix.contentEquals(requiredPrefix)) {
                        failTerminal(MediaTransferStage.DECODE, MediaFailureReason.INVALID_FORMAT, response.code, "InvalidMagic")
                    }
                }
                if (sink.bytesWritten > lastEmitBytes) {
                    onProgress(
                        MediaTransferProgress(
                            media = media,
                            stage = MediaTransferStage.TRANSFER,
                            bytesRead = sink.bytesWritten,
                            totalBytes = cursor.expectedTotalBytes,
                            attempt = attempts,
                            resumedBytes = resumedBytes,
                        ),
                    )
                }
                attemptCompletedTransfer = true
            }
        } catch (_: RangeVersionMismatchException) {
            versionResetRetries++
            sink.reset()
            cursor.clear()
            resumedBytes = 0L
            continue
        } catch (fatal: MediaTransferException) {
            throw fatal
        } catch (error: Throwable) {
            val stageAtError = currentStage.get()
            if (isCancelled()) {
                failTerminal(stageAtError, MediaFailureReason.CANCELLED, errorClass = "Cancelled", cause = error)
            }
            val stalledStage = stalledAtStage.get()
            val effectiveError: Throwable = if (stalledStage != null) {
                MediaStallException(stalledStage, sink.bytesWritten, cursor.expectedTotalBytes)
            } else {
                error
            }
            val effectiveStage = stalledStage ?: stageAtError
            val reason = when (effectiveError) {
                is TransientHttpStatusException -> MediaFailureReason.HTTP_TRANSIENT
                is IncompleteBodyTransferException -> MediaFailureReason.INCOMPLETE_BODY
                else -> classifyMediaIoFailure(
                    effectiveError,
                    effectiveStage,
                    networkInterrupted = call.isCanceled() && !isCancelled() && stalledStage == null,
                )
            }
            if (!reason.retryable || transientRetries >= policy.maxRetries) {
                failTerminal(
                    stage = effectiveStage,
                    reason = reason,
                    httpStatus = if (effectiveError is TransientHttpStatusException) effectiveError.statusCode else lastHttpStatus,
                    errorClass = effectiveError.javaClass.simpleName,
                    cause = effectiveError,
                )
            }
            retryableFailure = reason to effectiveError
        } finally {
            watchdog?.cancel(false)
            onBindCall(null)
        }

        if (attemptCompletedTransfer) {
            currentStage.set(MediaTransferStage.DECODE)
            val totalForDecode = cursor.expectedTotalBytes ?: sink.bytesWritten
            onProgress(
                MediaTransferProgress(
                    media = media,
                    stage = MediaTransferStage.DECODE,
                    bytesRead = sink.bytesWritten,
                    totalBytes = totalForDecode,
                    attempt = attempts,
                    resumedBytes = resumedBytes,
                ),
            )
            return try {
                val decoded = decode(sink, finalMime ?: "", totalForDecode)
                recordTerminal(MediaTransferStage.DECODE, "ok")
                decoded
            } catch (error: MediaTransferException) {
                if (error.record != null) throw error
                failTerminal(
                    stage = MediaTransferStage.DECODE,
                    reason = error.reason,
                    httpStatus = error.httpStatus ?: lastHttpStatus,
                    errorClass = error.javaClass.simpleName,
                    cause = error,
                    customMessage = error.message,
                )
            } catch (error: HistoryMediaFailure) {
                val reason = when (error.code) {
                    "CANCELLED" -> MediaFailureReason.CANCELLED
                    "IMAGE_TOO_LARGE", "DOCUMENT_TOO_LARGE", "PDF_TOO_LARGE" -> MediaFailureReason.TOO_LARGE
                    else -> MediaFailureReason.DECODE_FAILED
                }
                failTerminal(
                    stage = MediaTransferStage.DECODE,
                    reason = reason,
                    errorClass = error.javaClass.simpleName,
                    cause = error,
                    customMessage = error.message,
                )
            } catch (error: Throwable) {
                failTerminal(
                    stage = MediaTransferStage.DECODE,
                    reason = MediaFailureReason.DECODE_FAILED,
                    errorClass = error.javaClass.simpleName,
                    cause = error,
                )
            }
        }

        val (retryReason, _) = retryableFailure!!
        transientRetries++
        onProgress(
            MediaTransferProgress(
                media = media,
                stage = currentStage.get(),
                bytesRead = sink.bytesWritten,
                totalBytes = cursor.expectedTotalBytes,
                attempt = attempts + 1,
                resumedBytes = sink.bytesWritten,
                retrying = true,
                retryReason = retryReason,
            ),
        )
        val delayMs = policy.retryDelaysMs.getOrElse(transientRetries - 1) {
            policy.retryDelaysMs.lastOrNull() ?: 250L
        }
        if (delayMs > 0L) {
            try {
                sleep(delayMs)
            } catch (interrupted: InterruptedException) {
                Thread.currentThread().interrupt()
                failTerminal(currentStage.get(), MediaFailureReason.CANCELLED, errorClass = "InterruptedException", cause = interrupted)
            }
        }
        if (isCancelled()) failTerminal(currentStage.get(), MediaFailureReason.CANCELLED, errorClass = "Cancelled")
        if (recoverRoute != null) {
            val nextRoute = try {
                recoverRoute(currentRoute, retryReason)
            } catch (recoveryError: Throwable) {
                if (phonePinMismatch(recoveryError)) {
                    failTerminal(MediaTransferStage.REQUEST, MediaFailureReason.PIN_MISMATCH, errorClass = "LanCertificateMismatch", cause = recoveryError)
                }
                null
            }
            if (nextRoute != null) currentRoute = nextRoute
        }
    }
}

/**
 * Reusable resumable HTTP GET transfer for bounded images (up to [maxBytes], default 8 MiB).
 * Gives images the same stage telemetry (request -> ttfb -> transfer -> decode), active stall
 * detection, idempotent Range resume, and zero-PII diagnostic recording as PDFs.
 */
internal fun <Route, R> downloadResumableImage(
    initialRoute: Route,
    maxBytes: Long = MAX_HISTORY_IMAGE_BYTES,
    sink: MemoryMediaSink = MemoryMediaSink(maxBytes),
    cursor: MediaResumeCursor = MediaResumeCursor(),
    policy: MediaTransferPolicy = MediaTransferPolicy(
        progressMinBytesDelta = 32L * 1024L,
        chunkBytes = 32 * 1024,
    ),
    recorder: MediaTransferRecorder? = null,
    scheduler: ScheduledExecutorService = MediaWatchdogExecutor.shared,
    clock: () -> Long = System::currentTimeMillis,
    wallClock: () -> Long = System::currentTimeMillis,
    sleep: (Long) -> Unit = { ms -> if (ms > 0L) Thread.sleep(ms) },
    isCancelled: () -> Boolean = { false },
    onBindCall: (Call?) -> Unit = {},
    onUnauthorized: (Route) -> Unit = {},
    recoverRoute: ((Route, MediaFailureReason) -> Route?)? = null,
    clientForRoute: (Route) -> OkHttpClient,
    requestForRoute: (Route) -> Request,
    onProgress: (MediaTransferProgress) -> Unit = {},
    decode: (ByteArray, String) -> R,
): R = executeResumableMediaGet(
    media = MediaTransferKind.IMAGE,
    initialRoute = initialRoute,
    sink = sink,
    cursor = cursor,
    policy = policy,
    recorder = recorder,
    scheduler = scheduler,
    clock = clock,
    wallClock = wallClock,
    sleep = sleep,
    isCancelled = isCancelled,
    onBindCall = onBindCall,
    onUnauthorized = onUnauthorized,
    recoverRoute = recoverRoute,
    clientForRoute = clientForRoute,
    requestForRoute = requestForRoute,
    validateMime = ::historyImageMime,
    requiredPrefix = null,
    onProgress = onProgress,
    decode = { completedSink, mime, _ ->
        val bytes = (completedSink as MemoryMediaSink).toByteArray()
        decode(bytes, mime)
    },
)

