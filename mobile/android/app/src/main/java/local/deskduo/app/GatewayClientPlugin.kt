package local.deskduo.app

import android.graphics.BitmapFactory
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.UnknownHostException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

@CapacitorPlugin(name = "GatewayClient")
class GatewayClientPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()
    private val providerExecutor = Executors.newFixedThreadPool(2)
    private val mediaExecutor = Executors.newFixedThreadPool(2)
    private val secureStore by lazy { SecureTokenStore(context.applicationContext) }
    private val json = "application/json".toMediaType()
    private val client = newGatewayHttpClient()

    @Volatile private var socket: WebSocket? = null
    private var connection = "offline"
    private val notificationLookup = NotificationThreadLookup()

    private class GatewayError(val kind: String, message: String) : Exception(message)

    @PluginMethod
    fun pair(call: PluginCall) = onWorker(call) {
        val raw = call.getString("qr") ?: ""
        if (raw.length > 2048) throw invalidPairing()
        val pairing = try { JSONObject(raw.trim()) } catch (_: Exception) { throw invalidPairing() }
        val name = pairing.optString("name").trim()
        val code = pairing.optString("code")
        if (pairing.optInt("v") != 1 || name.isBlank() || name.length > 100 ||
            !code.matches(Regex("[A-Za-z0-9_-]{32}"))) throw invalidPairing()
        val route = pairingRoute(pairing, name)
        val session = try { redeem(route, code) } catch (error: IOException) {
            if (route.useFallback || route.fallbackIp == null || !isBeforeSend(error)) throw error
            redeem(route.copy(useFallback = true), code)
        }
        stopSocket()
        secureStore.saveSession(session)
        BackgroundMonitor.session(context, null)
        startSocket(session)
        state(session)
    }

    private fun pairingRoute(payload: JSONObject, name: String): GatewaySession {
        val urls = payload.optJSONArray("urls") ?: throw invalidPairing()
        if (urls.length() !in 1..2) throw invalidPairing()
        val candidates = (0 until urls.length()).map { index ->
            val url = try { urls.getString(index).toHttpUrl() } catch (_: Exception) { throw invalidPairing() }
            if (url.scheme != "http" || url.username.isNotEmpty() || url.password.isNotEmpty()
                || url.encodedPath != "/" || url.query != null || url.fragment != null
                || (!isMagicDns(url.host) && !isTailnetIp(url.host))) throw invalidPairing()
            url
        }
        val primary = candidates.first()
        val numeric = candidates.last().takeIf { isTailnetIp(it.host) }
        if (candidates.size == 2 && (!isMagicDns(primary.host) || numeric?.port != primary.port)) throw invalidPairing()
        val host = if (isMagicDns(primary.host)) primary.host else primary.host.replace('.', '-') + ".deskduo.ts.net"
        val origin = primary.newBuilder().host(host).build()
        return GatewaySession(name, origin.toString(), "", 0, numeric?.host, !isMagicDns(primary.host))
    }

    private fun redeem(route: GatewaySession, code: String): GatewaySession {
        val origin = route.origin.toHttpUrl()
        val request = Request.Builder().url(origin.newBuilder().addPathSegments("api/app/pair").build())
            .header("X-DeskDuo-Install", secureStore.installId())
            .post(JSONObject().put("code", code).toString().toRequestBody(json))
            .build()
        return networkFor(route, route.useFallback).newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                throw when (response.code) {
                    410 -> GatewayError("PAIR_USED", "二维码已使用或过期，请在电脑上生成一个新的。")
                    429 -> GatewayError("RATE_LIMIT", "尝试次数过多，请稍后再试。")
                    else -> invalidPairing()
                }
            }
            route.copy(cookie = sessionCookie(response), issuedAt = System.currentTimeMillis())
        }
    }

    private fun isBeforeSend(error: IOException): Boolean =
        error is UnknownHostException || error is ConnectException || error is NoRouteToHostException

    private fun networkFor(session: GatewaySession, useFallback: Boolean = session.useFallback): OkHttpClient =
        tailnetNetwork(client, session, useFallback)

    @PluginMethod
    fun restorePairing(call: PluginCall) = onWorker(call) { state(secureStore.session()) }

    @PluginMethod
    fun connect(call: PluginCall) = onWorker(call) {
        var session = secureStore.session() ?: return@onWorker state(null)
        val authenticated = try { isAuthenticated(session) } catch (error: IOException) {
            val hasMagicDns = !session.origin.toHttpUrl().host.endsWith(".deskduo.ts.net")
            if (session.fallbackIp == null || !isBeforeSend(error) || (session.useFallback && !hasMagicDns)) throw error
            session = session.copy(useFallback = !session.useFallback)
            val accepted = isAuthenticated(session)
            if (accepted) {
                stopSocket()
                secureStore.saveSession(session)
            }
            accepted
        }
        if (!authenticated) {
            forgetSession()
            return@onWorker state(null)
        }
        if (System.currentTimeMillis() - session.issuedAt >= TimeUnit.DAYS.toMillis(1)) {
            val renewed = renew(session)
            if (renewed == null) {
                forgetSession()
                return@onWorker state(null)
            }
            stopSocket()
            secureStore.saveSession(renewed)
            session = renewed
        }
        if (socket == null) startSocket(session)
        state(session)
    }

    @PluginMethod
    fun disconnect(call: PluginCall) = onWorker(call) {
        stopSocket()
        state(secureStore.session())
    }

    @PluginMethod
    fun setVisibleThread(call: PluginCall) {
        val provider = call.getString("provider", "codex")
        val gateway = call.getString("gateway")
        val session = if (gateway != null) runCatching { secureStore.session() }.getOrNull() else null
        if (gateway != null && (session == null || gateway != displayedGateway(session))) {
            call.resolve()
            return
        }
        val id = call.getString("threadId")?.takeIf { provider == "codex" && it.matches(Regex("[A-Za-z0-9_-]{1,180}")) }
        BackgroundMonitor.visibleThread(id)
        call.resolve()
    }

    @PluginMethod
    fun getAntigravityStatus(call: PluginCall) = antigravityCall(call, AntigravityAction.STATUS)

    @PluginMethod
    fun listAntigravityProjects(call: PluginCall) = antigravityCall(call, AntigravityAction.PROJECTS)

    @PluginMethod
    fun createAntigravityConversation(call: PluginCall) = antigravityCall(call, AntigravityAction.CREATE)

    @PluginMethod
    fun listAntigravityConversations(call: PluginCall) = antigravityCall(call, AntigravityAction.LIST)

    @PluginMethod
    fun readAntigravityMessages(call: PluginCall) = antigravityCall(call, AntigravityAction.HISTORY)

    @PluginMethod
    fun readAntigravityUsage(call: PluginCall) = antigravityCall(call, AntigravityAction.USAGE)

    @PluginMethod
    fun readAntigravityQuota(call: PluginCall) = antigravityCall(call, AntigravityAction.QUOTA)

    @PluginMethod
    fun getAntigravityControl(call: PluginCall) = antigravityCall(call, AntigravityAction.CONTROL)

    @PluginMethod
    fun submitAntigravityControl(call: PluginCall) = antigravityCall(call, AntigravityAction.CONTROL_SUBMIT)

    @PluginMethod
    fun getAntigravityControlOperation(call: PluginCall) = antigravityCall(call, AntigravityAction.CONTROL_OPERATION)

    @PluginMethod
    fun sendAntigravityMessage(call: PluginCall) = antigravityCall(call, AntigravityAction.SEND)

    @PluginMethod
    fun stopAntigravityNext(call: PluginCall) = antigravityCall(call, AntigravityAction.STOP_NEXT)

    @PluginMethod
    fun getAntigravityOperation(call: PluginCall) = antigravityCall(call, AntigravityAction.OPERATION)

    private fun antigravityCall(call: PluginCall, action: AntigravityAction) {
        fun reject(failure: AntigravityFailure) {
            call.reject(failure.message, failure.code, JSObject().apply {
                put("definite", failure.definite)
                failure.httpStatus?.let { put("httpStatus", it) }
            })
        }
        try {
            providerExecutor.execute {
                try {
                    val request = AntigravityRequest(action, call.data)
                    val session = secureStore.session()
                        ?: throw AntigravityFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
                    if (displayedGateway(session) != request.gateway) {
                        throw AntigravityFailure("GATEWAY_CHANGED", "配对电脑已变化，请重新打开原对话。")
                    }
                    call.resolve(executeAntigravity(session, request))
                } catch (error: AntigravityFailure) {
                    reject(error)
                } catch (_: Exception) {
                    reject(AntigravityFailure("READ_FAILED", "暂时无法读取 Antigravity。"))
                }
            }
        } catch (_: RejectedExecutionException) {
            reject(AntigravityFailure("OFFLINE", "AgentRelay 连接已关闭。"))
        }
    }

    private fun executeAntigravity(session: GatewaySession, request: AntigravityRequest): JSObject {
        try {
            return networkFor(session).newCall(request.request(session)).execute().use { response ->
                val source = response.body?.source()
                if (!response.isSuccessful) {
                    val payload = runCatching {
                        source?.takeUnless { it.request(16L * 1024 + 1) }?.let { JSONObject(it.readUtf8()) }
                    }.getOrNull()
                    if (response.code == 401) submit {
                        // A provider response for an expired cookie may arrive after renewal or re-pairing.
                        if (secureStore.session() == session) {
                            forgetSession()
                            notifyListeners("connection", state(null))
                        }
                    }
                    throw request.httpError(response.code, payload)
                }
                val payload = source?.takeUnless { it.request(4L * 1024 * 1024 + 1) }?.let {
                    runCatching { JSObject(it.readUtf8()) }.getOrNull()
                }
                if (payload == null || !request.validates(payload)) {
                    if (request.writes) throw request.unknownOperation(response.code)
                    throw AntigravityFailure("READ_FAILED", "Antigravity 返回了无法识别的数据。", httpStatus = response.code)
                }
                val currentOrigin = runCatching { secureStore.session()?.origin }.getOrNull()
                if (currentOrigin != session.origin) {
                    if (request.writes) throw request.unknownOperation(response.code)
                    throw AntigravityFailure("GATEWAY_CHANGED", "配对电脑已变化，请重新打开原对话。")
                }
                payload
            }
        } catch (error: IOException) {
            if (request.writes && !isBeforeSend(error)) throw request.unknownOperation()
            throw AntigravityFailure("OFFLINE", "暂时无法连接电脑，请确认 AgentRelay 网关在线。")
        }
    }

    @PluginMethod
    fun readLocalUsage(call: PluginCall) = onWorker(call) {
        val origin = call.getString("gateway") ?: throw GatewayError("INVALID_USAGE", "用量统计请求无效。")
        val from = call.getString("from")
        val hours = call.getInt("hours")
        if ((from == null) != (hours == null) || from != null &&
            (!from.matches(Regex("[0-9]{1,16}")) || hours == null || hours !in 1..26)) {
            throw GatewayError("INVALID_USAGE", "用量统计日期无效。")
        }
        readPage("api/local-usage", mapOf("from" to from, "hours" to hours?.toString(),
            "refresh" to if (call.getBoolean("refresh", false) == true) "1" else null),
            "暂时无法读取用量统计。", origin)
    }

    @PluginMethod
    fun listThreads(call: PluginCall) = onWorker(call) {
        val cursor = call.getString("cursor")
        if (cursor != null && cursor.length !in 1..2048) {
            throw GatewayError("INVALID_CURSOR", "对话列表分页标记无效，请刷新。")
        }
        readPage("api/threads", mapOf("cursor" to cursor,
            "fresh" to if (cursor == null) "1" else null), "暂时无法读取 Codex 对话列表。")
    }

    @PluginMethod
    fun readHistory(call: PluginCall) = onWorker(call) {
        val threadId = call.getString("threadId") ?: ""
        val before = call.getString("before")
        if (!threadId.matches(Regex("[A-Za-z0-9_-]{1,180}")) || (before != null && before.length !in 1..4096)) {
            throw GatewayError("INVALID_HISTORY", "对话或分页标记无效。")
        }
        val limit = call.getInt("limit", 40)?.coerceIn(1, 100) ?: 40
        readPage("api/thread/history", mapOf("threadId" to threadId, "before" to before,
            "limit" to limit.toString(), "conversation" to if (before == null) null else "1"), "暂时无法读取这条 Codex 对话。")
    }

    @PluginMethod
    fun readHistoryItem(call: PluginCall) = onWorker(call) {
        val threadId = call.getString("threadId") ?: ""
        val turnId = call.getString("turnId") ?: ""
        val itemId = call.getString("itemId") ?: ""
        if (!threadId.matches(Regex("[A-Za-z0-9_-]{1,180}")) || turnId.isBlank() || itemId.isBlank() ||
            turnId.length > 512 || itemId.length > 512) {
            throw GatewayError("INVALID_HISTORY", "对话或记录标识无效。")
        }
        readPage("api/thread/item", mapOf("threadId" to threadId, "turnId" to turnId, "itemId" to itemId),
            "暂时无法读取这条活动的详情。")
    }

    @PluginMethod
    fun readHistoryImage(call: PluginCall) = readHistoryMedia(call, HistoryMedia.IMAGE)

    @PluginMethod
    fun readHistoryDocument(call: PluginCall) = readHistoryMedia(call, HistoryMedia.DOCUMENT)

    private fun readHistoryMedia(call: PluginCall, media: HistoryMedia) {
        try {
            mediaExecutor.execute {
                try {
                    val mediaRequest = HistoryMediaRequest(call.getString("gateway").orEmpty(), call.getString("path").orEmpty(), media)
                    val session = secureStore.session()
                        ?: throw HistoryMediaFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
                    val request = mediaRequest.request(session)
                    val result = networkFor(session).newCall(request).execute().use { response ->
                        readHistoryMediaData(session, mediaRequest, response)
                    }
                    if (secureStore.session() != session) {
                        throw HistoryMediaFailure("GATEWAY_CHANGED", "配对电脑已变化，请重新打开对话。")
                    }
                    call.resolve(result)
                } catch (failure: HistoryMediaFailure) {
                    call.reject(failure.message, failure.code)
                } catch (_: IOException) {
                    call.reject("暂时无法读取附件，请检查网关连接后重试。", "OFFLINE")
                } catch (_: Exception) {
                    call.reject("暂时无法显示这个附件。", "ATTACHMENT_READ_FAILED")
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject("暂时无法读取附件。", "OFFLINE")
        }
    }

    private fun readHistoryMediaData(session: GatewaySession, request: HistoryMediaRequest, response: Response): JSObject {
        if (response.code == 401) {
            submit {
                if (secureStore.session() == session) {
                    forgetSession()
                    notifyListeners("connection", state(null))
                }
            }
            throw HistoryMediaFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
        }
        if (response.code != 200) throw HistoryMediaFailure("ATTACHMENT_READ_FAILED", "暂时无法读取电脑上的附件。")
        val body = response.body ?: throw HistoryMediaFailure("ATTACHMENT_READ_FAILED", "电脑没有返回附件。")
        if (request.media == HistoryMedia.DOCUMENT) {
            val source = body.source()
            if (body.contentType()?.type != "application" || body.contentType()?.subtype != "json") {
                throw HistoryMediaFailure("DOCUMENT_FORMAT", "电脑返回的附件不是可预览的文本。")
            }
            if (body.contentLength() > MAX_HISTORY_DOCUMENT_RESPONSE || source.request(MAX_HISTORY_DOCUMENT_RESPONSE + 1)) {
                throw HistoryMediaFailure("DOCUMENT_TOO_LARGE", "文件预览太大，请在电脑上查看。")
            }
            val document = request.document(JSONObject(source.readUtf8()))
            return JSObject().apply {
                put("name", document.name)
                put("text", document.text)
                put("truncated", document.truncated)
            }
        }
        val mime = historyImageMime(body.contentType()?.toString())
            ?: throw HistoryMediaFailure("IMAGE_FORMAT", "不支持这张图片的格式。")
        val source = body.source()
        if (body.contentLength() > MAX_HISTORY_IMAGE_BYTES || source.request(MAX_HISTORY_IMAGE_BYTES + 1)) {
            throw HistoryMediaFailure("IMAGE_TOO_LARGE", "图片太大，请在电脑上查看原图。")
        }
        val data = source.readByteArray()
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        if (historyImageMime(bounds.outMimeType) != mime) {
            throw HistoryMediaFailure("IMAGE_FORMAT", "图片格式有误，暂时无法显示。")
        }
        if (!historyImageWithinDecodeBounds(bounds.outWidth, bounds.outHeight)) {
            throw HistoryMediaFailure("IMAGE_TOO_LARGE", "图片尺寸太大，请在电脑上查看原图。")
        }
        return JSObject().put("url", "data:$mime;base64," + Base64.encodeToString(data, Base64.NO_WRAP))
    }

    @PluginMethod
    fun listCodexModels(call: PluginCall) = onWorker(call) {
        readPage("api/metadata", mapOf("kind" to "models", "fresh" to if (call.getBoolean("fresh", false) == true) "1" else null),
            "暂时无法读取 Codex 模型列表。")
    }

    @PluginMethod
    fun readCodexModelDefaults(call: PluginCall) = onWorker(call) {
        val cwd = call.getString("cwd")
        if (cwd != null && (cwd.isBlank() || cwd.length > 4096 || '\u0000' in cwd)) {
            throw GatewayError("INVALID_DIRECTORY", "对话目录无效，无法读取桌面默认设置。")
        }
        val result = readPage("api/permissions", mapOf("cwd" to cwd), "暂时无法读取 Codex 桌面默认设置。")
        JSObject().apply { put("defaults", result.optJSONObject("defaults")) }
    }

    @PluginMethod
    fun sendChatFrame(call: PluginCall) = onWorker(call) {
        val raw = call.getString("frame") ?: ""
        if (raw.length !in 2..MAX_IMAGE_FRAME) throw GatewayError("INVALID_FRAME", "消息过大，请减少图片或文字。")
        val frame = JSONObject(raw)
        val allowed = when (frame.optString("type")) {
            "thread.watch", "sync.resume", "server.request.respond" -> true
            "rpc" -> when (frame.optString("method")) {
                "thread/read" -> frame.optJSONObject("params")?.opt("includeTurns") == false
                "getAuthStatus" -> frame.optJSONObject("params")?.let {
                    it.opt("includeToken") == false && it.opt("refreshToken") == false
                } == true
                else -> frame.optString("method") in chatMethods
            }
            else -> false
        }
        if (!allowed) throw GatewayError("INVALID_FRAME", "此操作不是安卓对话功能。")
        if (raw.length > 65_536 && (raw.toByteArray(Charsets.UTF_8).size > MAX_IMAGE_FRAME || !isBoundedImageMessage(frame))) {
            throw GatewayError("INVALID_FRAME", "图片或消息过大，请减少图片或文字。")
        }
        val connectionSocket = socket
        if (connection != "connected" || connectionSocket == null || !connectionSocket.send(raw)) {
            throw GatewayError("NOT_SENT", "当前连接不可用，本次操作没有发出。")
        }
        JSObject()
    }

    private val chatMethods = setOf(
        "account/rateLimits/read",
        "thread/start", "thread/name/set", "thread/resume", "turn/start",
        "thread/queue/add", "turn/steer", "turn/interrupt",
    )

    @PluginMethod
    fun forget(call: PluginCall) = onWorker(call) {
        val session = secureStore.session()
        if (session != null) {
            runCatching {
                val request = request(session, "api/auth/logout")
                    .post("{}".toRequestBody(json)).build()
                networkFor(session).newCall(request).execute().close()
            }
        }
        forgetSession()
        state(null)
    }

    private fun invalidPairing() = GatewayError("INVALID_QR", "请扫描电脑管理页上的 AgentRelay 配对二维码。")

    private fun sessionCookie(response: Response): String {
        val cookies = Cookie.parseAll(response.request.url, response.headers)
        val value = cookies.singleOrNull { it.name == "codex_remote_session" && it.secure == response.request.url.isHttps
            && it.httpOnly && it.hostOnly && it.path == "/" && it.expiresAt > System.currentTimeMillis() }
            ?: throw GatewayError("COOKIE_MISSING", "网关没有返回可用的会话，请检查电脑端版本。")
        return value.name + "=" + value.value
    }

    private fun request(session: GatewaySession, endpoint: String): Request.Builder =
        gatewayRequest(session, endpoint)

    private fun readPage(endpoint: String, query: Map<String, String?>, errorMessage: String, origin: String? = null): JSObject {
        val session = secureStore.session() ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        if (origin != null && displayedGateway(session) != origin) throw GatewayError("SESSION_CHANGED", "连接已切换，请刷新。")
        val url = session.origin.toHttpUrl().newBuilder().addPathSegments(endpoint)
        for ((key, value) in query) {
            if (value != null) url.addQueryParameter(key, value)
        }
        val read = Request.Builder().url(url.build()).header("Cookie", session.cookie).build()
        val observed = BackgroundMonitor.revision()
        return networkFor(session).newCall(read).execute().use { response ->
            if (response.code == 401) {
                forgetSession()
                notifyListeners("connection", state(null))
                throw GatewayError("SESSION_EXPIRED", "会话已失效，请重新配对。")
            }
            if (!response.isSuccessful) throw GatewayError("READ_FAILED", errorMessage)
            val source = response.body?.source() ?: throw GatewayError("READ_FAILED", errorMessage)
            if (source.request(4L * 1024 * 1024 + 1)) {
                throw GatewayError("PAGE_TOO_LARGE", "这页对话数据过大，请在电脑端查看。")
            }
            val result = JSObject(source.readUtf8())
            if (endpoint == "api/threads" && result.optJSONObject("snapshot")?.optBoolean("stale") != true) {
                result.optJSONArray("data")?.let { BackgroundMonitor.readList(context, it, observed) }
            }
            if (endpoint == "api/thread/history" && query["before"] == null) {
                val id = query["threadId"]
                val turn = result.opt("activeTurnId") as? String
                if (id != null && turn != null) BackgroundMonitor.activeTurn(context, id, turn, observed)
            }
            result
        }
    }

    private fun isAuthenticated(session: GatewaySession): Boolean {
        return networkFor(session).newCall(request(session, "api/auth/status").build()).execute().use { response ->
            if (response.code == 401) return false
            if (!response.isSuccessful) throw IOException()
            JSONObject(response.body?.string() ?: "").optBoolean("authenticated")
        }
    }

    private fun renew(session: GatewaySession): GatewaySession? {
        val request = request(session, "api/app/renew").post("{}".toRequestBody(json)).build()
        return networkFor(session).newCall(request).execute().use { response ->
            if (response.code == 401) return null
            if (!response.isSuccessful) throw IOException()
            session.copy(cookie = sessionCookie(response), issuedAt = System.currentTimeMillis())
        }
    }

    private fun startSocket(session: GatewaySession) {
        BackgroundMonitor.session(context, session.origin)
        connection = "connecting"
        socket = networkFor(session).newWebSocket(request(session, "ws").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                submit {
                    if (socket !== webSocket) return@submit
                    connection = "connected"
                    notifyListeners("connection", state(session))
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > 1_048_576) return
                submit {
                    if (socket === webSocket) {
                        val message = runCatching { JSONObject(text) }.getOrNull() ?: return@submit
                        if (notificationLookup.receive(context, message)) {
                            if (BackgroundMonitor.enabled(context) && BackgroundMonitor.hasPermission(context)) notificationLookup.request(webSocket)
                            return@submit
                        }
                        val provider = message.optString("provider")
                        if ((provider.isNotEmpty() && provider != "codex") || message.optString("method").startsWith("provider/")) {
                            notifyListeners("chatFrame", JSObject().put("frame", text))
                            return@submit
                        }
                        if (message.optString("type") != "server.request.snapshot" || !BackgroundMonitor.connected) {
                            if (BackgroundMonitor.readFrame(context, message) &&
                                BackgroundMonitor.enabled(context) && BackgroundMonitor.hasPermission(context)) notificationLookup.request(webSocket)
                        }
                        notifyListeners("chatFrame", JSObject().apply { put("frame", text) })
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                endSocket(webSocket, session, code == 1008)
            }

            override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                endSocket(webSocket, session, response?.code == 401)
            }
        })
    }

    private fun endSocket(openSocket: WebSocket, session: GatewaySession, unauthorized: Boolean) {
        submit {
            if (socket !== openSocket) return@submit
            stopSocket()
            if (unauthorized) {
                if (secureStore.session() == session) secureStore.clearSession()
                BackgroundMonitor.session(context, null)
                notifyListeners("connection", state(null))
            } else {
                notifyListeners("connection", state(session))
            }
        }
    }

    private fun forgetSession() {
        stopSocket()
        secureStore.clearSession()
        BackgroundMonitor.session(context, null)
    }

    private fun stopSocket() {
        notificationLookup.clear()
        socket?.cancel()
        socket = null
        connection = "offline"
    }

    private fun state(session: GatewaySession?): JSObject = JSObject().apply {
        put("phase", if (session == null) "unpaired" else connection)
        if (session != null) {
            put("name", session.name)
            put("origin", displayedGateway(session))
        }
    }

    private fun onWorker(call: PluginCall, operation: () -> JSObject) {
        submit {
            try {
                call.resolve(operation())
            } catch (failure: GatewayError) {
                call.reject(failure.message, failure.kind)
            } catch (_: IOException) {
                call.reject("暂时无法连接电脑，请确认 Tailscale 和 AgentRelay 网关在线。", "OFFLINE")
            } catch (_: Exception) {
                call.reject("无法恢复本机配对，请在设置中断开后重新扫码。", "LOCAL_STATE")
            }
        }
    }

    private fun submit(task: () -> Unit) {
        try { executor.execute(task) } catch (_: RejectedExecutionException) { /* Activity has closed. */ }
    }

    override fun handleOnResume() { BackgroundMonitor.activity(context, true) }
    override fun handleOnPause() { BackgroundMonitor.activity(context, false) }

    override fun handleOnDestroy() {
        socket?.cancel()
        executor.shutdownNow()
        providerExecutor.shutdownNow()
        mediaExecutor.shutdownNow()
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
    }
}
