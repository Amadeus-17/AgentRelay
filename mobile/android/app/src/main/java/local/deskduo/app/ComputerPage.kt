package local.deskduo.app

import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/** The page only sees a fresh private origin. Its hash stays in WebView, never in the request. */
internal class ComputerPage(url: String) {
    private val target = url.toHttpUrl()
    val origin = target.newBuilder().encodedPath("/").query(null).fragment(null).build().toString().removeSuffix("/")
    private val virtualHost = "page-" + UUID.randomUUID() + ".invalid"
    val entry = target.newBuilder().scheme("https").host(virtualHost).port(443).build().toString()

    init {
        require(url.length <= 8192 && target.port >= 1024 && target.username.isEmpty() && target.password.isEmpty())
        require(!url.contains('\\') && Regex("^https?://(127\\.0\\.0\\.1|localhost|\\[::1]):[1-9]\\d{3,4}(/|[?#]|$)").containsMatchIn(url))
    }

    fun resource(url: String, method: String): String? {
        if (method != "GET" || url.length > 8192 || !url.startsWith("https://$virtualHost/")) return null
        val parsed = url.toHttpUrlOrNull() ?: return null
        if (parsed.host != virtualHost || parsed.encodedPath.startsWith("//")) return null
        return parsed.encodedPath + (parsed.encodedQuery?.let { "?$it" } ?: "")
    }
}

internal data class ComputerResource(val status: Int, val type: String = "text/plain", val bytes: ByteArray = byteArrayOf())

/** No WebView cookies, referer, URLs or redirects are used for gateway authentication. */
internal class ComputerPageReader(
    private val page: ComputerPage,
    private val session: () -> GatewaySession?,
    private val client: (GatewaySession) -> OkHttpClient,
) {
    private val calls = ConcurrentHashMap.newKeySet<Call>()
    @Volatile private var closed = false

    fun close() {
        closed = true
        val remaining = calls.toList()
        if (remaining.isNotEmpty()) {
            // Closing a TLS socket can involve I/O even during cancellation.
            kotlin.concurrent.thread(name = "ComputerPageClose", isDaemon = true) {
                remaining.forEach { it.cancel() }
            }
        }
    }

    fun read(resource: String): ComputerResource {
        if (closed) return ComputerResource(410)
        val route = session() ?: return ComputerResource(401)
        val payload = JSONObject().put("origin", page.origin).put("resource", resource).toString()
        val request = gatewayRequest(route, "api/phone/web-preview")
            .post(payload.toRequestBody("application/json".toMediaType())).build()
        val call = client(route).newCall(request)
        call.timeout().timeout(14, TimeUnit.SECONDS)
        calls.add(call)
        try {
            if (closed) return ComputerResource(410)
            call.execute().use { response ->
                if (response.code != 200) return ComputerResource(response.code)
                val mime = response.header("X-Relay-Preview-Type") ?: return ComputerResource(502)
                val body = response.body ?: return ComputerResource(502)
                val max = 5L * 1024 * 1024
                val source = body.source()
                if (body.contentLength() > max || source.request(max + 1)) return ComputerResource(413)
                val bytes = source.readByteArray()
                if (closed || session() == null) return ComputerResource(401)
                return ComputerResource(200, mime, bytes)
            }
        } catch (_: IOException) {
            return ComputerResource(503)
        } finally {
            calls.remove(call)
        }
    }
}
