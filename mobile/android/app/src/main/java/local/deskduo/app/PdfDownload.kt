package local.deskduo.app

import android.os.ParcelFileDescriptor
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.ScheduledExecutorService

private val PDF_MAGIC_PREFIX = "%PDF-".toByteArray(Charsets.US_ASCII)
private const val STALE_PDF_TEMP_AGE_MS = 15L * 60L * 1000L

internal fun pdfMediaMime(value: String?): String? {
    val clean = value?.substringBefore(';')?.trim()?.lowercase()
    return if (clean == "application/pdf") "application/pdf" else null
}

/**
 * A full, seekable snapshot is needed by PdfRenderer. Never serialize document bytes into JS.
 * Supports explicit stage telemetry, active stall detection, and idempotent HTTP Range resume.
 */
internal class PdfDownload(val gateway: String, path: String) {
    val request = HistoryMediaRequest(gateway, path, HistoryMedia.PDF)
    internal val resumeCursor = MediaResumeCursor()

    @Volatile private var active: Call? = null
    @Volatile private var partialFile: File? = null
    @Volatile var cancelled = false
        private set
    @Volatile var lastBytesRead: Long = 0L
        private set
    @Volatile var lastTotalBytes: Long? = null
        private set

    fun bind(call: Call) {
        active = call
        if (cancelled) call.cancel()
    }

    internal fun bindOrClear(call: Call?) {
        active = call
        if (call != null && cancelled) call.cancel()
    }

    fun cancel() {
        cancelled = true
        active?.cancel()
        discardPartial()
    }

    internal fun prepareForManualRetry() {
        if (cancelled) return
        active = null
    }

    internal fun hasResumablePartial(): Boolean {
        val file = partialFile ?: return false
        return !cancelled && file.exists() && file.length() > 0L
    }

    internal fun discardPartial() {
        val file = partialFile
        partialFile = null
        resumeCursor.clear()
        if (file != null) runCatching { file.delete() }
    }

    fun checkActive() {
        if (cancelled) throw HistoryMediaFailure("CANCELLED", "已关闭预览。")
    }

    /** Legacy single-response streaming path kept compatible while callers migrate to [downloadResumableFd]. */
    fun download(directory: File, response: Response, progress: (Int) -> Unit): ParcelFileDescriptor {
        checkActive()
        val file = File.createTempFile("pdf-", ".tmp", directory)
        try {
            file.outputStream().use { sink ->
                val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
                try {
                    // Android keeps an unlinked file alive until the last descriptor is closed.
                    if (!file.delete()) throw IOException("Cannot unlink preview")
                    copyVerifiedPdf(response, sink, directory.usableSpace, ::checkActive, progress)
                    checkActive()
                    return fd
                } catch (error: Throwable) {
                    fd.close()
                    throw error
                }
            }
        } finally {
            file.delete()
        }
    }

    private fun acquireTempFile(directory: File, nowMs: Long): File {
        val existing = partialFile
        if (existing != null && existing.exists() && existing.isFile) {
            return existing
        }
        sweepStalePdfTemps(directory, nowMs)
        val created = File.createTempFile("pdf-", ".tmp", directory)
        runCatching { created.deleteOnExit() }
        partialFile = created
        return created
    }

    /**
     * Pure-JVM testable resumable PDF download supporting explicit stage progress
     * (`request` -> `ttfb` -> `transfer` -> `decode`), active stall watchdog, bounded
     * idempotent HTTP `Range` resume, and manual retry continuation on transient failure.
     */
    internal fun <Route, R> downloadResumable(
        directory: File,
        initialRoute: Route,
        policy: MediaTransferPolicy = MediaTransferPolicy(),
        recorder: MediaTransferRecorder? = null,
        scheduler: ScheduledExecutorService = MediaWatchdogExecutor.shared,
        clock: () -> Long = System::currentTimeMillis,
        wallClock: () -> Long = System::currentTimeMillis,
        sleep: (Long) -> Unit = { ms -> if (ms > 0L) Thread.sleep(ms) },
        freeSpace: Long = directory.usableSpace,
        onUnauthorized: (Route) -> Unit = {},
        recoverRoute: ((Route, MediaFailureReason) -> Route?)? = null,
        onCallChanged: (Call?) -> Unit = {},
        clientForRoute: (Route) -> OkHttpClient,
        requestForRoute: (Route) -> Request,
        onProgress: (MediaTransferProgress) -> Unit = {},
        decode: (File, Long) -> R,
    ): R {
        if (cancelled) {
            throw MediaTransferException(
                media = MediaTransferKind.PDF,
                stage = MediaTransferStage.REQUEST,
                reason = MediaFailureReason.CANCELLED,
            )
        }
        val file = acquireTempFile(directory, wallClock())
        val existingBytes = file.length().coerceAtLeast(0L)
        val maxCapacity = if (Long.MAX_VALUE - existingBytes < freeSpace.coerceAtLeast(0L)) {
            Long.MAX_VALUE
        } else {
            existingBytes + freeSpace.coerceAtLeast(0L)
        }
        val sink = TempFileMediaSink(file, maxCapacity)
        var completed = false
        var keepPartialForManualRetry = false
        try {
            val result = executeResumableMediaGet(
                media = MediaTransferKind.PDF,
                initialRoute = initialRoute,
                sink = sink,
                cursor = resumeCursor,
                policy = policy,
                recorder = recorder,
                scheduler = scheduler,
                clock = clock,
                wallClock = wallClock,
                sleep = sleep,
                isCancelled = { cancelled },
                onBindCall = { call ->
                    bindOrClear(call)
                    onCallChanged(call)
                },
                onUnauthorized = onUnauthorized,
                recoverRoute = recoverRoute,
                clientForRoute = clientForRoute,
                requestForRoute = requestForRoute,
                validateMime = ::pdfMediaMime,
                requiredPrefix = PDF_MAGIC_PREFIX,
                onProgress = { progress ->
                    lastBytesRead = progress.bytesRead
                    lastTotalBytes = progress.totalBytes
                    onProgress(progress)
                },
                decode = { completedSink, _, _ ->
                    completedSink.close()
                    if (cancelled) {
                        throw MediaTransferException(
                            media = MediaTransferKind.PDF,
                            stage = MediaTransferStage.DECODE,
                            reason = MediaFailureReason.CANCELLED,
                            bytesRead = completedSink.bytesWritten,
                            totalBytes = resumeCursor.expectedTotalBytes,
                        )
                    }
                    decode(file, completedSink.bytesWritten)
                },
            )
            completed = true
            partialFile = null
            resumeCursor.clear()
            return result
        } catch (error: MediaTransferException) {
            lastBytesRead = error.bytesRead
            lastTotalBytes = error.totalBytes
            keepPartialForManualRetry = error.canResume && !cancelled && file.exists() && file.length() > 0L
            throw error
        } finally {
            sink.close()
            if (!completed && !keepPartialForManualRetry) {
                discardPartial()
                runCatching { file.delete() }
            }
        }
    }

    /** Android entrypoint returning an unlinked read-only [ParcelFileDescriptor] for [PdfRenderService]. */
    internal fun <Route> downloadResumableFd(
        directory: File,
        initialRoute: Route,
        policy: MediaTransferPolicy = MediaTransferPolicy(),
        recorder: MediaTransferRecorder? = null,
        scheduler: ScheduledExecutorService = MediaWatchdogExecutor.shared,
        onUnauthorized: (Route) -> Unit = {},
        recoverRoute: ((Route, MediaFailureReason) -> Route?)? = null,
        onCallChanged: (Call?) -> Unit = {},
        clientForRoute: (Route) -> OkHttpClient,
        requestForRoute: (Route) -> Request,
        onProgress: (MediaTransferProgress) -> Unit = {},
    ): ParcelFileDescriptor = downloadResumable(
        directory = directory,
        initialRoute = initialRoute,
        policy = policy,
        recorder = recorder,
        scheduler = scheduler,
        onUnauthorized = onUnauthorized,
        recoverRoute = recoverRoute,
        onCallChanged = onCallChanged,
        clientForRoute = clientForRoute,
        requestForRoute = requestForRoute,
        onProgress = onProgress,
        decode = { file, _ ->
            val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            try {
                // Android keeps an unlinked file alive until the last descriptor is closed.
                if (!file.delete()) throw IOException("Cannot unlink preview")
                if (cancelled) {
                    throw MediaTransferException(
                        media = MediaTransferKind.PDF,
                        stage = MediaTransferStage.DECODE,
                        reason = MediaFailureReason.CANCELLED,
                    )
                }
                fd
            } catch (error: Throwable) {
                fd.close()
                runCatching { file.delete() }
                throw error
            }
        },
    )
}

private fun sweepStalePdfTemps(directory: File, nowMs: Long) {
    val files = directory.listFiles { _, name -> name.startsWith("pdf-") && name.endsWith(".tmp") } ?: return
    for (candidate in files) {
        val age = nowMs - candidate.lastModified()
        if (age >= STALE_PDF_TEMP_AGE_MS) {
            runCatching { candidate.delete() }
        }
    }
}

internal fun copyVerifiedPdf(
    response: Response,
    sink: OutputStream,
    freeSpace: Long,
    check: () -> Unit = {},
    progress: (Int) -> Unit = {},
    onStageProgress: (MediaTransferProgress) -> Unit = {},
) {
    fun fail(message: String): Nothing = throw HistoryMediaFailure("PDF_UNAVAILABLE", message)
    when (response.code) {
        200 -> Unit
        401 -> fail("手机配对已失效，请重新连接电脑。")
        403 -> fail("该文件不在电脑允许预览的范围内。")
        404 -> fail("电脑上没有找到 PDF，文件可能已移动。")
        else -> fail("电脑暂时无法提供这份 PDF，请稍后重试。")
    }
    val body = response.body ?: fail("电脑返回了空文件。")
    val mime = body.contentType()
    if (mime?.type != "application" || mime.subtype != "pdf") fail("返回内容不是 PDF。")
    val size = body.contentLength()
    if (size == 0L || size > freeSpace) fail(if (size == 0L) "PDF 内容为空。" else "手机存储空间不足。")
    val totalOrNull = size.takeIf { it >= 0L }
    onStageProgress(
        MediaTransferProgress(
            media = MediaTransferKind.PDF,
            stage = MediaTransferStage.TRANSFER,
            bytesRead = 0L,
            totalBytes = totalOrNull,
        ),
    )
    val source = body.source()
    if (!source.request(5) || source.peek().readUtf8(5) != "%PDF-") fail("PDF 格式无效，请确认电脑上的文件已生成完成。")
    val bytes = ByteArray(64 * 1024)
    var done = 0L
    var lastPercent = -1
    var emittedFirst = false
    var lastStageBytes = 0L
    while (true) {
        check()
        val n = source.read(bytes)
        if (n < 0) break
        done += n
        if (done > freeSpace) fail("手机存储空间不足。")
        if (size >= 0 && done > size) fail("PDF 长度不一致，请重新打开。")
        try {
            sink.write(bytes, 0, n)
        } catch (_: IOException) {
            fail("临时文件写入失败，请检查手机存储空间。")
        }
        val completed = size > 0 && done >= size
        if (!emittedFirst || completed || done - lastStageBytes >= 64L * 1024L) {
            emittedFirst = true
            lastStageBytes = done
            onStageProgress(
                MediaTransferProgress(
                    media = MediaTransferKind.PDF,
                    stage = MediaTransferStage.TRANSFER,
                    bytesRead = done,
                    totalBytes = totalOrNull,
                ),
            )
        }
        val percent = if (size > 0) (100L * done / size).toInt() else -1
        if (percent > lastPercent) {
            lastPercent = percent
            progress(percent)
        }
    }
    if (size >= 0 && done != size) fail("PDF 未传输完整，请重试。")
    onStageProgress(
        MediaTransferProgress(
            media = MediaTransferKind.PDF,
            stage = MediaTransferStage.DECODE,
            bytesRead = done,
            totalBytes = totalOrNull ?: done,
        ),
    )
}
