package local.deskduo.app

import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.FileOutputStream
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import android.Manifest
import android.app.Activity
import android.graphics.BitmapFactory
import androidx.activity.result.ActivityResult
import com.getcapacitor.PermissionState
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.google.zxing.client.android.Intents
import com.journeyapps.barcodescanner.ScanOptions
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
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.UnknownHostException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

@CapacitorPlugin(
    name = "GatewayClient",
    permissions = [Permission(alias = "camera", strings = [Manifest.permission.CAMERA])]
)
class GatewayClientPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()
    private val readExecutor = Executors.newFixedThreadPool(2)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val claudeCreation = Executors.newSingleThreadExecutor()
    private val providerExecutor = Executors.newFixedThreadPool(2)
    private val providerWriteExecutor = Executors.newFixedThreadPool(2)
    private val mediaExecutor = Executors.newFixedThreadPool(2)
    private val voiceExecutor = Executors.newFixedThreadPool(2)
    private val transcriptions = java.util.concurrent.ConcurrentHashMap<String, okhttp3.Call>()
    private val secureStore by lazy { SecureTokenStore(context.applicationContext) }
    private val json = "application/json".toMediaType()
    private val client = newGatewayHttpClient()
    private val socketClient = newGatewayWebSocketClient()

    @Volatile private var socket: WebSocket? = null
    private var computerPage: ComputerPageDialog? = null
    @Volatile private var connection = "offline"
    @Volatile private var lastFrameAt = 0L
    @Volatile private var lastDropHeader: String? = null
    private var openedAt: Long? = null
    private var handshake: Runnable? = null
    private var probe: Runnable? = null
    @Volatile private var cancelling = false
    private val notificationLookup = NotificationThreadLookup()

    private class GatewayError(val kind: String, message: String) : Exception(message)

    @PluginMethod
    fun scanQr(call: PluginCall) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraPermissionCallback")
            return
        }
        val intent = ScanOptions()
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setOrientationLocked(false)
            .setBeepEnabled(false)
            .setPrompt("将电脑上的 AgentRelay 配对二维码对准取景框")
            .createScanIntent(activity)
        startActivityForResult(call, intent, "handleScanResult")
    }

    @PermissionCallback
    private fun cameraPermissionCallback(call: PluginCall) {
        if (getPermissionState("camera") == PermissionState.GRANTED) scanQr(call)
        else call.reject("请在系统设置中允许 AgentRelay 使用摄像头，或直接粘贴配对码。", "CAMERA_DENIED")
    }

    @ActivityCallback
    private fun handleScanResult(call: PluginCall, result: ActivityResult) {
        val contents = result.data?.getStringExtra(Intents.Scan.RESULT)
        val response = JSObject()
        if (result.resultCode == Activity.RESULT_OK && contents != null) response.put("rawValue", contents)
        else response.put("cancelled", true)
        call.resolve(response)
    }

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
        activate(secureStore.pair(session))
    }

    private fun pairingRoute(payload: JSONObject, name: String): GatewaySession {
        val urls = payload.optJSONArray("urls") ?: throw invalidPairing()
        val pin = payload.optString("pin").trim().lowercase().takeIf { it.isNotEmpty() }
        if (pin != null && !isCertPin(pin)) throw invalidPairing()
        if (urls.length() !in 1..2) throw invalidPairing()
        val candidates = (0 until urls.length()).map { index ->
            val url = try { urls.getString(index).toHttpUrl() } catch (_: Exception) { throw invalidPairing() }
            if (urls.length() == 1 && url.scheme == "https") {
                if (!urls.getString(index).matches(Regex("https://[^/@?#\\\\\\s]+/?", RegexOption.IGNORE_CASE)) ||
                    url.username.isNotEmpty() || url.password.isNotEmpty() || url.encodedPath != "/" ||
                    url.query != null || url.fragment != null) throw invalidPairing()
                if (isPublicIpv4(url.host)) {
                    if (pin == null) throw invalidPairing()
                } else if (!isRelayDomain(url.host)) throw invalidPairing()
                return GatewaySession(name, url.toString(), "", 0, fallbackIp = null, useFallback = false, certSha256 = pin)
            }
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
    fun restorePairing(call: PluginCall) = onWorker(call) {
        val current = secureStore.active()
        state(current).apply {
            if (current?.migrated == true && current.fallbackIp != null) {
                put("legacyOrigin", current.origin.toHttpUrl().newBuilder().host(current.fallbackIp).build().toString())
            }
        }
    }

    @PluginMethod
    fun listComputers(call: PluginCall) = restorePairing(call)

    @PluginMethod
    fun renameComputer(call: PluginCall) = onWorker(call) {
        secureStore.rename(call.getString("targetId").orEmpty(), call.getString("alias").orEmpty().trim())
        state(secureStore.active())
    }

    @PluginMethod
    fun switchComputer(call: PluginCall) = onWorker(call) {
        val selected = secureStore.select(call.getString("targetId").orEmpty())
        stopSocket()
        activate(selected)
    }

    private fun activate(selected: GatewaySession): JSObject {
        lastDropHeader = null
        mainHandler.post { computerPage?.dismiss() }
        if (selected.expired) BackgroundMonitor.session(context, null)
        else startSocket(selected)
        return state(selected)
    }

    private fun isCurrentSession(session: GatewaySession): Boolean {
        val active = secureStore.session()
        return session.sameConnection(active) && active?.cookie == session.cookie
    }

    private fun boundSession(call: PluginCall): GatewaySession? {
        val current = secureStore.session() ?: return null
        if (call.getString("computerId") != current.computerId ||
            call.data.optLong("connectionVersion", -1) != current.connectionVersion ||
            call.getString("gateway")?.let { it != current.origin } == true) return null
        return current
    }

    @PluginMethod
    fun connect(call: PluginCall) = onWorker(call) {
        var session = boundSession(call) ?: return@onWorker state(secureStore.active())
        if (socket != null && connection == "connecting") return@onWorker state(session)
        val online = socket != null && connection == "connected"
        val due = System.currentTimeMillis() - session.issuedAt >= TimeUnit.DAYS.toMillis(1)
        if (online && !due) {
            probeSocket()
            return@onWorker state(session)
        }
        val authenticated = online || session.origin.startsWith("https://") || try { isAuthenticated(session) } catch (error: IOException) {
            if (session.origin.startsWith("https://")) throw error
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
            expireSession()
            return@onWorker state(secureStore.active())
        }
        if (due) {
            val renewed = try { renew(session) } catch (error: IOException) {
                if (online) return@onWorker state(session)
                throw error
            }
            if (renewed == null) {
                expireSession()
                return@onWorker state(secureStore.active())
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
        state(secureStore.active())
    }

    @PluginMethod
    fun setVisibleThread(call: PluginCall) {
        val provider = call.getString("provider", "codex")
        val gateway = call.getString("gateway")
        val session = runCatching { boundSession(call) }.getOrNull()
        if (session == null || gateway != null && gateway != session.origin) {
            call.resolve()
            return
        }
        BackgroundMonitor.restoreOrigin(session.origin)
        val id = call.getString("threadId")?.takeIf { NotificationConversation("", provider.orEmpty(), it).isValid() }
        BackgroundMonitor.visibleThread(context.applicationContext, provider, id, session?.origin)
        if (provider != null && id != null) {
            readExecutor.execute {
                runCatching {
                    val body = JSONObject().put("provider", provider).put("conversationId", id)
                        .toString().toRequestBody(json)
                    val req = gatewayRequest(session, "api/notifications/read").post(body).build()
                    tailnetNetwork(client, session, session.useFallback).newCall(req).execute().close()
                }
            }
        }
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
    fun enqueueAntigravityMessage(call: PluginCall) = antigravityCall(call, AntigravityAction.QUEUE_ADD)

    @PluginMethod
    fun updateAntigravityQueueItem(call: PluginCall) = antigravityCall(call, AntigravityAction.QUEUE_UPDATE)

    @PluginMethod
    fun deleteAntigravityQueueItem(call: PluginCall) = antigravityCall(call, AntigravityAction.QUEUE_DELETE)

    @PluginMethod
    fun reorderAntigravityQueue(call: PluginCall) = antigravityCall(call, AntigravityAction.QUEUE_REORDER)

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
        val targetExecutor = if (action in setOf(
                AntigravityAction.SEND, AntigravityAction.STOP_NEXT, AntigravityAction.CREATE,
                AntigravityAction.CONTROL_SUBMIT,
                AntigravityAction.QUEUE_ADD, AntigravityAction.QUEUE_UPDATE,
                AntigravityAction.QUEUE_DELETE, AntigravityAction.QUEUE_REORDER,
            )) providerWriteExecutor else providerExecutor
        try {
            targetExecutor.execute {
                try {
                    val request = AntigravityRequest(action, call.data)
                    val session = boundSession(call)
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
                        if (isCurrentSession(session)) {
                            expireSession()
                            notifyListeners("connection", state(secureStore.active()))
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
    fun getClaudeStatus(call: PluginCall) = claudeCall(call, ClaudeAction.STATUS)

    @PluginMethod
    fun listClaudeConversations(call: PluginCall) = claudeCall(call, ClaudeAction.LIST)

    @PluginMethod
    fun readClaudeMessages(call: PluginCall) = claudeCall(call, ClaudeAction.HISTORY)

    @PluginMethod
    fun sendClaudeMessage(call: PluginCall) = claudeCall(call, ClaudeAction.SEND)

    @PluginMethod
    fun stopClaude(call: PluginCall) = claudeCall(call, ClaudeAction.STOP)

    @PluginMethod
    fun respondClaude(call: PluginCall) = claudeCall(call, ClaudeAction.RESPOND)

    @PluginMethod
    fun createClaudeConversation(call: PluginCall) = claudeCall(call, ClaudeAction.CREATE)

    private fun requireImageTls(session: GatewaySession) {
        if (!session.origin.toHttpUrl().isHttps || !isCertPin(session.certSha256)) {
            throw GatewayError("NOT_SENT", "请通过已固定证书的 HTTPS 网关发送图片。")
        }
    }

    @PluginMethod
    fun cancelVoiceRequest(call: PluginCall) {
        transcriptions.remove(call.getString("requestId").orEmpty())?.cancel()
        call.resolve()
    }

    @PluginMethod
    fun butlerRequest(call: PluginCall) = onWorker(call, voiceExecutor) {
        val session = boundSession(call) ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        if (call.getString("gateway") != displayedGateway(session)) {
            throw GatewayError("GATEWAY_CHANGED", "配对电脑已变化，请重新打开管家。")
        }
        val action = call.getString("action").orEmpty()
        if (action !in setOf("state", "refresh", "ask", "confirm", "cancel", "config", "clear")) {
            throw GatewayError("BUTLER", "无效的管家操作。")
        }
        val builder = if (action == "state") {
            val url = session.origin.toHttpUrl().newBuilder()
                .addPathSegments("api/butler/state")
                .apply { if (call.getBoolean("refresh", false) == true) addQueryParameter("refresh", "1") }
                .build()
            request(session, "api/butler/state").url(url)
        } else {
            val body = call.getObject("body") ?: JSObject()
            request(session, "api/butler/$action").post(body.toString().toRequestBody(json))
        }
        val timeoutSeconds = if (action == "ask" || action == "confirm") 180L else 25L
        val network = networkFor(session).newBuilder().retryOnConnectionFailure(false)
            .followRedirects(false).readTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .writeTimeout(30L, TimeUnit.SECONDS).callTimeout(timeoutSeconds, TimeUnit.SECONDS).build()
        network.newCall(builder.build()).execute().use { response ->
            checkSession(response, session)
            val source = response.body?.source()
            if (!response.isSuccessful || source == null) {
                val errText = source?.takeUnless { it.request(32 * 1024) }?.let {
                    runCatching { JSObject(it.readUtf8()).optString("error") }.getOrNull()
                }.orEmpty()
                throw GatewayError("BUTLER", errText.ifBlank { "管家请求失败 (${response.code})。" })
            }
            if (source.request(4L * 1024 * 1024 + 1)) throw GatewayError("BUTLER", "管家返回数据过大。")
            JSObject(source.readUtf8())
        }
    }

    @PluginMethod
    fun syncButlerLive2d(call: PluginCall) = onWorker(call, voiceExecutor) {
        val session = boundSession(call) ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        if (call.getString("gateway") != displayedGateway(session)) {
            throw GatewayError("GATEWAY_CHANGED", "配对电脑已变化，请重新打开管家。")
        }
        val baseDir = File(context.filesDir, "butler-live2d").apply { mkdirs() }
        val manifestReq = request(session, "api/butler/live2d/manifest").build()
        val network = networkFor(session).newBuilder().retryOnConnectionFailure(false)
            .followRedirects(false).readTimeout(120L, TimeUnit.SECONDS)
            .writeTimeout(30L, TimeUnit.SECONDS).callTimeout(180L, TimeUnit.SECONDS).build()
        val manifest = network.newCall(manifestReq).execute().use { response ->
            checkSession(response, session)
            val source = response.body?.source()
            if (!response.isSuccessful || source == null) {
                throw GatewayError("BUTLER", "电脑端未返回 Live2D 模型清单 (${response.code})。")
            }
            if (source.request(2L * 1024 * 1024)) throw GatewayError("BUTLER", "Live2D 清单过大。")
            JSObject(source.readUtf8())
        }
        if (!manifest.optBoolean("ready", false)) {
            return@onWorker JSObject().apply {
                put("ready", false)
                put("credit", manifest.optString("credit"))
            }
        }
        val files = manifest.optJSONArray("files") ?: org.json.JSONArray()
        val totalFiles = files.length()
        var totalBytes = 0L
        for (i in 0 until totalFiles) {
            totalBytes += files.optJSONObject(i)?.optLong("size", 0L) ?: 0L
        }
        var doneBytes = 0L
        val canonicalBase = baseDir.canonicalPath + File.separator
        for (i in 0 until totalFiles) {
            val item = files.optJSONObject(i) ?: continue
            val rel = item.optString("path").replace('\\', '/').trimStart('/')
            val expectedSize = item.optLong("size", 0L)
            if (rel.isEmpty() || rel.contains("..") || rel.contains('\u0000')) continue
            val dest = File(baseDir, rel)
            val parent = dest.parentFile ?: continue
            parent.mkdirs()
            if (!dest.canonicalPath.startsWith(canonicalBase)) continue
            if (dest.isFile && dest.length() == expectedSize && expectedSize > 0L) {
                doneBytes += expectedSize
                continue
            }
            val urlBuilder = session.origin.toHttpUrl().newBuilder()
                .addPathSegments("api/butler/live2d/file")
            for (seg in rel.split('/')) {
                if (seg.isNotEmpty()) urlBuilder.addPathSegment(seg)
            }
            val fileReq = request(session, "api/butler/live2d/file").url(urlBuilder.build()).build()
            network.newCall(fileReq).execute().use { resp ->
                checkSession(resp, session)
                val body = resp.body ?: throw GatewayError("BUTLER", "下载 Live2D 资源失败: $rel")
                if (!resp.isSuccessful) throw GatewayError("BUTLER", "下载 Live2D 资源失败 (${resp.code}): $rel")
                val tmp = File(parent, dest.name + ".tmp")
                tmp.outputStream().use { out ->
                    body.byteStream().copyTo(out, 32 * 1024)
                }
                if (!tmp.renameTo(dest)) {
                    tmp.copyTo(dest, overwrite = true)
                    tmp.delete()
                }
            }
            doneBytes += expectedSize
            notifyListeners("butlerAssetProgress", stamp(session, JSObject()).apply {
                put("done", i + 1)
                put("total", totalFiles)
                put("bytesDone", doneBytes)
                put("bytesTotal", totalBytes)
            })
        }
        val coreFile = File(baseDir, manifest.optString("coreFile", "live2dcubismcore.min.js"))
        val modelFile = File(baseDir, manifest.optString("modelEntry", "amadeus-kurisu/kurisu.model3.json"))
        // Remove obsolete legacy model cache directory if present so phone storage stays lean.
        File(baseDir, "kurisu-04").takeIf { it.exists() }?.deleteRecursively()
        val backdropRel = manifest.optString("backdropFile", "")
        val logoRel = manifest.optString("logoFile", "")
        val backdropFile = if (backdropRel.isNotEmpty()) File(baseDir, backdropRel) else null
        val logoFile = if (logoRel.isNotEmpty()) File(baseDir, logoRel) else null
        val voiceMapOut = JSObject()
        val rawVoices = manifest.optJSONObject("voiceClips")
        if (rawVoices != null) {
            val keys = rawVoices.keys()
            while (keys.hasNext()) {
                val slot = keys.next()
                val arr = rawVoices.optJSONArray(slot) ?: continue
                val localArr = org.json.JSONArray()
                for (j in 0 until arr.length()) {
                    val rel = arr.optString(j).replace('\\', '/').trimStart('/')
                    if (rel.isEmpty() || rel.contains("..")) continue
                    val vf = File(baseDir, rel)
                    if (vf.isFile && vf.canonicalPath.startsWith(canonicalBase)) {
                        localArr.put(vf.absolutePath)
                    }
                }
                if (localArr.length() > 0) voiceMapOut.put(slot, localArr)
            }
        }
        JSObject().apply {
            put("ready", coreFile.isFile && modelFile.isFile)
            put("modelId", manifest.optString("modelId", "amadeus-kurisu"))
            put("corePath", coreFile.absolutePath)
            put("modelPath", modelFile.absolutePath)
            if (backdropFile?.isFile == true) put("backdropPath", backdropFile.absolutePath)
            if (logoFile?.isFile == true) put("logoPath", logoFile.absolutePath)
            put("voiceClips", voiceMapOut)
            put("credit", manifest.optString("credit"))
        }
    }

    @PluginMethod
    fun voiceRequest(call: PluginCall) = onWorker(call, voiceExecutor) {
        val session = boundSession(call) ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        if (call.getString("gateway") != displayedGateway(session)) {
            throw GatewayError("GATEWAY_CHANGED", "配对电脑已变化，请重新打开原对话。")
        }
        val action = call.getString("action")
        if (action !in setOf("status", "transcribe", "feedback")) throw GatewayError("VOICE", "无效的语音请求。")
        val streaming = action == "transcribe"
        val requestId = call.getString("requestId").orEmpty()
        var tempFile: File? = null
        val builder = request(session, "api/voice/$action")
        if (action != "status") {
            val body = call.getObject("body") ?: throw GatewayError("VOICE", "语音数据为空。")
            val audioFilePath = if (streaming) body.optString("audioFilePath").takeIf { it.isNotBlank() } else null
            if (audioFilePath != null) {
                val allowedDir = File(context.cacheDir, "voice-recordings").canonicalFile
                val candidate = File(audioFilePath).canonicalFile
                if (!candidate.path.startsWith(allowedDir.path + File.separator) || !candidate.isFile) {
                    throw GatewayError("VOICE", "录音文件不存在，请重试。")
                }
                tempFile = candidate
                val url = session.origin.toHttpUrl().newBuilder()
                    .addPathSegments("api/voice/transcribe")
                    .addQueryParameter("stream", "1")
                    .apply { if (body.optBoolean("skipStyle", false)) addQueryParameter("skipStyle", "1") }
                    .build()
                builder.url(url).post(candidate.asRequestBody("audio/wav".toMediaType()))
            } else {
                builder.post(body.toString().toRequestBody(json))
            }
        }
        if (streaming) builder.header("Accept", "application/x-ndjson")
        val readSeconds = if (streaming) 600L else 10L
        val writeSeconds = if (streaming) 300L else 30L
        val network = networkFor(session).newBuilder().retryOnConnectionFailure(false)
            .followRedirects(false).readTimeout(readSeconds, TimeUnit.SECONDS)
            .writeTimeout(writeSeconds, TimeUnit.SECONDS).callTimeout(readSeconds, TimeUnit.SECONDS).build()
        val pending = network.newCall(builder.build())
        if (streaming) transcriptions[requestId] = pending
        try {
            pending.execute().use { response ->
                checkSession(response, session)
                if (response.code == 404 && action == "status") return@use JSObject().apply { put("available", false) }
                val input = response.body?.source()
                if (!response.isSuccessful || input == null) {
                    throw GatewayError("VOICE", if (response.code == 422) "未识别出语音，请重试。" else "电脑端语音服务暂不可用。")
                }
                if (streaming) {
                    val first = JSObject(input.readUtf8LineStrict(512 * 1024))
                    if (first.optString("stage") != "asr") throw GatewayError("VOICE", "语音响应格式错误。")
                    first.put("requestId", requestId)
                    notifyListeners("voiceAsr", stamp(session, first))
                    JSObject(input.readUtf8LineStrict(512 * 1024))
                } else {
                    if (input.request(65537)) throw GatewayError("VOICE", "语音响应过长。")
                    JSObject(input.readUtf8())
                }
            }
        } finally {
            if (streaming) transcriptions.remove(requestId, pending)
            tempFile?.let { runCatching { it.delete() } }
        }
    }

    @PluginMethod
    fun uploadAttachmentImage(call: PluginCall) = onReader(call) {
        val session = boundSession(call) ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        if (call.getString("gateway") != displayedGateway(session)) {
            throw GatewayError("GATEWAY_CHANGED", "配对电脑已变化，请重新打开原对话。")
        }
        requireImageTls(session)
        val mime = call.getString("mime").orEmpty()
        val data = call.getString("data").orEmpty()
        if (mime !in setOf("image/webp", "image/png", "image/jpeg") || data.length !in 4..6_000_000 ||
            data.length % 4 != 0 || !Regex("[A-Za-z0-9+/]+={0,2}").matches(data)) {
            throw GatewayError("INVALID_IMAGE", "图片格式或大小无效。")
        }
        val body = JSONObject().put("mime", mime).put("data", data)
        val upload = request(session, "api/attachments/upload").post(body.toString().toRequestBody(json)).build()
        val network = networkFor(session).newBuilder().callTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS).build()
        network.newCall(upload).execute().use { response ->
            checkSession(response, session)
            val source = response.body?.source()
            val result = if (response.isSuccessful && source != null && !source.request(16L * 1024 + 1)) {
                runCatching { JSONObject(source.readUtf8()) }.getOrNull()
            } else null
            val path = result?.opt("path") as? String
            val wslPath = result?.opt("wslPath") as? String
            if (path.isNullOrBlank() || wslPath.isNullOrBlank()) throw GatewayError("UPLOAD_FAILED", "图片上传失败。")
            JSObject().apply { put("path", path); put("wslPath", wslPath) }
        }
    }

    @PluginMethod
    fun getChatGptStatus(call: PluginCall) = claudeCall(call, ClaudeAction.STATUS, true)

    @PluginMethod
    fun listChatGptConversations(call: PluginCall) = claudeCall(call, ClaudeAction.LIST, true)

    @PluginMethod
    fun readChatGptMessages(call: PluginCall) = claudeCall(call, ClaudeAction.HISTORY, true)

    @PluginMethod
    fun sendChatGptMessage(call: PluginCall) = claudeCall(call, ClaudeAction.SEND, true)

    @PluginMethod
    fun stopChatGpt(call: PluginCall) = claudeCall(call, ClaudeAction.STOP, true)

    @PluginMethod
    fun createChatGptConversation(call: PluginCall) = claudeCall(call, ClaudeAction.CREATE, true)

    private fun claudeCall(call: PluginCall, action: ClaudeAction, chat: Boolean = false) {
        fun reject(failure: AntigravityFailure) {
            call.reject(failure.message, failure.code, JSObject().apply {
                put("definite", failure.definite)
                failure.httpStatus?.let { put("httpStatus", it) }
            })
        }
        val targetExecutor = when {
            action == ClaudeAction.CREATE && !chat -> claudeCreation
            action == ClaudeAction.CREATE || action == ClaudeAction.SEND || action == ClaudeAction.STOP || action == ClaudeAction.RESPOND -> providerWriteExecutor
            else -> providerExecutor
        }
        try {
            targetExecutor.execute {
                try {
                    val request = ClaudeRequest(action, call.data, chat)
                    val session = boundSession(call)
                        ?: throw AntigravityFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
                    if (displayedGateway(session) != request.gateway) {
                        throw AntigravityFailure("GATEWAY_CHANGED", "配对电脑已变化，请重新打开原对话。")
                    }
                    call.resolve(executeClaude(session, request))
                } catch (error: AntigravityFailure) {
                    reject(error)
                } catch (_: Exception) {
                    reject(AntigravityFailure("READ_FAILED", "暂时无法读取对话。"))
                }
            }
        } catch (_: RejectedExecutionException) {
            reject(AntigravityFailure("OFFLINE", "AgentRelay 连接已关闭。"))
        }
    }

    private fun executeClaude(session: GatewaySession, request: ClaudeRequest): JSObject {
        try {
            val client = networkFor(session)
            val network = if (request.create) client.newBuilder().readTimeout(0, TimeUnit.SECONDS).build() else client
            return network.newCall(request.request(session)).execute().use { response ->
                val source = response.body?.source()
                if (!response.isSuccessful) {
                    val payload = runCatching {
                        source?.takeUnless { it.request(16L * 1024 + 1) }?.let { JSONObject(it.readUtf8()) }
                    }.getOrNull()
                    if (response.code == 401) submit {
                        // A provider response for an expired cookie may arrive after renewal or re-pairing.
                        if (isCurrentSession(session)) {
                            expireSession()
                            notifyListeners("connection", state(secureStore.active()))
                        }
                    }
                    throw request.httpError(response.code, payload)
                }
                val payload = source?.takeUnless { it.request(4L * 1024 * 1024 + 1) }?.let {
                    runCatching { JSObject(it.readUtf8()) }.getOrNull()
                }
                if (payload == null || !request.validates(payload)) {
                    if (request.writes) throw request.unknownOperation(response.code)
                    throw AntigravityFailure("READ_FAILED", "智能体返回了无法识别的数据。", httpStatus = response.code)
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
    fun readLocalUsage(call: PluginCall) = onReader(call) {
        val origin = call.getString("gateway") ?: throw GatewayError("INVALID_USAGE", "用量统计请求无效。")
        val from = call.getString("from")
        val hours = call.getInt("hours")
        if ((from == null) != (hours == null) || from != null &&
            (!from.matches(Regex("[0-9]{1,16}")) || hours == null || hours !in 1..26)) {
            throw GatewayError("INVALID_USAGE", "用量统计日期无效。")
        }
        readPage(call, "api/local-usage", mapOf("from" to from, "hours" to hours?.toString(),
            "refresh" to if (call.getBoolean("refresh", false) == true) "1" else null),
            "暂时无法读取用量统计。", origin)
    }

    @PluginMethod
    fun listThreads(call: PluginCall) = onReader(call) {
        val cursor = call.getString("cursor")
        if (cursor != null && cursor.length !in 1..2048) {
            throw GatewayError("INVALID_CURSOR", "对话列表分页标记无效，请刷新。")
        }
        readPage(call, "api/threads", mapOf("cursor" to cursor,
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
        readPage(call, "api/thread/history", mapOf("threadId" to threadId, "before" to before,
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
        readPage(call, "api/thread/item", mapOf("threadId" to threadId, "turnId" to turnId, "itemId" to itemId),
            "暂时无法读取这条活动的详情。")
    }

    @PluginMethod
    fun readHistoryImage(call: PluginCall) = readHistoryMedia(call, HistoryMedia.IMAGE)

    @PluginMethod
    fun readHistoryDocument(call: PluginCall) = readHistoryMedia(call, HistoryMedia.DOCUMENT)

    @PluginMethod
    fun readHistoryDocumentPages(call: PluginCall) = readHistoryMedia(call, HistoryMedia.DOCUMENT_PAGES)

    @PluginMethod
    fun readHistoryDocumentPage(call: PluginCall) = readHistoryMedia(call, HistoryMedia.DOCUMENT_PAGE)

    @PluginMethod
    fun downloadHistoryFile(call: PluginCall) {
        try {
            mediaExecutor.execute {
                try {
                    val gatewayOrigin = call.getString("gateway").orEmpty()
                    val path = call.getString("path").orEmpty()
                    if (!isValidTransferPath(path)) {
                        throw HistoryMediaFailure("INVALID_ATTACHMENT", "文件路径无效。")
                    }
                    val session = boundSession(call)
                        ?: throw HistoryMediaFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
                    if (displayedGateway(session) != gatewayOrigin) {
                        throw HistoryMediaFailure("GATEWAY_CHANGED", "配对电脑已变化，请重新打开对话。")
                    }
                    val url = session.origin.toHttpUrl().newBuilder()
                        .addPathSegments("api/file-preview/download")
                        .addQueryParameter("path", path)
                        .build()
                    val req = Request.Builder().url(url).header("Cookie", session.cookie).build()
                    val network = networkFor(session).newBuilder()
                        .readTimeout(120, TimeUnit.SECONDS)
                        .callTimeout(300, TimeUnit.SECONDS)
                        .build()
                    val fileName = path.substringAfterLast('/').ifBlank { "download" }
                    val mime = mimeTypeForFilename(fileName)
                    val saved = network.newCall(req).execute().use { response ->
                        if (response.code == 401) {
                            submit {
                                if (isCurrentSession(session)) {
                                    expireSession()
                                    notifyListeners("connection", state(secureStore.active()))
                                }
                            }
                            throw HistoryMediaFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
                        }
                        if (!response.isSuccessful) {
                            val msg = runCatching {
                                JSONObject(response.peekBody(8192L).string()).opt("error") as? String
                            }.getOrNull()?.takeIf { it.isNotBlank() && it.length <= 512 }
                            throw HistoryMediaFailure("DOWNLOAD_FAILED", msg ?: "电脑端暂时无法提供该文件下载。")
                        }
                        val body = response.body ?: throw HistoryMediaFailure("DOWNLOAD_FAILED", "电脑没有返回文件内容。")
                        if (body.contentLength() > MAX_HISTORY_DOWNLOAD_BYTES) {
                            throw HistoryMediaFailure("FILE_TOO_LARGE", "文件超过 200 MB 上限。")
                        }
                        saveDownloadedStream(fileName, mime, body.byteStream())
                    }
                    call.resolve(saved)
                } catch (failure: HistoryMediaFailure) {
                    call.reject(failure.message, failure.code)
                } catch (_: IOException) {
                    call.reject("下载中断，请检查网络连接后重试。", "OFFLINE")
                } catch (_: Exception) {
                    call.reject("文件保存失败，请重试。", "DOWNLOAD_FAILED")
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject("暂时无法下载文件。", "OFFLINE")
        }
    }

    private fun saveDownloadedStream(fileName: String, mime: String, input: java.io.InputStream): JSObject {
        val resolver = context.contentResolver
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/AgentRelay")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw HistoryMediaFailure("DOWNLOAD_FAILED", "无法在手机下载目录创建文件。")
            var total = 0L
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > MAX_HISTORY_DOWNLOAD_BYTES) {
                            throw HistoryMediaFailure("FILE_TOO_LARGE", "文件超过 200 MB 上限。")
                        }
                        out.write(buf, 0, n)
                    }
                    out.flush()
                } ?: throw HistoryMediaFailure("DOWNLOAD_FAILED", "无法写入手机下载目录。")
                val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                resolver.update(uri, done, null, null)
                val actualName = resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) c.getString(0) else null
                } ?: fileName
                return JSObject().apply {
                    put("name", actualName)
                    put("size", total)
                    put("location", "Download/AgentRelay/$actualName")
                }
            } catch (error: Throwable) {
                runCatching { resolver.delete(uri, null, null) }
                throw error
            }
        }
        @Suppress("DEPRECATION")
        val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "AgentRelay")
        dir.mkdirs()
        val dest = File(dir, fileName)
        var total = 0L
        try {
            FileOutputStream(dest).use { out ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > MAX_HISTORY_DOWNLOAD_BYTES) {
                        throw HistoryMediaFailure("FILE_TOO_LARGE", "文件超过 200 MB 上限。")
                    }
                    out.write(buf, 0, n)
                }
                out.flush()
            }
        } catch (error: Throwable) {
            runCatching { dest.delete() }
            throw error
        }
        return JSObject().apply {
            put("name", dest.name)
            put("size", total)
            put("location", "Download/AgentRelay/${dest.name}")
        }
    }

    @PluginMethod
    fun pickAndUploadFiles(call: PluginCall) {
        val gatewayOrigin = call.getString("gateway").orEmpty()
        val session = runCatching { boundSession(call) }.getOrNull()
        if (session == null) {
            call.reject("会话已失效，请重新配对。", "SESSION_EXPIRED")
            return
        }
        if (displayedGateway(session) != gatewayOrigin) {
            call.reject("配对电脑已变化，请重新打开对话。", "GATEWAY_CHANGED")
            return
        }
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        startActivityForResult(call, intent, "handlePickUploadFiles")
    }

    @ActivityCallback
    private fun handlePickUploadFiles(call: PluginCall, result: ActivityResult) {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            call.resolve(JSObject().apply {
                put("cancelled", true)
                put("files", JSONArray())
            })
            return
        }
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) {
            for (i in 0 until minOf(clip.itemCount, 10)) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }
        if (uris.isEmpty()) {
            call.resolve(JSObject().apply {
                put("cancelled", true)
                put("files", JSONArray())
            })
            return
        }
        val gatewayOrigin = call.getString("gateway").orEmpty()
        try {
            mediaExecutor.execute {
                try {
                    val session = boundSession(call)
                        ?: throw GatewayError("SESSION_EXPIRED", "会话已失效，请重新配对。")
                    if (displayedGateway(session) != gatewayOrigin) {
                        throw GatewayError("GATEWAY_CHANGED", "配对电脑已变化，请重新打开对话。")
                    }
                    val network = networkFor(session).newBuilder()
                        .writeTimeout(120, TimeUnit.SECONDS)
                        .readTimeout(60, TimeUnit.SECONDS)
                        .callTimeout(180, TimeUnit.SECONDS)
                        .build()
                    val uploaded = JSONArray()
                    for (uri in uris) {
                        val meta = queryUriMeta(uri)
                        val name = meta.first.ifBlank { "upload.bin" }
                        if (meta.second > MAX_UPLOAD_FILE_BYTES) {
                            throw GatewayError("FILE_TOO_LARGE", "「$name」超过 20 MB 单文件上传上限。")
                        }
                        val temp = File.createTempFile("agentrelay-up-", ".tmp", context.cacheDir)
                        try {
                            var size = 0L
                            context.contentResolver.openInputStream(uri)?.use { input ->
                                FileOutputStream(temp).use { out ->
                                    val buf = ByteArray(16 * 1024)
                                    while (true) {
                                        val n = input.read(buf)
                                        if (n <= 0) break
                                        size += n
                                        if (size > MAX_UPLOAD_FILE_BYTES) {
                                            throw GatewayError("FILE_TOO_LARGE", "「$name」超过 20 MB 单文件上传上限。")
                                        }
                                        out.write(buf, 0, n)
                                    }
                                }
                            } ?: throw GatewayError("UPLOAD_FAILED", "无法读取所选文件「$name」。")
                            if (size == 0L) throw GatewayError("UPLOAD_FAILED", "所选文件「$name」为空。")
                            val id = UUID.randomUUID().toString()
                            val url = session.origin.toHttpUrl().newBuilder()
                                .addPathSegments("api/attachments/$id")
                                .addQueryParameter("retain", "1")
                                .build()
                            val encodedName = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
                            val req = Request.Builder()
                                .url(url)
                                .header("Cookie", session.cookie)
                                .header("X-Attachment-Name", encodedName)
                                .post(temp.asRequestBody("application/octet-stream".toMediaType()))
                                .build()
                            network.newCall(req).execute().use { response ->
                                checkSession(response, session)
                                val bodyText = response.body?.string().orEmpty()
                                val obj = runCatching { JSONObject(bodyText) }.getOrNull()
                                if (!response.isSuccessful) {
                                    val msg = obj?.optString("error")?.takeIf { it.isNotBlank() }
                                    throw GatewayError("UPLOAD_FAILED", msg ?: "上传「$name」失败（HTTP ${response.code}）。")
                                }
                                val path = obj?.optString("path").orEmpty()
                                val wslPath = obj?.optString("wslPath").orEmpty().ifBlank { path }
                                val savedName = obj?.optString("name").orEmpty().ifBlank { name }
                                val savedSize = obj?.optLong("size", size) ?: size
                                if (path.isBlank()) throw GatewayError("UPLOAD_FAILED", "电脑返回的文件路径无效。")
                                uploaded.put(JSONObject().apply {
                                    put("id", obj?.optString("id")?.ifBlank { id } ?: id)
                                    put("name", savedName)
                                    put("path", path)
                                    put("wslPath", wslPath)
                                    put("size", savedSize)
                                })
                            }
                        } finally {
                            runCatching { temp.delete() }
                        }
                    }
                    call.resolve(JSObject().apply {
                        put("cancelled", false)
                        put("files", uploaded)
                    })
                } catch (error: GatewayError) {
                    call.reject(error.message, error.kind)
                } catch (_: IOException) {
                    call.reject("上传中断，请检查网络连接后重试。", "OFFLINE")
                } catch (_: Exception) {
                    call.reject("文件上传失败，请重试。", "UPLOAD_FAILED")
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject("暂时无法上传文件。", "OFFLINE")
        }
    }

    private fun queryUriMeta(uri: Uri): Pair<String, Long> {
        var name = ""
        var size = -1L
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) name = cursor.getString(nameIdx).orEmpty()
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
            }
        }
        if (name.isBlank()) {
            name = uri.lastPathSegment?.substringAfterLast('/')?.substringAfterLast(':') ?: "upload.bin"
        }
        return name to size
    }

    private fun readHistoryMedia(call: PluginCall, media: HistoryMedia) {
        try {
            mediaExecutor.execute {
                try {
                    val mediaRequest = HistoryMediaRequest(call.getString("gateway").orEmpty(), call.getString("path").orEmpty(),
                        media, call.getInt("page"), call.getInt("width"), call.getString("revision"))
                    val session = boundSession(call)
                        ?: throw HistoryMediaFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
                    val request = mediaRequest.request(session)
                    val client = networkFor(session)
                    val network = when (media) {
                        HistoryMedia.DOCUMENT_PAGES -> client.newBuilder().readTimeout(60, TimeUnit.SECONDS).build()
                        HistoryMedia.DOCUMENT_PAGE -> client.newBuilder().readTimeout(30, TimeUnit.SECONDS).build()
                        else -> client
                    }
                    val result = network.newCall(request).execute().use { response ->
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
                if (isCurrentSession(session)) {
                    expireSession()
                    notifyListeners("connection", state(secureStore.active()))
                }
            }
            throw HistoryMediaFailure("SESSION_EXPIRED", "会话已失效，请重新配对。")
        }
        if (response.code != 200) {
            val message = runCatching {
                JSONObject(response.peekBody(8192L).string()).opt("error") as? String
            }.getOrNull()?.takeIf { it.isNotBlank() && it.length <= 512 }
            throw HistoryMediaFailure("ATTACHMENT_READ_FAILED", message ?: "暂时无法读取电脑上的附件。")
        }
        val body = response.body ?: throw HistoryMediaFailure("ATTACHMENT_READ_FAILED", "电脑没有返回附件。")
        if (request.media == HistoryMedia.DOCUMENT || request.media == HistoryMedia.DOCUMENT_PAGES) {
            val source = body.source()
            if (body.contentType()?.type != "application" || body.contentType()?.subtype != "json") {
                throw HistoryMediaFailure("DOCUMENT_FORMAT", "电脑返回的文档预览格式无效。")
            }
            if (body.contentLength() > MAX_HISTORY_DOCUMENT_RESPONSE || source.request(MAX_HISTORY_DOCUMENT_RESPONSE + 1)) {
                throw HistoryMediaFailure("DOCUMENT_TOO_LARGE", "文件预览太大，请在电脑上查看。")
            }
            val payload = JSONObject(source.readUtf8())
            if (request.media == HistoryMedia.DOCUMENT_PAGES) {
                val pages = request.documentPages(payload)
                return JSObject().apply {
                    put("name", pages.name)
                    put("pageCount", pages.pageCount)
                    put("revision", pages.revision)
                }
            }
            val document = request.document(payload)
            return JSObject().apply {
                put("name", document.name)
                put("text", document.text)
                put("truncated", document.truncated)
            }
        }
        val mime = historyImageMime(body.contentType()?.toString())
            ?: throw HistoryMediaFailure("IMAGE_FORMAT", "不支持这张图片的格式。")
        if (request.media == HistoryMedia.DOCUMENT_PAGE && mime != "image/webp" && mime != "image/png") {
            throw HistoryMediaFailure("IMAGE_FORMAT", "文档页面图像格式无效。")
        }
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
        if (request.media == HistoryMedia.IMAGE) {
            return historyImagePreview(data, mime, bounds.outWidth, bounds.outHeight)
        }
        return JSObject().put("url", "data:$mime;base64," + Base64.encodeToString(data, Base64.NO_WRAP))
    }

    @PluginMethod
    fun listCodexModels(call: PluginCall) = onReader(call) {
        readPage(call, "api/metadata", mapOf("kind" to "models", "fresh" to if (call.getBoolean("fresh", false) == true) "1" else null),
            "暂时无法读取 Codex 模型列表。")
    }

    @PluginMethod
    fun readCodexModelDefaults(call: PluginCall) = onReader(call) {
        val cwd = call.getString("cwd")
        if (cwd != null && (cwd.isBlank() || cwd.length > 4096 || '\u0000' in cwd)) {
            throw GatewayError("INVALID_DIRECTORY", "对话目录无效，无法读取桌面默认设置。")
        }
        val result = readPage(call, "api/permissions", mapOf("cwd" to cwd), "暂时无法读取 Codex 桌面默认设置。")
        JSObject().apply {
            put("defaults", result.optJSONObject("defaults"))
            put("data", result.optJSONArray("data"))
            put("defaultProfile", result.opt("defaultProfile"))
        }
    }

    @PluginMethod
    fun sendChatFrame(call: PluginCall) = onWorker(call) {
        val session = boundSession(call) ?: throw GatewayError("NOT_SENT", "连接已切换，请重新打开对话。")
        val raw = call.getString("frame") ?: ""
        if (raw.length !in 2..MAX_IMAGE_FRAME) throw GatewayError("INVALID_FRAME", "消息过大，请减少图片或文字。")
        val frame = JSONObject(raw)
        val allowed = when (frame.optString("type")) {
            "thread.watch", "sync.resume", "server.request.respond" -> true
            "rpc" -> when (frame.optString("method")) {
                "thread/settings/update" -> validPermissionPatch(frame.optJSONObject("params"))
                "thread/read" -> frame.optJSONObject("params")?.opt("includeTurns") == false
                "getAuthStatus" -> frame.optJSONObject("params")?.let {
                    it.opt("includeToken") == false && it.opt("refreshToken") == false
                } == true
                else -> frame.optString("method") in chatMethods
            }
            else -> false
        }
        if (!allowed) throw GatewayError("INVALID_FRAME", "此操作不是安卓对话功能。")
        val input = frame.optJSONObject("params")?.optJSONArray("input")
        if (input != null && (0 until input.length()).any { input.optJSONObject(it)?.optString("type") == "image" }) {
            if (call.getString("gateway") != displayedGateway(session)) throw GatewayError("NOT_SENT", "配对电脑已变化。")
            requireImageTls(session)
        }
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
        "account/rateLimits/read", "skills/list", "thread/compact/start",
        "thread/start", "thread/name/set", "thread/resume", "turn/start",
        "thread/queue/add", "thread/queue/list", "thread/queue/update", "thread/queue/delete", "turn/steer", "turn/interrupt",
    )

    @PluginMethod
    fun forgetComputer(call: PluginCall) = onWorker(call) {
        val target = secureStore.computers().single { it.computerId == call.getString("targetId") }
        val active = target.computerId == secureStore.active()?.computerId
        if (active) stopSocket()
        secureStore.remove(target.computerId)
        BackgroundMonitor.forget(context, target.origin)
        if (!target.expired) readExecutor.execute {
            runCatching {
                val logout = request(target, "api/auth/logout").post("{}".toRequestBody(json)).build()
                networkFor(target).newCall(logout).execute().close()
            }
        }
        val next = secureStore.active()
        if (active && next != null) activate(next) else {
            if (active) BackgroundMonitor.session(context, null)
            state(next)
        }
    }

    private fun invalidPairing() = GatewayError("INVALID_QR", "请扫描电脑管理页上的 AgentRelay 配对二维码。")

    private fun sessionCookie(response: Response): String {
        val cookies = Cookie.parseAll(response.request.url, response.headers)
        val value = cookies.singleOrNull { it.name == "codex_remote_session" && it.secure == response.request.url.isHttps
            && it.httpOnly && it.hostOnly && it.path == "/" && it.expiresAt > System.currentTimeMillis() }
            ?: throw GatewayError("COOKIE_MISSING", "网关没有返回可用的会话，请检查电脑端版本。")
        return value.name + "=" + value.value
    }

    private val updateExecutor = Executors.newSingleThreadExecutor()
    private val updating = AtomicBoolean()

    private fun installedAppVersion(): Pair<Int, String> {
        val info = runCatching { context.packageManager.getPackageInfo(context.packageName, 0) }.getOrNull()
        val code = info?.let { PackageInfoCompat.getLongVersionCode(it).toInt() } ?: BuildConfig.VERSION_CODE
        val name = info?.versionName?.takeIf { it.isNotBlank() } ?: BuildConfig.VERSION_NAME
        return code to name
    }

    @PluginMethod
    fun getAppVersion(call: PluginCall) {
        val (code, name) = installedAppVersion()
        call.resolve(JSObject().apply {
            put("versionCode", code)
            put("versionName", name)
        })
    }

    private fun checkSession(response: Response, session: GatewaySession) {
        if (response.code != 401) return
        submit {
            if (isCurrentSession(session)) {
                expireSession()
                notifyListeners("connection", state(secureStore.active()))
            }
        }
        throw GatewayError("SESSION_EXPIRED", "会话已失效，请重新配对。")
    }

    private fun readJson(session: GatewaySession, endpoint: String): JSObject =
        networkFor(session).newCall(request(session, endpoint).build()).execute().use { response ->
            checkSession(response, session)
            val source = response.body?.source()
            if (!response.isSuccessful || source == null || source.request(131073L)) {
                throw GatewayError("UPDATE_FAILED", "无法检查更新。")
            }
            JSObject(source.readUtf8())
        }

    @PluginMethod
    fun checkAppUpdate(call: PluginCall) = onReader(call) {
        val session = boundSession(call) ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        val (code, name) = installedAppVersion()
        readJson(session, "api/app/update/latest").apply {
            put("currentVersionCode", code)
            put("currentVersionName", name)
        }
    }

    @PluginMethod
    fun installAppUpdate(call: PluginCall) {
        val hash = call.data.opt("sha256") as? String
        val code = call.data.opt("versionCode") as? Int
        val (currentCode, _) = installedAppVersion()
        if (hash == null || !hash.matches(Regex("[a-f0-9]{64}")) || code == null || code <= currentCode) {
            call.reject("更新信息无效。")
            return
        }
        if (!updating.compareAndSet(false, true)) {
            call.reject("正在下载更新。")
            return
        }
        try {
            updateExecutor.execute {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
                        context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.parse("package:" + context.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        call.resolve(JSObject().apply {
                            put("status", "permission_required")
                            put("message", "请在打开的系统页面开启「允许安装未知应用」，返回后再次点击「立即更新」。")
                        })
                    } else {
                        downloadUpdate(call, hash, code)
                    }
                } catch (_: Exception) {
                    call.reject("更新失败，请检查连接、存储空间及安装权限。")
                } finally {
                    updating.set(false)
                }
            }
        } catch (_: RejectedExecutionException) {
            updating.set(false)
            call.reject("更新服务已停止。")
        }
    }

    private fun downloadUpdate(call: PluginCall, hash: String, code: Int) {
        val session = boundSession(call) ?: throw IOException()
        val client = networkFor(session).newBuilder().readTimeout(120, TimeUnit.SECONDS)
            .followRedirects(false).build()
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val part = File(dir, "agentrelay-update.apk.part")
        val apk = File(dir, "agentrelay-update.apk")
        val digest = MessageDigest.getInstance("SHA-256")
        try {
            client.newCall(request(session, "api/app/update/apk").build()).execute().use { response ->
                val body = response.body ?: throw IOException()
                val total = body.contentLength()
                if (response.code != 200 || total <= 0) throw IOException()
                var received = 0L
                var last = 0L
                val buffer = ByteArray(65536)
                part.outputStream().use { out ->
                    val input = body.byteStream()
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        out.write(buffer, 0, count)
                        digest.update(buffer, 0, count)
                        received += count
                        val now = SystemClock.elapsedRealtime()
                        if (now - last >= 150 || received == total) {
                            last = now
                            notifyListeners("appUpdateProgress", stamp(session, JSObject()).apply {
                                put("received", received)
                                put("total", total)
                                put("percent", received * 100 / total)
                            })
                        }
                    }
                }
                if (received != total) throw IOException()
            }
            val expected = ByteArray(32) { hash.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
            if (!MessageDigest.isEqual(digest.digest(), expected)) {
                part.delete()
                call.reject("安装包校验失败，已取消安装。")
                return
            }
            if (!part.renameTo(apk)) throw IOException()
            val info = context.packageManager.getPackageArchiveInfo(apk.absolutePath, 0)
            val archiveCode = info?.let { PackageInfoCompat.getLongVersionCode(it).toInt() }
            if (info == null || info.packageName != context.packageName || archiveCode != code) {
                apk.delete()
                call.reject("安装包应用或版本不匹配。")
                return
            }
            val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", apk)
            context.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
            call.resolve(JSObject().apply { put("status", "installing") })
        } finally {
            part.delete()
        }
    }

    private fun request(session: GatewaySession, endpoint: String): Request.Builder =
        gatewayRequest(session, endpoint)

    private fun readPage(call: PluginCall, endpoint: String, query: Map<String, String?>, errorMessage: String, origin: String? = null): JSObject {
        val session = boundSession(call) ?: throw GatewayError("SESSION_EXPIRED", "请重新配对。")
        if (origin != null && displayedGateway(session) != origin) throw GatewayError("SESSION_CHANGED", "连接已切换，请刷新。")
        val url = session.origin.toHttpUrl().newBuilder().addPathSegments(endpoint)
        for ((key, value) in query) {
            if (value != null) url.addQueryParameter(key, value)
        }
        val read = Request.Builder().url(url.build()).header("Cookie", session.cookie).build()
        val observed = BackgroundMonitor.revision()
        return networkFor(session).newCall(read).execute().use { response ->
            checkSession(response, session)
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

    private fun recordDrop(reason: String) {
        lastDropHeader = formatDropHeader("fg", reason, openedAt?.let { SystemClock.elapsedRealtime() - it } ?: 0L)
    }

    private fun cancelWithReason(ws: WebSocket, reason: String) {
        cancelling = true
        recordDrop(reason)
        ws.cancel()
    }

    @Synchronized private fun probeSocket() {
        val ws = socket ?: return
        if (connection != "connected" || probe != null || cancelling) return
        val sentAt = SystemClock.elapsedRealtime()
        if (!ws.send("""{"type":"ping"}""")) return cancelWithReason(ws, "probe_send_failed")
        probe = object : Runnable {
            override fun run() {
                synchronized(this@GatewayClientPlugin) {
                    if (socket !== ws || probe !== this) return
                    probe = null
                    if (lastFrameAt < sentAt) cancelWithReason(ws, "probe_timeout")
                }
            }
        }.also { mainHandler.postDelayed(it, 4_000L) }
    }

    // Observe traffic before queued history reads can delay lifecycle callbacks.
    @Synchronized private fun frameReceived(ws: WebSocket, opening: Boolean = false) {
        if (socket !== ws || cancelling) return
        lastFrameAt = SystemClock.elapsedRealtime()
        probe?.let { mainHandler.removeCallbacks(it) }
        probe = null
        if (opening) {
            openedAt = lastFrameAt
            lastDropHeader = null
            handshake?.let { mainHandler.removeCallbacks(it) }
            handshake = null
        }
    }

    @Synchronized private fun startSocket(session: GatewaySession) {
        if (executor.isShutdown) return
        BackgroundMonitor.session(context, session.origin)
        connection = "connecting"
        cancelling = false
        openedAt = null
        val upgrade = request(session, "ws")
        lastDropHeader?.let { upgrade.header("X-DeskDuo-Last-Drop", it) }
        val ws = tailnetNetwork(socketClient, session).newWebSocket(upgrade.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                frameReceived(webSocket, opening = true)
                submit {
                    if (socket !== webSocket || cancelling) return@submit
                    connection = "connected"
                    syncRecentNotificationsOnResume()
                    notifyListeners("connection", state(secureStore.active()))
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                frameReceived(webSocket)
                if (text.length > 1_048_576) return
                submit {
                    if (socket === webSocket) {
                        val message = runCatching { JSONObject(text) }.getOrNull() ?: return@submit
                        val msgType = message.optString("type")
                        if (msgType == "pong") return@submit
                        if (msgType == "notification.event") {
                            val item = message.optJSONObject("item")
                            if (item != null) {
                                BackgroundMonitor.restoreOrigin(session.origin)
                                BackgroundMonitor.deliverSingle(context.applicationContext, item)
                            }
                            return@submit
                        }
                        if (msgType == "notification.dismiss") {
                            val dismissProvider = message.optString("provider")
                            val dismissId = message.optString("conversationId")
                            val dismissAt = message.optLong("at", 0L)
                            if (dismissProvider.isNotBlank() && dismissId.isNotBlank()) {
                                BackgroundMonitor.dismissConversation(
                                    context.applicationContext,
                                    dismissProvider,
                                    dismissId,
                                    dismissAt,
                                    session.origin,
                                )
                            }
                            return@submit
                        }
                        if (notificationLookup.receive(context, message)) {
                            if (BackgroundMonitor.enabled(context) && BackgroundMonitor.hasPermission(context)) notificationLookup.request(webSocket)
                            return@submit
                        }
                        val provider = message.optString("provider")
                        if ((provider.isNotEmpty() && provider != "codex") || message.optString("method").startsWith("provider/")) {
                            BackgroundMonitor.readProviderFrame(context, message)
                            notifyListeners("chatFrame", stamp(session, JSObject().put("frame", text)))
                            return@submit
                        }
                        if (message.optString("type") != "server.request.snapshot" || !BackgroundMonitor.connected) {
                            if (BackgroundMonitor.readFrame(context, message) &&
                                BackgroundMonitor.enabled(context) && BackgroundMonitor.hasPermission(context)) notificationLookup.request(webSocket)
                        }
                        notifyListeners("chatFrame", stamp(session, JSObject().apply { put("frame", text) }))
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                endSocket(webSocket, session, code == 1008, "close_$code")
            }

            override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                endSocket(webSocket, session, response?.code == 401, error.javaClass.simpleName)
            }
        })
        socket = ws
        handshake = Runnable {
            synchronized(this) {
                if (socket === ws && handshake != null && connection == "connecting") {
                    cancelWithReason(ws, "handshake_timeout")
                }
            }
        }.also { mainHandler.postDelayed(it, 20_000L) }
    }

    private fun endSocket(openSocket: WebSocket, session: GatewaySession, unauthorized: Boolean, reason: String) {
        submit {
            synchronized(this) {
                if (socket !== openSocket) return@submit
                if (!cancelling) recordDrop(reason)
                stopSocket()
            }
            client.connectionPool.evictAll()
            if (unauthorized) {
                if (isCurrentSession(session)) secureStore.expire()
                BackgroundMonitor.session(context, null)
                notifyListeners("connection", state(secureStore.active()))
            } else {
                notifyListeners("connection", state(secureStore.active()))
            }
        }
    }

    private fun expireSession() {
        stopSocket()
        secureStore.expire()
        BackgroundMonitor.session(context, null)
    }

    @Synchronized private fun stopSocket() {
        handshake?.let { mainHandler.removeCallbacks(it) }
        handshake = null
        probe?.let { mainHandler.removeCallbacks(it) }
        probe = null
        notificationLookup.clear()
        socket?.close(1000, "Switch or disconnect")
        socket = null
        connection = "offline"
    }

    private fun stamp(session: GatewaySession, data: JSObject) = data.apply {
        put("computerId", session.computerId)
        put("connectionVersion", session.connectionVersion)
    }

    private fun state(session: GatewaySession?): JSObject = JSObject().apply {
        put("connectionVersion", secureStore.version())
        put("computers", JSONArray(secureStore.computers().map {
            JSONObject().put("id", it.computerId).put("name", it.alias.ifBlank { it.name })
                .put("origin", it.origin).put("expired", it.expired)
        }))
        put("phase", if (session == null) "unpaired" else connection)
        if (session != null) {
            stamp(session, this)
            put("expired", session.expired)
            put("name", session.alias.ifBlank { session.name })
            put("origin", displayedGateway(session))
        }
    }

    private fun onReader(call: PluginCall, operation: () -> JSObject) =
        onWorker(call, readExecutor, operation)

    private fun onWorker(call: PluginCall, pool: java.util.concurrent.Executor = executor, operation: () -> JSObject) {
        submit(pool) {
            try {
                if (call.methodName !in setOf("restorePairing", "listComputers", "getAppVersion")) {
                    val active = secureStore.active()
                    if (call.getString("computerId") != active?.computerId ||
                        call.data.optLong("connectionVersion", 0) != secureStore.version()) {
                        throw GatewayError("GATEWAY_CHANGED", "连接已切换，请刷新。")
                    }
                }
                call.resolve(operation())
            } catch (failure: GatewayError) {
                call.reject(failure.message, failure.kind)
            } catch (_: IOException) {
                call.reject("暂时无法连接电脑，请确认 AgentRelay 网关和云服务器中继或 Tailscale 在线。", "OFFLINE")
            } catch (_: Exception) {
                call.reject("无法恢复本机配对，请在设置中断开后重新扫码。", "LOCAL_STATE")
            }
        }
    }

    private fun submit(pool: java.util.concurrent.Executor = executor, task: () -> Unit) {
        try { pool.execute(task) } catch (_: RejectedExecutionException) { /* Activity has closed. */ }
    }

    private fun syncRecentNotificationsOnResume() {
        val appContext = context.applicationContext
        readExecutor.execute {
            runCatching {
                val session = secureStore.session() ?: return@runCatching
                BackgroundMonitor.restoreOrigin(session.origin)
                val cursor = BackgroundMonitor.notificationCursor(appContext)
                val since = recentNotificationSince(cursor)
                val baseReq = gatewayRequest(session, "api/notifications/recent").build()
                val url = baseReq.url.newBuilder().addQueryParameter("since", since.toString()).build()
                networkFor(session).newCall(baseReq.newBuilder().url(url).build()).execute().use { response ->
                    if (!response.isSuccessful) return@use
                    val payload = JSONObject(response.body?.string() ?: return@use)
                    val items = payload.optJSONArray("items") ?: JSONArray()
                    val dismissed = payload.optJSONArray("dismissed")
                    val serverNow = payload.optLong("now", 0L)
                    synchronized(BackgroundMonitor) {
                        if (session.sameConnection(secureStore.session()) && BackgroundMonitor.isCurrentOrigin(session.origin)) {
                            BackgroundMonitor.updateServerActiveCount(payload.optInt("activeCount", -1))
                            BackgroundMonitor.deliverRecent(
                                appContext,
                                items,
                                serverNow,
                                seedOnly = cursor == null,
                                dismissed = dismissed,
                            )
                        }
                    }
                }
            }
        }
    }

    override fun handleOnResume() {
        runCatching { secureStore.session()?.origin }.getOrNull()?.let { BackgroundMonitor.restoreOrigin(it) }
        BackgroundMonitor.activity(context, true)
        probeSocket()
        syncRecentNotificationsOnResume()
    }
    override fun handleOnPause() { BackgroundMonitor.activity(context, false) }

    @PluginMethod
    fun openComputerPage(call: PluginCall) {
        val host = activity ?: return call.reject("请回到对话后重试。")
        val gateway = call.getString("gateway").orEmpty()
        val url = call.getString("url").orEmpty()
        host.runOnUiThread {
            if (host.isDestroyed || host.isFinishing) {
                call.reject("请重新打开对话。")
                return@runOnUiThread
            }
            try {
                if (computerPage?.isShowing != true) {
                    val page = ComputerPage(url)
                    fun currentSession(): GatewaySession? = boundSession(call)?.takeIf { displayedGateway(it) == gateway }
                    requireNotNull(currentSession())
                    val reader = ComputerPageReader(page, ::currentSession) { route -> networkFor(route) }
                    val dialog = ComputerPageDialog(host, page, reader::read, reader::close)
                    dialog.setOnDismissListener { if (computerPage === dialog) computerPage = null }
                    computerPage = dialog
                    dialog.show()
                }
                call.resolve()
            } catch (_: Exception) {
                computerPage?.dismiss()
                call.reject("电脑网页未能打开。")
            }
        }
    }

    override fun handleOnDestroy() {
        computerPage?.dismiss()
        computerPage = null
        executor.shutdownNow()
        stopSocket()
        readExecutor.shutdownNow()
        claudeCreation.shutdownNow()
        providerExecutor.shutdownNow()
        providerWriteExecutor.shutdownNow()
        updateExecutor.shutdownNow()
        mediaExecutor.shutdownNow()
        transcriptions.values.forEach { it.cancel() }
        voiceExecutor.shutdownNow()
        socketClient.dispatcher.cancelAll()
        socketClient.connectionPool.evictAll()
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
    }
}

internal fun validPermissionPatch(params: JSONObject?): Boolean {
    if (params == null) return false
    val thread = params.opt("threadId") as? String ?: return false
    val profile = params.opt("permissions") as? String ?: return false
    if (!thread.matches(Regex("[A-Za-z0-9_-]{1,180}")) || profile.isBlank() ||
        profile.length > 512 || profile.any { it.isISOControl() }) return false
    val approval = when (profile) {
        ":read-only", ":workspace" -> "on-request"
        ":danger-full-access" -> "never"
        else -> return params.length() == 2
    }
    return params.length() == 4 && params.opt("approvalPolicy") == approval && params.opt("approvalsReviewer") == "user"
}
