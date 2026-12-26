package local.deskduo.app

import android.app.Activity
import android.app.AlertDialog
import android.app.Dialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.graphics.Color
import android.os.*
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.*
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.roundToInt

/** UI state lives on the main thread. Only one render request is in flight at a time. */
internal class PdfViewerDialog(
    private val host: Activity,
    private val gateway: String,
    private val path: String,
    startPage: Int,
    private val download: (PdfDownload, (Int) -> Unit, (ParcelFileDescriptor) -> Unit, (String) -> Unit) -> Unit,
    private val downloadRich: (
        (
            PdfDownload,
            (MediaTransferProgress) -> Unit,
            (ParcelFileDescriptor) -> Unit,
            (MediaTransferException) -> Unit,
        ) -> Unit
    )? = null,
    private val diagnosticsRecorder: MediaTransferRecorder? = null,
) : Dialog(host, android.R.style.Theme_Material_NoActionBar) {
    private val main = Handler(Looper.getMainLooper())
    private val sheet = PdfPageView(context)
    private val status = TextView(context)
    private val progress = ProgressBar(context)
    private var page = startPage.coerceAtLeast(1) - 1
    private var count = 0
    private var rendered = 0
    private var rendering = false
    private var load: PdfDownload? = null
    private var resumableLoad: PdfDownload? = null
    private var lastDownloadedBytes = 0L
    private var fd: ParcelFileDescriptor? = null
    private var connection: ServiceConnection? = null
    private var service: Messenger? = null
    private var receiver: Messenger? = null
    private var jump: AlertDialog? = null

    private fun dp(n: Int) = (context.resources.displayMetrics.density * n).roundToInt()
    private fun button(label: String, description: String, action: () -> Unit) =
        Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            text = label
            isAllCaps = false
            contentDescription = description
            textSize = 16f
            setTextColor(0xffabcfff.toInt())
            minWidth = 0
            minimumWidth = 0
            setPadding(0, 0, 0, 0)
            isSingleLine = true
            setAutoSizeTextTypeUniformWithConfiguration(11, 17, 1, android.util.TypedValue.COMPLEX_UNIT_SP)
            setOnClickListener { action() }
        }
    private val prev = button("上一页", "上一页") { go(page - 1) }
    private val next = button("下一页", "下一页") { go(page + 1) }
    private val position = button("", "跳转到指定页") { jumpToPage() }
    private val smaller = button("−", "缩小") { sheet.zoomTo(sheet.zoom / 1.5f) }
    private val scale = button("", "适合整页") { sheet.zoomTo(1f) }
    private val larger = button("＋", "放大") { sheet.zoomTo(sheet.zoom * 1.5f) }
    private val retry = button("重新加载", "重新加载") { begin() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xff171a21.toInt())
        }
        window?.let { WindowCompat.setDecorFitsSystemWindows(it, false) }
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            insets
        }
        val title = TextView(context).apply {
            text = path.substringAfterLast('/')
            textSize = 16f
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.MIDDLE
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, 0, 0)
        }
        root.addView(LinearLayout(context).apply {
            addView(title, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
            addView(button("关闭", "关闭 PDF 预览") { dismiss() }, dp(64), MATCH_PARENT)
        }, MATCH_PARENT, dp(52))
        sheet.contentDescription = "PDF 页面。左右滑动翻页，双击或双指缩放"
        sheet.onTurn = { go(page + it) }
        sheet.onZoom = { controls() }
        sheet.onResolution = { render() }
        status.apply {
            textSize = 15f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(10), dp(24), dp(10))
        }
        val overlay = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            addView(progress, dp(34), dp(34))
            addView(status, WRAP_CONTENT, WRAP_CONTENT)
            addView(retry, dp(160), dp(50))
        }
        root.addView(FrameLayout(context).apply {
            setBackgroundColor(0xff0c0e13.toInt())
            addView(sheet, MATCH_PARENT, MATCH_PARENT)
            addView(overlay, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER))
        }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        root.addView(LinearLayout(context).apply {
            for (control in listOf(prev, position, next, smaller, scale, larger)) {
                val weight = when (control) { position -> 1.7f; smaller, larger -> .85f; else -> 1.12f }
                addView(control, LinearLayout.LayoutParams(0, MATCH_PARENT, weight))
            }
        }, MATCH_PARENT, dp(56))
        setContentView(root)
        window?.setLayout(MATCH_PARENT, MATCH_PARENT)
        begin()
    }

    private fun controls() {
        fun enable(view: View, active: Boolean) {
            view.isEnabled = active
            view.alpha = if (active) 1f else .38f
        }
        position.text = if (count > 0) (page + 1).toString() + " / " + count else "—"
        position.contentDescription = "跳转页码 " + position.text
        scale.text = (sheet.zoom * 100).roundToInt().toString() + "%"
        scale.contentDescription = "适合整页 " + scale.text
        enable(prev, count > 0 && page > 0)
        enable(next, page + 1 < count)
        enable(position, count > 1)
        enable(smaller, rendered > 0 && sheet.zoom > 1)
        enable(scale, rendered > 0)
        enable(larger, rendered > 0 && sheet.zoom < 6)
    }

    private fun jumpToPage() {
        val number = EditText(context).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            hint = "1 – " + count
            setText((page + 1).toString())
            selectAll()
        }
        val prompt = AlertDialog.Builder(context).setTitle("跳转到页码").setView(number)
            .setNegativeButton("取消", null).setPositiveButton("跳转", null).show()
        jump = prompt
        prompt.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val n = number.text.toString().toIntOrNull()
            if (n == null || n !in 1..count) number.error = "请输入 1 到 " + count + " 之间的页码"
            else { prompt.dismiss(); go(n - 1) }
        }
    }

    private fun showStatus(message: String, error: Boolean = false, canResume: Boolean = false) {
        progress.visibility = if (!error && message.isNotEmpty()) View.VISIBLE else View.GONE
        retry.visibility = if (error) View.VISIBLE else View.GONE
        if (error) {
            val label = if (canResume) "继续加载" else "重新加载"
            retry.text = label
            retry.contentDescription = label
        }
        status.visibility = if (message.isNotEmpty()) View.VISIBLE else View.GONE
        status.text = message
    }

    private fun begin() {
        val reuse = resumableLoad?.takeIf { it.hasResumablePartial() }
        resumableLoad = null
        val task = if (reuse != null) {
            reuse.prepareForManualRetry()
            reuse
        } else {
            try {
                PdfDownload(gateway, path)
            } catch (error: HistoryMediaFailure) {
                fail(error.message ?: "文件路径无效。")
                return
            }
        }
        load = task
        controls()
        val initialProgress = MediaTransferProgress(
            media = MediaTransferKind.PDF,
            stage = MediaTransferStage.REQUEST,
            bytesRead = task.lastBytesRead,
            totalBytes = task.lastTotalBytes,
            attempt = if (reuse != null) 2 else 1,
            resumedBytes = if (reuse != null) task.lastBytesRead else 0L,
        )
        showStatus(initialProgress.formatStatus())
        val rich = downloadRich
        if (rich != null) {
            rich(task, { transferProgress ->
                main.post {
                    if (load === task) {
                        lastDownloadedBytes = transferProgress.bytesRead
                        showStatus(transferProgress.formatStatus())
                    }
                }
            }, { file ->
                main.post {
                    if (load === task) {
                        lastDownloadedBytes = task.lastBytesRead
                        connect(task, file)
                    } else {
                        file.close()
                    }
                }
            }, { failure ->
                main.post {
                    if (load === task) failTransfer(task, failure)
                }
            })
        } else {
            download(task, { percent ->
                main.post {
                    if (load === task) {
                        val label = if (percent <= 0) "传输中 · 已建立连接，正在接收数据…" else "传输中 · $percent%"
                        showStatus(label)
                    }
                }
            }, { file ->
                main.post { if (load === task) connect(task, file) else file.close() }
            }, { reason ->
                main.post { if (load === task) fail(reason) }
            })
        }
    }

    private fun connect(task: PdfDownload, file: ParcelFileDescriptor) {
        showStatus(
            MediaTransferProgress(
                media = MediaTransferKind.PDF,
                stage = MediaTransferStage.DECODE,
                bytesRead = lastDownloadedBytes,
                totalBytes = lastDownloadedBytes.takeIf { it > 0L },
            ).formatStatus(),
        )
        fd = file
        receiver = Messenger(Handler(Looper.getMainLooper()) {
            if (load === task) receive(it)
            true
        })
        val binding = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                if (load !== task) return
                service = Messenger(binder)
                val descriptor = fd ?: return
                fd = null
                descriptor.use {
                    send(Message.obtain(null, PdfRenderService.OPEN).apply { data.putParcelable("fd", descriptor) })
                }
            }
            override fun onServiceDisconnected(name: ComponentName) {
                if (load === task) failDecode(MediaFailureReason.DECODE_FAILED, "ServiceDisconnected", "解析渲染阶段中断：PDF 阅读器已断开，请重试。")
            }
            override fun onBindingDied(name: ComponentName) = onServiceDisconnected(name)
            override fun onNullBinding(name: ComponentName) = onServiceDisconnected(name)
        }
        connection = binding
        if (!runCatching { host.bindService(Intent(host, PdfRenderService::class.java), binding, Context.BIND_AUTO_CREATE) }
                .getOrDefault(false)) failDecode(MediaFailureReason.DECODE_FAILED, "BindServiceFailed", "解析渲染阶段失败：无法启动 PDF 阅读器，请重试。")
    }

    private fun send(msg: Message) {
        msg.replyTo = receiver
        try { requireNotNull(service).send(msg) }
        catch (_: Exception) { failDecode(MediaFailureReason.DECODE_FAILED, "RemoteException", "解析渲染阶段中断：PDF 阅读器暂不可用，请重试。") }
    }

    @Suppress("DEPRECATION")
    private fun receive(msg: Message) {
        when (msg.what) {
            PdfRenderService.OPEN -> {
                count = msg.arg1
                go(page.coerceIn(0, count - 1))
            }
            PdfRenderService.PAGE -> {
                rendering = false
                if (page == msg.arg1) {
                    val bitmap = msg.data.getParcelable<Bitmap>("bitmap")
                        ?: return failDecode(MediaFailureReason.DECODE_FAILED, "MissingBitmap", "解析渲染阶段失败：无法显示这一页。")
                    rendered = msg.arg2
                    sheet.setBitmap(bitmap)
                    showStatus("")
                    controls()
                }
                render()
            }
            PdfRenderService.ERROR -> {
                val reason = if (msg.arg1 == 1) MediaFailureReason.PASSWORD_PROTECTED else MediaFailureReason.DECODE_FAILED
                val errorClass = if (msg.arg1 == 1) "SecurityException" else "PdfRendererError"
                failDecode(reason, errorClass)
            }
        }
    }

    private fun go(index: Int) {
        if (index !in 0 until count) return
        page = index
        rendered = 0
        sheet.setBitmap(null)
        showStatus("解析渲染 · 正在渲染第 " + (index + 1) + " 页…")
        render()
    }

    private fun render() {
        if (count == 0 || rendering || sheet.width == 0 || rendered >= sheet.requestedWidth) return
        rendering = true
        send(Message.obtain(null, PdfRenderService.PAGE, page, sheet.requestedWidth))
    }

    private fun failTransfer(task: PdfDownload, failure: MediaTransferException) {
        val preserve = failure.canResume && task.hasResumablePartial()
        if (preserve) {
            // Keep partial temp file on disk until manual retry or dialog dismiss.
            load = null
            resumableLoad = task
            releaseServiceOnly()
        } else {
            release()
        }
        showStatus(failure.message ?: "无法预览 PDF。", error = true, canResume = preserve)
    }

    private fun failDecode(reason: MediaFailureReason, errorClass: String, overrideMessage: String? = null) {
        diagnosticsRecorder?.record(
            MediaTransferRecord(
                at = System.currentTimeMillis(),
                media = MediaTransferKind.PDF,
                stage = MediaTransferStage.DECODE,
                outcome = "failed",
                bytesRead = lastDownloadedBytes,
                totalBytes = lastDownloadedBytes.takeIf { it > 0L },
                errorClass = errorClass,
                reason = reason,
            ),
        )
        val message = overrideMessage ?: formatMediaFailureMessage(
            media = MediaTransferKind.PDF,
            stage = MediaTransferStage.DECODE,
            reason = reason,
            bytesRead = lastDownloadedBytes,
            totalBytes = lastDownloadedBytes.takeIf { it > 0L },
        )
        fail(message)
    }

    private fun fail(message: String) {
        release()
        showStatus(message, error = true, canResume = false)
    }

    private fun releaseServiceOnly() {
        jump?.dismiss()
        jump = null
        fd?.close()
        fd = null
        runCatching { service?.send(Message.obtain(null, PdfRenderService.CLOSE).also { it.replyTo = receiver }) }
        connection?.let { runCatching { host.unbindService(it) } }
        connection = null
        service = null
        receiver = null
        count = 0
        rendering = false
        rendered = 0
        sheet.setBitmap(null)
    }

    private fun release() {
        load?.cancel()
        load = null
        resumableLoad?.cancel()
        resumableLoad = null
        releaseServiceOnly()
    }

    override fun onStop() {
        release()
        super.onStop()
    }
}
