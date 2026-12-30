package local.deskduo.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import com.getcapacitor.JSObject
import java.io.ByteArrayOutputStream

internal const val MAX_HISTORY_PREVIEW_BYTES = 1024 * 1024
internal const val MAX_HISTORY_PREVIEW_SIDE = 1600

/** Bound native decode memory and the Capacitor payload before anything crosses into WebView. */
internal fun historyImageSampleSize(width: Int, height: Int): Int {
    require(historyImageWithinDecodeBounds(width, height))
    var sample = 1
    while (width / sample > MAX_HISTORY_PREVIEW_SIDE || height / sample > MAX_HISTORY_PREVIEW_SIDE) sample *= 2
    return sample
}

internal fun historyImagePreview(data: ByteArray, mime: String, width: Int, height: Int): JSObject {
    val sample = historyImageSampleSize(width, height)
    if (sample == 1 && data.size <= MAX_HISTORY_PREVIEW_BYTES) {
        return JSObject().put("url", "data:$mime;base64," + Base64.encodeToString(data, Base64.NO_WRAP))
            .put("preview", false).put("width", width).put("height", height)
    }
    var bitmap = BitmapFactory.decodeByteArray(data, 0, data.size,
        BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.ARGB_8888 })
        ?: throw HistoryMediaFailure("IMAGE_FORMAT", "无法解码图片。")
    try {
        var quality = 85
        repeat(8) {
            val alpha = bitmap.hasAlpha()
            val output = ByteArrayOutputStream()
            val format = if (alpha) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
            if (!bitmap.compress(format, quality, output)) throw HistoryMediaFailure("IMAGE_FORMAT", "无法生成图片预览。")
            val bytes = output.toByteArray()
            if (bytes.size <= MAX_HISTORY_PREVIEW_BYTES) {
                val encodedMime = if (alpha) "image/png" else "image/jpeg"
                return JSObject().put("url", "data:$encodedMime;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP))
                    .put("preview", true).put("width", width).put("height", height)
            }
            if (!alpha && quality > 55) quality -= 15
            else {
                val reduced = Bitmap.createScaledBitmap(bitmap, (bitmap.width / 2).coerceAtLeast(1),
                    (bitmap.height / 2).coerceAtLeast(1), true)
                if (reduced !== bitmap) bitmap.recycle()
                bitmap = reduced
            }
        }
        throw HistoryMediaFailure("IMAGE_TOO_LARGE", "图片预览过大，请在电脑查看原图。")
    } finally { bitmap.recycle() }
}
