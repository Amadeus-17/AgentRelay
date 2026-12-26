package local.deskduo.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Draw just one page. Panning and pinch zoom never wait on PDF decoding. */
internal class PdfPageView(context: Context) : View(context) {
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
    private var bitmap: Bitmap? = null
    private var centerX = 0f
    private var centerY = 0f
    private var multi = false
    var zoom = 1f
        private set
    var onZoom: () -> Unit = {}
    var onTurn: (Int) -> Unit = {}
    var onResolution: () -> Unit = {}
    private val sharpen = Runnable { onResolution() }
    val requestedWidth: Int get() = (width * zoom).roundToInt().coerceIn(1, 6144)

    private fun scale(b: Bitmap): Float = min(width.toFloat()/b.width, height.toFloat()/b.height) * zoom

    fun setBitmap(value: Bitmap?) {
        bitmap = value
        if (value == null) {
            removeCallbacks(sharpen)
            centerX = 0f
            centerY = 0f
            zoom = 1f
            onZoom()
        }
        limit()
        invalidate()
    }

    private fun limit() {
        val b = bitmap ?: return
        val k = scale(b)
        val dx = max(0f, (b.width*k-width)/2)
        val dy = max(0f, (b.height*k-height)/2)
        centerX = centerX.coerceIn(-dx, dx)
        centerY = centerY.coerceIn(-dy, dy)
    }

    fun zoomTo(value: Float, x: Float = width/2f, y: Float = height/2f) {
        if (bitmap == null) return
        val next = value.coerceIn(1f, 6f)
        val ratio = next / zoom
        centerX = (centerX - (x-width/2f)) * ratio + (x-width/2f)
        centerY = (centerY - (y-height/2f)) * ratio + (y-height/2f)
        zoom = next
        limit()
        invalidate()
        onZoom()
        removeCallbacks(sharpen)
        postDelayed(sharpen, 175)
    }

    override fun onSizeChanged(w:Int,h:Int,oldw:Int,oldh:Int) {
        limit()
        if (w > 0 && h > 0) post(sharpen)
    }
    override fun onDetachedFromWindow() {
        removeCallbacks(sharpen)
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        val b = bitmap ?: return
        val k = scale(b)
        val x = centerX + (width-b.width*k)/2
        val y = centerY + (height-b.height*k)/2
        canvas.drawBitmap(b, null, RectF(x,y,x+b.width*k,y+b.height*k), paint)
    }

    private val pinch = ScaleGestureDetector(context, object:ScaleGestureDetector.SimpleOnScaleGestureListener(){
        override fun onScale(detector:ScaleGestureDetector): Boolean {
            zoomTo(zoom*detector.scaleFactor,detector.focusX,detector.focusY)
            return true
        }
    }).apply { isQuickScaleEnabled = false }

    private val gesture = GestureDetector(context, object: GestureDetector.SimpleOnGestureListener(){
        override fun onDown(e:MotionEvent) = true
        override fun onDoubleTap(e:MotionEvent): Boolean {
            zoomTo(if(zoom>1f) 1f else 2.5f,e.x,e.y)
            return true
        }
        override fun onScroll(e1:MotionEvent?,e2:MotionEvent,dx:Float,dy:Float): Boolean {
            if(zoom>1 && !multi){
                centerX-=dx
                centerY-=dy
                limit()
                invalidate()
            }
            return true
        }
    })
    private var startX=0f
    private var startY=0f
    override fun onTouchEvent(e:MotionEvent): Boolean {
        if(bitmap==null)return false
        if(e.actionMasked==MotionEvent.ACTION_DOWN){
            multi=false
            startX=e.x
            startY=e.y
        }
        if(e.pointerCount>1)multi=true
        pinch.onTouchEvent(e)
        gesture.onTouchEvent(e)
        if(!multi && zoom==1f && e.actionMasked==MotionEvent.ACTION_UP){
            val dx=e.x-startX
            val dy=e.y-startY
            if(abs(dx)>width*.16f && abs(dx)>abs(dy)*1.4f)onTurn(if(dx<0)1 else -1)
        }
        return true
    }
}
