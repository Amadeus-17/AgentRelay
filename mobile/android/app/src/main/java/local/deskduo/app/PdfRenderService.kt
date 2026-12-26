package local.deskduo.app

import android.app.Service
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Message
import android.os.Messenger
import android.os.ParcelFileDescriptor
import android.os.RemoteException
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/** No network or app storage permissions. Only an open read-only descriptor crosses Binder. */
class PdfRenderService : Service() {
    companion object {
        internal const val OPEN = 1
        internal const val PAGE = 2
        internal const val CLOSE = 3
        internal const val ERROR = 4
    }
    private val thread = HandlerThread("pdf-page")
    private lateinit var handler: Handler
    private var owner: IBinder? = null
    private var pdf: PdfRenderer? = null

    override fun onCreate() {
        super.onCreate()
        thread.start()
        handler = Handler(thread.looper) { receive(it); true }
    }

    override fun onBind(intent: Intent): IBinder = Messenger(handler).binder
    override fun onDestroy() {
        handler.post { release() }
        thread.quitSafely()
        super.onDestroy()
    }

    private fun release() {
        owner = null
        pdf?.close()
        pdf = null
    }

    @Suppress("DEPRECATION")
    private fun receive(msg: Message) {
        val target = msg.replyTo ?: return
        if (msg.what != OPEN && target.binder != owner) return
        val reply = Message.obtain()
        var pageBitmap: Bitmap? = null
        try {
            when (msg.what) {
                OPEN -> {
                    release()
                    owner = target.binder
                    val descriptor = requireNotNull(msg.data.getParcelable<ParcelFileDescriptor>("fd"))
                    try { pdf = PdfRenderer(descriptor) }
                    catch (t: Throwable) { descriptor.close(); throw t }
                    reply.what = OPEN
                    reply.arg1 = requireNotNull(pdf).pageCount
                    require(reply.arg1 > 0)
                }
                PAGE -> {
                    val index = msg.arg1
                    requireNotNull(pdf).openPage(index).use { page ->
                        val width = page.width.toDouble()
                        val height = page.height.toDouble()
                        require(width > 0 && height > 0)
                        // Re-render on zoom. Limit pixel allocation, not document length.
                        val factor = min(min(msg.arg2.coerceAtLeast(1) / width, 6144.0 / maxOf(width, height)),
                            sqrt(6_000_000.0 / (width * height)))
                        val bitmap = Bitmap.createBitmap((width * factor).roundToInt().coerceAtLeast(1),
                            (height * factor).roundToInt().coerceAtLeast(1), Bitmap.Config.ARGB_8888)
                        pageBitmap = bitmap
                        bitmap.eraseColor(Color.WHITE)
                        page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        reply.what = PAGE
                        reply.arg1 = index
                        reply.arg2 = msg.arg2
                        reply.data.putParcelable("bitmap", bitmap)
                    }
                }
                CLOSE -> { release(); return }
                else -> return
            }
        } catch (error: Throwable) {
            release()
            reply.what = ERROR
            reply.arg1 = if (error is SecurityException) 1 else 0
        }
        try { target.send(reply) }
        catch (_: RemoteException) { release() }
        finally { pageBitmap?.recycle() }
    }
}
