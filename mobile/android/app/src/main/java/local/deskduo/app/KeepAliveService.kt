package local.deskduo.app

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import android.net.wifi.WifiManager
import androidx.core.content.ContextCompat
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
import android.os.PowerManager
import android.os.SystemClock
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

internal fun keepAliveForegroundServiceType(sdkInt: Int): Int = when {
    sdkInt >= 34 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
    sdkInt >= 29 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
    else -> 0
}

internal fun connectionBody(connected: Boolean, counts: Pair<Int, Int>): String = when {
    !connected -> "正在重新连接电脑…"
    counts.first > 0 || counts.second > 0 -> "已连接 · 运行中 ${counts.first} 个任务 · ${counts.second} 项待审批"
    else -> "已连接 · 后台保活中"
}

class KeepAliveService : Service() {
    private data class WorkRead(val thread: String, val turns: Boolean, val revision: Long = 0, val issued: Long = 0)

    private val notificationLookup = NotificationThreadLookup()
    private val handler = Handler(Looper.getMainLooper())
    private val client = newGatewayHttpClient()
    private val socketClient = newGatewayWebSocketClient()
    private val reconcileExecutor = Executors.newSingleThreadExecutor()
    private var lastFetch: Long? = null
    private var fetching = 0
    private var pendingReconcile = false
    private var probing = false
    private val sessions by lazy { SecureTokenStore(applicationContext) }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private var network: Network? = null
    private var networkBlocked = false
    private var activeSocket: WebSocket? = null
    private var watched = linkedSetOf<String>()
    @Volatile private var started = false
    private var failures = 0
    private var epoch: String? = null
    private var sequence = 0L
    private var synced = false
    private var opened = false
    private var openedAt = 0L
    private var handshake: Runnable? = null
    private var initialSync: Runnable? = null
    private var retriedUnauthorized = false
    private var waitingForRenewal = false
    private var approvalSnapshot: JSONObject? = null
    private var reconcile = false
    private val statusChecks = mutableMapOf<String, WorkRead>()
    private var serviceSession: GatewaySession? = null
    private var fallback: Boolean? = null
    private val reconnect = Runnable { open() }
    private val networkPolicy = KeepAliveNetworkPolicy(
        post = { task, delay -> handler.postDelayed(task, delay) },
        remove = handler::removeCallbacks,
        blockedClose = Runnable { if (started && networkBlocked) closeSocket() },
        open = ::open,
        probe = ::probeSocket,
    )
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
    private var wifi: WifiManager.WifiLock? = null
    private var receiverRegistered = false
    private var lastBody = ""
    private val alarmManager by lazy { getSystemService(AlarmManager::class.java) }
    private val heartbeatIntent by lazy {
        PendingIntent.getBroadcast(this, 0, Intent(ACTION_HEARTBEAT).setPackage(packageName),
            PendingIntent.FLAG_IMMUTABLE)
    }
    private val eventLocks = mutableSetOf<PowerManager.WakeLock>()
    private var activeWorkLock: PowerManager.WakeLock? = null

    private fun syncActiveWorkLock() {
        if (started && BackgroundMonitor.hasActiveWork()) {
            if (activeWorkLock?.isHeld == true) return
            activeWorkLock = wake("AgentRelay:active-work", 45 * 60_000L)
        } else {
            val lock = activeWorkLock ?: return
            if (lock.isHeld) lock.release()
            activeWorkLock = null
        }
        scheduleHeartbeat()
    }

    private var heartbeatLock: PowerManager.WakeLock? = null
    private val pongTimeout = Runnable {
        recordDrop("probe_timeout")
        lost(false, immediate = true)
    }

    private fun recordDrop(reason: String) {
        lastDropHeader = formatDropHeader("bg", reason, if (opened) SystemClock.elapsedRealtime() - openedAt else 0L)
    }

    private fun cancelDeadlines() {
        handshake?.let { handler.removeCallbacks(it) }
        handshake = null
        initialSync?.let { handler.removeCallbacks(it) }
        initialSync = null
    }

    private fun wake(tag: String, timeout: Long) =
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag).apply {
            setReferenceCounted(false)
            acquire(timeout)
        }

    private fun finishProbe() {
        handler.removeCallbacks(pongTimeout)
        probing = false
        releaseIfReady()
    }

    private fun releaseIfReady() {
        if (started && (!synced || probing || fetching > 0)) return
        heartbeatLock?.release()
        heartbeatLock = null
    }

    private fun reconcileRecentNotifications(force: Boolean = false) {
        if (!started || network == null || networkBlocked) return
        if (fetching > 0) {
            if (force) pendingReconcile = true
            return
        }
        val now = SystemClock.elapsedRealtime()
        if (!force && lastFetch?.let { now - it < 15_000L } == true) return
        val session = runCatching { sessions.session() }.getOrNull() ?: return
        val useFallback = fallback ?: session.useFallback
        val cursor = BackgroundMonitor.notificationCursor(this)
        val since = recentNotificationSince(cursor)
        lastFetch = now
        fetching++
        reconcileExecutor.execute {
            try {
                val fetchStartedAt = System.nanoTime() / 1_000_000L
                val request = gatewayRequest(session, "api/notifications/recent").build()
                val url = request.url.newBuilder().addQueryParameter("since", since.toString()).build()
                val source = tailnetNetwork(client, session, useFallback)
                source.newCall(request.newBuilder().url(url).build()).execute().use { response ->
                    if (!response.isSuccessful) return@use
                    val result = JSONObject(response.body?.string() ?: return@use)
                    val items = result.getJSONArray("items")
                    val dismissed = result.optJSONArray("dismissed")
                    val runningProviders = result.optJSONArray("runningProviders")
                    val serverNow = result.getLong("now")
                    synchronized(BackgroundMonitor) {
                        val active = runCatching { sessions.session() }.getOrNull()
                        if (started && session.sameConnection(active) && BackgroundMonitor.isCurrentOrigin(session.origin)) {
                            BackgroundMonitor.updateServerActiveCount(result.optInt("activeCount", -1))
                            if (runningProviders != null) {
                                val keys = linkedSetOf<String>()
                                for (i in 0 until runningProviders.length()) {
                                    val key = runningProviders.optString(i)
                                    if (key.isNotBlank()) keys.add(key)
                                }
                                BackgroundMonitor.syncServerProviderRuns(keys, fetchStartedAt)
                            }
                            BackgroundMonitor.deliverRecent(this, items, serverNow, seedOnly = cursor == null, dismissed = dismissed)
                        }
                    }
                }
            } catch (_: IOException) {
                // Keep the cursor intact and retry on the next wake.
            } catch (_: org.json.JSONException) {
                // Older gateways may not serve this endpoint.
            } catch (_: IllegalArgumentException) {
                // Invalid network configuration.
            } finally {
                handler.post {
                    fetching--
                    val followUp = pendingReconcile
                    pendingReconcile = false
                    updateWatch()
                    if (followUp && started) reconcileRecentNotifications(force = true)
                    else releaseIfReady()
                }
            }
        }
    }

    private fun scheduleHeartbeat() {
        if (!started || !receiverRegistered) return
        val interval = if (BackgroundMonitor.hasActiveWork()) 20_000L else 35_000L
        val at = SystemClock.elapsedRealtime() + interval
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager.canScheduleExactAlarms()) {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, heartbeatIntent)
                return
            }
        } catch (_: SecurityException) {
            // Exact alarm access may be revoked between checking and scheduling.
        }
        alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, heartbeatIntent)
    }

    private fun probeSocket(timeout: Long) {
        val socket = activeSocket ?: return
        if (probing) return
        probing = true
        if (socket.send("""{"type":"ping"}""")) handler.postDelayed(pongTimeout, timeout)
        else {
            recordDrop("probe_send_failed")
            lost(false, immediate = true)
        }
    }

    private val screenOn = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!started) return
            val heartbeat = intent.action == ACTION_HEARTBEAT
            if (heartbeat) scheduleHeartbeat()
            updateNetwork()
            if (network == null || networkBlocked) return
            heartbeatLock?.release()
            heartbeatLock = wake("AgentRelay:heartbeat", 15_000L)
            reconcileRecentNotifications(force = !(activeSocket != null && synced))
            if (activeSocket != null && synced) {
                probeSocket(12_000L)
            } else if (activeSocket == null) {
                handler.removeCallbacks(reconnect)
                failures = 0
                open()
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun watchScreen() {
        wifi = runCatching {
            val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            applicationContext.getSystemService(WifiManager::class.java)
                .createWifiLock(mode, "AgentRelay:connection").apply {
                    setReferenceCounted(false)
                    acquire()
                }
        }.getOrNull()
        receiverRegistered = runCatching {
            ContextCompat.registerReceiver(this, screenOn, IntentFilter(Intent.ACTION_SCREEN_ON).apply { addAction(ACTION_HEARTBEAT) },
                ContextCompat.RECEIVER_NOT_EXPORTED)
        }.isSuccess
    }

    private val networkChanges = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { handler.post { updateNetwork() } }
        override fun onLost(network: Network) { handler.post { updateNetwork() } }
        override fun onBlockedStatusChanged(network: Network, blocked: Boolean) {
            handler.post {
                if (!started || this@KeepAliveService.network != network || networkBlocked == blocked) return@post
                networkBlocked = blocked
                handler.removeCallbacks(reconnect)
                // A pre-block ping must not time out during the grace period.
                if (blocked && probing) finishProbe()
                if (!blocked && activeSocket == null) failures = 0
                networkPolicy.changed(blocked, activeSocket != null, synced)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        BackgroundMonitor.restoreOrigin(runCatching { sessions.session()?.origin }.getOrNull())
        val request = if (intent == null && !started) {
            BackgroundMonitor.restoreKeepAliveRequest(this) ?: 0L
        } else {
            intent?.getLongExtra(KeepAliveStartState.REQUEST_EXTRA, 0L) ?: 0L
        }
        if (!started || request != 0L) {
            try {
                TaskNotifications.registerChannels(this)
                lastBody = connectionBody(synced, BackgroundMonitor.counts())
                val foreground = connectionNotification(lastBody)
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(LOCAL_ID, foreground, keepAliveForegroundServiceType(Build.VERSION.SDK_INT))
                } else {
                    startForeground(LOCAL_ID, foreground)
                }
            } catch (_: SecurityException) {
                BackgroundMonitor.keepAliveStartFailed(request)
                stopSelfResult(startId)
                return START_NOT_STICKY
            } catch (_: IllegalStateException) {
                BackgroundMonitor.keepAliveStartFailed(request)
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
        }
        if (request != 0L) {
            val launch = BackgroundMonitor.keepAlivePromoted(this, request)
            if (launch == KeepAliveStartState.StartResult.STALE) {
                if (!started && stopSelfResult(startId)) stopForeground(STOP_FOREGROUND_REMOVE)
                return START_NOT_STICKY
            }
            if (launch == KeepAliveStartState.StartResult.STOP) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
        }
        if (!started) {
            if (!BackgroundMonitor.needsService(this)) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            started = true
            syncActiveWorkLock()
            watchScreen()
            scheduleHeartbeat()
            BackgroundMonitor.listen(workChanged)
            BackgroundMonitor.running(true)
            network = connectivity.activeNetwork
            connectivity.registerDefaultNetworkCallback(networkChanges)
            open()
        }
        return START_STICKY
    }

    private fun open() {
        if (!started || waitingForRenewal) return
        if (!BackgroundMonitor.needsService(this)) { stopSelf(); return }
        if (network == null || networkBlocked || networkPolicy.waitingToOpen || activeSocket != null) return
        val session = runCatching { sessions.session() }.getOrNull()
        if (session == null) { stopSelf(); return }
        if (serviceSession != session) fallback = null
        serviceSession = session
        val useFallback = fallback ?: session.useFallback
        val source = try { tailnetNetwork(socketClient, session, useFallback) } catch (_: IllegalArgumentException) {
            stopSelf()
            return
        }
        val upgrade = gatewayRequest(session, "ws")
        lastDropHeader?.let { upgrade.header("X-DeskDuo-Last-Drop", it) }
        val ws = source.newWebSocket(upgrade.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = onOwner(webSocket) {
                opened = true
                openedAt = SystemClock.elapsedRealtime()
                lastDropHeader = null
                cancelDeadlines()
                fallback = useFallback
                refreshWatched()
                if (!sendWatch(webSocket, resume = true)) {
                    recordDrop("watch_send_failed")
                    lost(false, immediate = false)
                    return@onOwner
                }
                initialSync = Runnable {
                    if (owns(webSocket) && !synced) {
                        recordDrop("sync_timeout")
                        lost(false, immediate = false)
                    }
                }.also { handler.postDelayed(it, 15_000L) }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > 1_048_576) return
                synchronized(eventLocks) {
                    if (!started) return
                    val lock = wake("AgentRelay:event", 4_000L)
                    eventLocks.add(lock)
                    handler.post {
                        try {
                            if (owns(webSocket)) handle(webSocket, text)
                        } finally {
                            synchronized(eventLocks) { eventLocks.remove(lock) }
                            lock.release()
                        }
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                onOwner(webSocket) {
                    recordDrop("close_$code")
                    lost(code == 1008)
                }
            }

            override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                onOwner(webSocket) {
                    val magicDns = !session.origin.startsWith("https://") && !session.origin.toHttpUrl().host.endsWith(".deskduo.ts.net")
                    if (response == null && error is IOException && !synced && session.fallbackIp != null && magicDns) {
                        fallback = !useFallback
                    }
                    recordDrop(error.javaClass.simpleName)
                    lost(response?.code == 401)
                }
            }
        })
        activeSocket = ws
        handshake = Runnable {
            if (owns(ws) && !opened) {
                recordDrop("handshake_timeout")
                lost(false, immediate = false)
            }
        }.also { handler.postDelayed(it, 20_000L) }
    }

    private fun owns(socket: WebSocket) =
        started && activeSocket === socket && serviceSession?.sameConnection(runCatching { sessions.session() }.getOrNull()) == true && BackgroundMonitor.isCurrentOrigin(serviceSession?.origin)

    private fun onOwner(socket: WebSocket, run: () -> Unit) {
        handler.post { if (owns(socket)) run() }
    }

    private fun handle(socket: WebSocket, text: String) {
        val message = runCatching { JSONObject(text) }.getOrNull() ?: return
        if (probing) finishProbe()
        if (message.optString("type") == "pong") return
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
            "notification.event" -> {
                val item = message.optJSONObject("item") ?: return
                BackgroundMonitor.deliverSingle(this, item)
                syncActiveWorkLock()
                if (synced && BackgroundMonitor.hasActiveWork()) reconcileRecentNotifications(force = false)
            }
            "notification.dismiss" -> {
                val provider = message.optString("provider")
                val conversationId = message.optString("conversationId")
                val at = message.optLong("at", 0L)
                if (provider.isNotBlank() && conversationId.isNotBlank()) {
                    BackgroundMonitor.dismissConversation(this, provider, conversationId, at)
                }
            }
            "server.request.snapshot" -> {
                if (synced) deliver(message) else approvalSnapshot = message
            }
            "server.request", "server.request.resolved" -> {
                if (synced) deliver(message)
            }
            "sync.ready" -> {
                cancelDeadlines()
                retriedUnauthorized = false
                synced = true
                failures = 0
                BackgroundMonitor.connection(true)
                BackgroundMonitor.readFrame(this, message)
                approvalSnapshot?.let(::deliver)
                approvalSnapshot = null
                reconcile = !message.optBoolean("resumed")
                reconcileRecentNotifications(force = true)
                releaseIfReady()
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
        if (result?.optBoolean("suppressNotification") == true ||
            result?.optJSONObject("thread")?.optBoolean("suppressNotification") == true) {
            BackgroundMonitor.markMuted(check.thread)
        }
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
        if (!BackgroundMonitor.readProviderFrame(this, message)) {
            if (!BackgroundMonitor.readFrame(this, message)) return false
            activeSocket?.let(notificationLookup::request)
        }
        syncActiveWorkLock()
        return true
    }

    private fun refreshWatched(): Boolean {
        val next = LinkedHashSet(BackgroundMonitor.threadIds())
        if (next == watched) return false
        watched = next
        return true
    }

    private fun updateWatch() {
        syncActiveWorkLock()
        if (!started) return
        val active = runCatching { sessions.session() }.getOrNull()
        if (active != null && !active.sameConnection(serviceSession)) {
            closeSocket()
            serviceSession = active
            epoch = null
            sequence = 0L
            watched.clear()
            fallback = null
            lastFetch = null
            failures = 0
            retriedUnauthorized = false
            waitingForRenewal = false
            open()
            return
        }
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
        if (!BackgroundMonitor.needsService(this)) { stopSelf(); return }
        val body = connectionBody(synced, BackgroundMonitor.counts())
        if (lastBody != body) {
            try {
                getSystemService(NotificationManager::class.java).notify(LOCAL_ID, connectionNotification(body))
                lastBody = body
            } catch (_: SecurityException) { stopSelf() }
        }
    }

    private fun connectionNotification(body: String) = notification(TaskNotifications.CONNECTION_CHANNEL,
        getString(R.string.notification_connection), body).setOngoing(true).setOnlyAlertOnce(true).build()

    private fun sendWatch(socket: WebSocket, resume: Boolean): Boolean {
        val message = JSONObject().put("type", if (resume) "sync.resume" else "thread.watch")
            .put("threadId", JSONObject.NULL).put("additionalThreadIds", JSONArray(watched.toList()))
        if (resume) message.put("epoch", epoch ?: JSONObject.NULL).put("after", sequence)
        return socket.send(message.toString())
    }

    private fun lost(unauthorized: Boolean, immediate: Boolean = false) {
        val delay = if (unauthorized) 0L else keepAliveRetryDelay(opened, failures)
        closeSocket()
        if (!BackgroundMonitor.needsService(this)) { stopSelf(); return }
        val current = runCatching { sessions.session() }.getOrNull()
        handler.removeCallbacks(reconnect)
        if (unauthorized && (current == null || current.cookie == serviceSession?.cookie)) {
            if (current != null && !retriedUnauthorized) {
                retriedUnauthorized = true
                waitingForRenewal = true
                handler.postDelayed({
                    if (!current.sameConnection(runCatching { sessions.session() }.getOrNull())) return@postDelayed
                    waitingForRenewal = false
                    val latest = runCatching { sessions.session() }.getOrNull()
                    if (latest != null && latest.cookie != current.cookie) open()
                    else stopExpiredSession()
                }, 2_500L)
            } else stopExpiredSession()
            return
        }
        if (immediate) { failures = 0; open(); return }
        if (network != null && !networkBlocked) {
            failures = (failures + 1).coerceAtMost(4)
            handler.postDelayed(reconnect, delay)
        }
    }

    private fun stopExpiredSession() {
        BackgroundMonitor.session(this, null)
        stopSelf()
    }

    private fun closeSocket() {
        networkPolicy.cancel()
        cancelDeadlines()
        opened = false
        try {
            reconcileExecutor.execute { client.connectionPool.evictAll() }
        } catch (_: RejectedExecutionException) { /* Service has closed. */ }
        synced = false
        finishProbe()
        notificationLookup.clear()
        activeSocket?.close(1000, null)
        activeSocket = null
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

    override fun onTimeout(startId: Int, fgsType: Int) {
        recordDrop("fgs_timeout")
        stopSelf()
    }

    override fun onDestroy() {
        if (receiverRegistered) {
            alarmManager.cancel(heartbeatIntent)
            unregisterReceiver(screenOn)
            receiverRegistered = false
        }
        wifi?.let { if (it.isHeld) it.release() }
        wifi = null
        if (started) connectivity.unregisterNetworkCallback(networkChanges)
        started = false
        networkPolicy.cancel()
        syncActiveWorkLock()
        BackgroundMonitor.unlisten(workChanged)
        cancelDeadlines()
        finishProbe()
        synchronized(eventLocks) {
            handler.removeCallbacksAndMessages(null)
            eventLocks.forEach { it.release() }
            eventLocks.clear()
        }
        activeSocket?.close(1000, null)
        activeSocket = null
        reconcileExecutor.shutdownNow()
        socketClient.dispatcher.cancelAll()
        socketClient.connectionPool.evictAll()
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
        stopForeground(STOP_FOREGROUND_REMOVE)
        BackgroundMonitor.keepAliveDestroyed(this)
        super.onDestroy()
    }

    companion object {
        @Volatile private var lastDropHeader: String? = null
        private const val ACTION_HEARTBEAT = "local.deskduo.app.ACTION_HEARTBEAT"
        private const val LOCAL_ID = 415
    }
}
