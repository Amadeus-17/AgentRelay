package local.deskduo.app

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

class KeepAliveService : Service() {
    private data class WorkRead(val thread: String, val turns: Boolean, val revision: Long = 0, val issued: Long = 0)

    private val notificationLookup = NotificationThreadLookup()
    private val handler = Handler(Looper.getMainLooper())
    private val client = newGatewayHttpClient()
    private val sessions by lazy { SecureTokenStore(applicationContext) }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private var network: Network? = null
    private var networkBlocked = false
    private var activeSocket: WebSocket? = null
    private var watched = linkedSetOf<String>()
    private var started = false
    private var failures = 0
    private var epoch: String? = null
    private var sequence = 0L
    private var synced = false
    private var approvalSnapshot: JSONObject? = null
    private var reconcile = false
    private val statusChecks = mutableMapOf<String, WorkRead>()
    private var serviceSession: GatewaySession? = null
    private var fallback: Boolean? = null
    private val reconnect = Runnable { open() }
    private val workChanged: () -> Unit = { updateWatch() }
    private val recheck = Runnable {
        recheckScheduled = false
        val socket = activeSocket
        if (socket != null && synced) {
            for (id in BackgroundMonitor.settlingThreads()) readWork(socket, WorkRead(id, turns = true))
        }
        updateWatch()
    }
    private var recheckScheduled = false
    private var idleScheduled = false
    private val stopIdle = Runnable {
        idleScheduled = false
        if (!BackgroundMonitor.needsService(this)) stopSelf()
    }
    private val networkChanges = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { handler.post { updateNetwork() } }
        override fun onLost(network: Network) { handler.post { updateNetwork() } }
        override fun onBlockedStatusChanged(network: Network, blocked: Boolean) {
            handler.post {
                if (!started || this@KeepAliveService.network != network || networkBlocked == blocked) return@post
                networkBlocked = blocked
                handler.removeCallbacks(reconnect)
                if (blocked) closeSocket() else open()
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!started) {
            try {
                TaskNotifications.registerChannels(this)
                val foreground = notification(TaskNotifications.CONNECTION_CHANNEL,
                    getString(R.string.notification_connection), "正在关注 Codex 的任务和审批。")
                    .setOngoing(true).setOnlyAlertOnce(true).build()
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(LOCAL_ID, foreground, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                } else {
                    startForeground(LOCAL_ID, foreground)
                }
            } catch (_: SecurityException) {
                BackgroundMonitor.running(false)
                stopSelf()
                return START_NOT_STICKY
            } catch (_: IllegalStateException) {
                BackgroundMonitor.running(false)
                stopSelf()
                return START_NOT_STICKY
            }
            started = true
            BackgroundMonitor.listen(workChanged)
            BackgroundMonitor.running(true)
            network = connectivity.activeNetwork
            connectivity.registerDefaultNetworkCallback(networkChanges)
            open()
        }
        return START_NOT_STICKY
    }

    private fun open() {
        if (!started) return
        if (!BackgroundMonitor.needsService(this)) { stopSelf(); return }
        if (network == null || networkBlocked || activeSocket != null) return
        val session = runCatching { sessions.session() }.getOrNull()
        if (session == null) { stopSelf(); return }
        if (serviceSession != session) fallback = null
        serviceSession = session
        val useFallback = fallback ?: session.useFallback
        val source = try { tailnetNetwork(client, session, useFallback) } catch (_: IllegalArgumentException) {
            stopSelf()
            return
        }
        activeSocket = source.newWebSocket(gatewayRequest(session, "ws").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = onOwner(webSocket) {
                fallback = useFallback
                refreshWatched()
                sendWatch(webSocket, resume = true)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > 1_048_576) return
                onOwner(webSocket) { handle(webSocket, text) }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                onOwner(webSocket) { lost(code == 1008) }
            }

            override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                onOwner(webSocket) {
                    val magicDns = !session.origin.toHttpUrl().host.endsWith(".deskduo.ts.net")
                    if (response == null && error is IOException && !synced && session.fallbackIp != null && magicDns) {
                        fallback = !useFallback
                    }
                    lost(response?.code == 401)
                }
            }
        })
    }

    private fun onOwner(socket: WebSocket, run: () -> Unit) {
        handler.post { if (started && activeSocket === socket && BackgroundMonitor.isCurrentOrigin(serviceSession?.origin)) run() }
    }

    private fun handle(socket: WebSocket, text: String) {
        val message = runCatching { JSONObject(text) }.getOrNull() ?: return
        if (notificationLookup.receive(this, message)) { notificationLookup.request(socket); updateWatch(); return }
        val type = message.optString("type")
        val eventEpoch = message.optString("epoch").takeIf { it.isNotBlank() }
        if (eventEpoch != null && eventEpoch != epoch) {
            if (synced) {
                synced = false
                statusChecks.clear()
                BackgroundMonitor.connection(false)
                sendWatch(socket, resume = true)
            }
            epoch = eventEpoch
            sequence = 0
        }
        sequence = maxOf(sequence, message.optLong("sequence", 0))
        when (type) {
            "server.request.snapshot" -> {
                if (synced) deliver(message) else approvalSnapshot = message
            }
            "server.request", "server.request.resolved" -> {
                if (synced) deliver(message)
            }
            "sync.ready" -> {
                synced = true
                failures = 0
                BackgroundMonitor.connection(true)
                BackgroundMonitor.readFrame(this, message)
                approvalSnapshot?.let(::deliver)
                approvalSnapshot = null
                reconcile = !message.optBoolean("resumed")
                readActiveStatus(socket)
                updateWatch()
            }
            "bridge.status" -> if (synced && reconcile && message.optString("status") == "ready") {
                readActiveStatus(socket)
            }
            "rpc.result", "rpc.error" -> {
                val check = statusChecks.remove(message.optString("id")) ?: return
                handleWorkRead(socket, check, message.optJSONObject("result"))
            }
            "event" -> {
                if (deliver(message)) updateWatch()
            }
        }
    }

    private fun readActiveStatus(socket: WebSocket) {
        for (thread in BackgroundMonitor.activeThreads().intersect(watched)) {
            readWork(socket, WorkRead(thread, turns = true))
        }
    }

    private fun readWork(socket: WebSocket, check: WorkRead) {
        val now = SystemClock.elapsedRealtime()
        if (statusChecks.values.any { it.thread == check.thread && now - it.issued < 16_000 }) return
        val id = "background-status-" + java.util.UUID.randomUUID()
        val params = JSONObject().put("threadId", check.thread)
        val method = if (check.turns) {
            params.put("limit", 20).put("itemsView", "notLoaded")
            "thread/turns/list"
        } else {
            params.put("includeTurns", false)
            "thread/read"
        }
        val message = JSONObject().put("type", "rpc").put("id", id).put("method", method).put("params", params)
        statusChecks.entries.removeAll { it.value.thread == check.thread }
        val revision = BackgroundMonitor.revision()
        if (socket.send(message.toString())) statusChecks[id] = check.copy(revision = revision, issued = now)
    }

    private fun handleWorkRead(socket: WebSocket, check: WorkRead, result: JSONObject?) {
        if (check.turns) {
            val turns = result?.optJSONArray("data")
            if (turns == null || turns.length() == 0) {
                readWork(socket, check.copy(turns = false))
            } else {
                BackgroundMonitor.readTurns(this, check.thread, turns, check.revision)
            }
        } else {
            val thread = result?.optJSONObject("thread") ?: return
            if (thread.optString("id") == check.thread) {
                BackgroundMonitor.readStatus(this, check.thread, thread.optJSONObject("status"), check.revision)
            }
        }
    }

    private fun deliver(message: JSONObject): Boolean {
        if (!BackgroundMonitor.readFrame(this, message)) return false
        activeSocket?.let(notificationLookup::request)
        return true
    }

    private fun refreshWatched(): Boolean {
        val next = LinkedHashSet(BackgroundMonitor.threadIds())
        if (next == watched) return false
        watched = next
        return true
    }

    private fun updateWatch() {
        if (!started) return
        val socket = activeSocket
        val previous = watched
        if (synced && socket != null && refreshWatched()) {
            sendWatch(socket, resume = false)
            for (id in (watched - previous).intersect(BackgroundMonitor.activeThreads())) {
                readWork(socket, WorkRead(id, turns = true))
            }
        }
        if (synced && socket != null && BackgroundMonitor.settlingThreads().isNotEmpty() && !recheckScheduled) {
            recheckScheduled = true
            handler.postDelayed(recheck, 1800)
        }
        if (BackgroundMonitor.needsService(this)) {
            handler.removeCallbacks(stopIdle)
            idleScheduled = false
        } else if (!idleScheduled) {
            idleScheduled = true
            handler.postDelayed(stopIdle, 2500)
        }
    }

    private fun sendWatch(socket: WebSocket, resume: Boolean) {
        val message = JSONObject().put("type", if (resume) "sync.resume" else "thread.watch")
            .put("threadId", JSONObject.NULL).put("additionalThreadIds", JSONArray(watched.toList()))
        if (resume) message.put("epoch", epoch ?: JSONObject.NULL).put("after", sequence)
        socket.send(message.toString())
    }

    private fun lost(unauthorized: Boolean) {
        closeSocket()
        if (!BackgroundMonitor.needsService(this)) { stopSelf(); return }
        val current = runCatching { sessions.session() }.getOrNull()
        if (unauthorized && (current == null || current.cookie == serviceSession?.cookie)) {
            BackgroundMonitor.session(this, null)
            stopSelf()
            return
        }
        handler.removeCallbacks(reconnect)
        if (network != null) {
            val delay = if (unauthorized) 0 else (2000L shl failures).coerceAtMost(30_000L)
            failures = (failures + 1).coerceAtMost(4)
            handler.postDelayed(reconnect, delay)
        }
    }

    private fun closeSocket() {
        notificationLookup.clear()
        activeSocket?.cancel()
        activeSocket = null
        synced = false
        approvalSnapshot = null
        statusChecks.clear()
        BackgroundMonitor.connection(false)
    }

    private fun updateNetwork() {
        if (!started) return
        val current = connectivity.activeNetwork
        if (current == network) return
        network = current
        networkBlocked = false
        handler.removeCallbacks(reconnect)
        failures = 0
        fallback = null
        closeSocket()
        open()
    }


    private fun notification(channel: String, title: String, body: String): Notification.Builder {
        val resume = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, channel)
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentIntent(resume)
            .setContentTitle(title).setContentText(body).setVisibility(Notification.VISIBILITY_PRIVATE)
    }

    override fun onTimeout(startId: Int, fgsType: Int) { stopSelf() }

    override fun onDestroy() {
        if (started) connectivity.unregisterNetworkCallback(networkChanges)
        started = false
        BackgroundMonitor.unlisten(workChanged)
        handler.removeCallbacksAndMessages(null)
        activeSocket?.cancel()
        activeSocket = null
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
        stopForeground(STOP_FOREGROUND_REMOVE)
        BackgroundMonitor.running(false)
        super.onDestroy()
    }

    companion object {
        private const val LOCAL_ID = 415
    }
}
