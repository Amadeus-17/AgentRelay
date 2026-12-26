package local.deskduo.app

import android.util.Base64
import org.json.JSONObject

internal const val MAX_IMAGE_FRAME = 1020 * 1024

// The parsed object is only used for validation. The caller sends the original frame.
internal fun isBoundedImageMessage(frame: JSONObject): Boolean {
    if (frame.optString("type") != "rpc" ||
        frame.optString("method") !in setOf("turn/start", "turn/steer", "thread/queue/add", "thread/queue/update")) return false
    val input = frame.optJSONObject("params")?.optJSONArray("input") ?: return false
    if (input.length() !in 1..21) return false
    var images = 0
    var bytes = 0
    for (index in 0 until input.length()) {
        val part = input.optJSONObject(index) ?: return false
        when (part.optString("type")) {
            "text" -> continue
            "image" -> {
                val url = part.opt("url") as? String ?: return false
                val header = url.substringBefore(',')
                if (header !in setOf("data:image/jpeg;base64", "data:image/png;base64", "data:image/webp;base64")) return false
                val body = url.substringAfter(',', "")
                if (body.isEmpty() || body.length % 4 != 0 || body.length > 800 * 1024) return false
                val decoded = try { Base64.decode(body, Base64.NO_WRAP) } catch (_: IllegalArgumentException) { return false }
                if (!matchesImage(header, decoded) || Base64.encodeToString(decoded, Base64.NO_WRAP) != body) return false
                bytes += decoded.size
                if (++images > 20 || bytes > 600 * 1024) return false
                part.put("url", "")
            }
            else -> return false
        }
    }
    return images > 0 && frame.toString().toByteArray(Charsets.UTF_8).size <= 65_536
}

private fun matchesImage(header: String, bytes: ByteArray): Boolean {
    if (bytes.size < 12) return false
    return when (header) {
        "data:image/png;base64" -> bytes.copyOfRange(0, 8).contentEquals(byteArrayOf(-119, 80, 78, 71, 13, 10, 26, 10))
        "data:image/jpeg;base64" -> bytes[0] == (-1).toByte() && bytes[1] == (-40).toByte() && bytes[2] == (-1).toByte()
        else -> bytes.copyOfRange(0, 4).decodeToString() == "RIFF" && bytes.copyOfRange(8, 12).decodeToString() == "WEBP"
    }
}
