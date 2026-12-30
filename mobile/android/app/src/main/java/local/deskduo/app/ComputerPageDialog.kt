package local.deskduo.app

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.graphics.Bitmap
import android.os.Bundle
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.roundToInt

/** This WebView never hosts Capacitor. Only same-view reads can leave through the native transport. */
internal class ComputerPageDialog(
    host: Activity,
    private val page: ComputerPage,
    private val read: (String) -> ComputerResource,
    private val dispose: () -> Unit,
) : Dialog(host, android.R.style.Theme_Material_NoActionBar) {
    private val browser = WebView(context)
    private val notice = TextView(context)
    private var failed = false
    @Volatile private var closed = false

    private fun dp(n: Int) = (context.resources.displayMetrics.density * n).roundToInt()
    private fun action(label: String, click: () -> Unit) =
        Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            text = label
            setTextColor(0xffabcfff.toInt())
            textSize = 15f
            setPadding(0, 0, 0, 0)
            setOnClickListener { click() }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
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
            text = page.origin
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.MIDDLE
            textSize = 15f
            setTextColor(0xfff3f6ff.toInt())
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, 0, 0)
        }
        root.addView(LinearLayout(context).apply {
            addView(title, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
            addView(action("刷新") { load() }, dp(60), MATCH_PARENT)
            addView(action("关闭") { dismiss() }, dp(60), MATCH_PARENT)
        }, MATCH_PARENT, dp(52))
        notice.apply {
            setPadding(dp(18), dp(14), dp(18), dp(14))
            textSize = 15f
            setTextColor(0xffe4ebfa.toInt())
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        root.addView(notice, MATCH_PARENT, WRAP_CONTENT)
        root.addView(browser, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        setContentView(root)

        browser.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            javaScriptEnabled = true
            domStorageEnabled = false
            setGeolocationEnabled(false)
            builtInZoomControls = true
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        browser.setDownloadListener { _, _, _, _, _ -> }
        browser.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                closed || page.resource(request.url.toString(), request.method) == null

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val path = page.resource(request.url.toString(), request.method)
                if (closed || path == null) return result(ComputerResource(403))
                val item = try { read(path) } catch (_: Exception) { ComputerResource(503) }
                if (item.status != 200 && (request.isForMainFrame || path != "/favicon.ico")) {
                    view.post { if (!closed) problem(item.status, request.isForMainFrame) }
                }
                return result(item)
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                if (!failed && !closed) notice.visibility = View.VISIBLE
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (!closed && !failed) notice.visibility = View.GONE
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!closed && request.isForMainFrame) problem(503, true)
            }
        }
        load()
    }

    private fun load() {
        failed = false
        notice.text = "正在通过已配对电脑打开网页…"
        notice.visibility = View.VISIBLE
        browser.visibility = View.VISIBLE
        val current = browser.url
        if (current != null && page.resource(current, "GET") != null) browser.reload()
        else browser.loadUrl(page.entry)
    }

    private fun result(data: ComputerResource): WebResourceResponse {
        val headers = mapOf(
            "Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff", "Referrer-Policy" to "no-referrer",
            "X-DNS-Prefetch-Control" to "off",
            "Content-Security-Policy" to "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
                "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
                "font-src 'self' data:; connect-src 'self'; worker-src 'none'; object-src 'none'; frame-src 'none'",
        )
        val ok = data.status == 200
        return WebResourceResponse(data.type, "UTF-8", if (ok) 200 else data.status.takeIf { it in 400..599 } ?: 502,
            if (ok) "OK" else "Unavailable", headers, data.bytes.inputStream())
    }

    private fun problem(status: Int, main: Boolean) {
        if (failed && !main) return
        failed = true
        if (main) browser.visibility = View.INVISIBLE
        notice.visibility = View.VISIBLE
        notice.text = when (status) {
            401 -> "电脑配对已失效，请重新连接后打开。"
            403 -> if (main) "电脑未允许此网页。请在电脑网关数据目录的 phone-web-previews.txt 中添加可信地址（如 http://127.0.0.1:端口）后刷新。"
                else "部分资源未获电脑授权，请检查 phone-web-previews.txt 中的路径。"
            400 -> "该地址或端口不支持手机预览。"
            404 -> "电脑上找不到此页面或资源。"
            413 -> "网页资源超过 5 MB，无法预览。"
            415 -> "此资源类型暂不支持预览。"
            502 -> "电脑上的网页未启动或返回了不支持的响应，请检查后刷新。"
            504 -> "等待电脑网页超时，请刷新重试。"
            else -> "无法读取电脑网页，请检查连接后刷新。"
        }
    }

    override fun onStop() {
        if (!closed) {
            closed = true
            dispose()
            browser.stopLoading()
            (browser.parent as? LinearLayout)?.removeView(browser)
            browser.destroy()
        }
        super.onStop()
    }
}
