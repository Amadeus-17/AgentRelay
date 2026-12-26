package local.deskduo.app

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet

internal enum class ServiceLink(val wire: String, val notice: String) {
    CONNECTED("connected", "消息连接已建立"),
    CHECKING("checking", "正在核验与电脑的连接…"),
    RECONNECTING("reconnecting", "正在恢复与电脑的连接…"),
    BLOCKED("blocked", "当前网络受限，恢复后将自动重试"),
}

internal object BackgroundMonitor {
    private val main = Handler(Looper.getMainLooper())
    private val work = CodexWork()
    private val claude = ClaudeWork()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private val postedEvents = linkedSetOf<String>()
    private var origin: String? = null
    private var visibleThread: String? = null
    private var visibleProvider = "codex"
    private val keepAlive = KeepAliveStartState()
    @Volatile private var blockedUntilForeground = false
    @Volatile var foreground = false
        private set
    @Volatile var activityGeneration = 0L
        private set
    @Volatile var running = false
        private set
    @Volatile var connected = false
        private set
    @Volatile private var messagingService = false
    @Volatile var link = ServiceLink.RECONNECTING
        private set

    private fun preferences(context: Context) = context.getSharedPreferences("deskduo_background", Context.MODE_PRIVATE)

    fun enabled(context: Context): Boolean = preferences(context).getBoolean("enabled", false)

    // Preserve explicit off. Android may reclaim a cached app's TCP connections
    // seconds after Home, even if the app never schedules a disconnect.
    fun persistentConnection(context: Context): Boolean = preferences(context).getBoolean("persistentConnection", true)

    fun setPersistentConnection(context: Context, enabled: Boolean) {
        preferences(context).edit().putBoolean("persistentConnection", enabled).apply()
        reevaluate(context, allowStart = foreground)
    }

    @Synchronized fun reportLink(next: ServiceLink) {
        if (link == next) return
        link = next
        publish()
    }

    fun serviceConnected(): Boolean = running && link == ServiceLink.CONNECTED

    fun continuityActive(context: Context): Boolean = messagingService && !blockedUntilForeground &&
        persistentConnection(context)

    fun hasPermission(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(
            context, Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED)
        && context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    fun setEnabled(context: Context, enabled: Boolean) {
        preferences(context).edit().putBoolean("enabled", enabled).apply()
        reevaluate(context)
    }

    fun listen(listener: () -> Unit) { listeners.add(listener) }
    fun unlisten(listener: () -> Unit) { listeners.remove(listener) }

    fun publish() { main.post { listeners.forEach { it() } } }

    fun activity(context: Context, visible: Boolean) {
        if (foreground != visible) activityGeneration++
        foreground = visible
        if (visible) {
            blockedUntilForeground = false
            preferences(context).edit().remove("pausedReason").apply()
        }
        // onPause runs while the Activity still owns the user-visible transition.
        // Do not launch services later from arbitrary background polling callbacks.
        reevaluate(context, allowStart = !visible || persistentConnection(context))
    }

    // START_STICKY may recreate a service in a fresh process with no activity.
    // Re-read the encrypted pairing. No UI operation or chat write is restored.
    fun restoreMessagingService(context: Context): Long? {
        val persistent = persistentConnection(context)
        val blocked = blockedUntilForeground || pausedReason(context) != null
        if (!persistent || blocked) return null
        val saved = runCatching { SecureTokenStore(context.applicationContext).session()?.also(::requireSecurePhoneSession) }.getOrNull()
        val request = keepAlive.requestSystemRestart(persistent, saved != null, blocked) ?: return null
        session(context, saved?.origin)
        return request
    }

    fun keepAlivePromoted(service: KeepAliveService, request: Long): KeepAliveStartState.StartResult =
        keepAlive.promoted(request, service)

    fun keepAliveRunning(service: KeepAliveService, persistent: Boolean) {
        if (!keepAlive.ownsForeground(service)) return
        val wasRunning = running
        running = true
        messagingService = persistent
        if (!wasRunning) connected = false
        publish()
    }

    fun keepAliveDestroyed(service: KeepAliveService) {
        if (!keepAlive.destroyed(service)) return
        running = false
        messagingService = false
        connected = false
        publish()
        if (foreground && persistentConnection(service) && needsService(service)) {
            reevaluate(service, allowStart = true)
        }
    }

    fun connection(value: Boolean) {
        connected = value
        publish()
    }

    fun session(context: Context, newOrigin: String?) {
        val changed = synchronized(this) {
            if (origin == newOrigin) false
            else {
                origin = newOrigin
                visibleThread = null
                work.clear()
                claude.clear()
                postedEvents.clear()
                true
            }
        }
        if (changed) {
            if (newOrigin == null) stopKeepAlive(context)
            reevaluate(context, allowStart = foreground && newOrigin != null && persistentConnection(context))
        }
    }

    @Synchronized fun visibleThread(id: String?) { visibleThread = id; visibleProvider = "codex" }
    @Synchronized fun visibleConversation(provider: String, id: String?) { visibleProvider = provider; visibleThread = id }
    @Synchronized fun claudeTargets(): Set<String> = claude.targets

    fun readClaudePayload(context: Context, payload: JSONObject) {
        updateWork(context) { deliverClaude(context, claude.applyPayload(payload)) }
    }

    fun removeClaudeTargets(context: Context, ids: List<String>) {
        if (ids.isNotEmpty()) updateWork(context) { ids.forEach(claude::remove) }
    }

    @Synchronized fun revision() = work.revision

    fun readList(context: Context, rows: JSONArray, observed: Long) {
        updateWork(context) { deliver(context, work.applyList(rows, observed)) }
    }

    fun identify(context: Context, thread: JSONObject, observed: Long) {
        updateWork(context) {
            if (thread.optString("id") in work.unknown) deliver(context, work.applyThread(thread, observed))
        }
    }

    fun readStatus(context: Context, id: String, status: JSONObject?, observed: Long) {
        updateWork(context) {
            work.applyStatus(id, status, observed)
            if (status?.optString("type") in setOf("idle", "notLoaded", "systemError")) work.finishVerifiedIdle(id, observed)
        }
    }

    fun activeTurn(context: Context, id: String, turn: String, observed: Long) {
        updateWork(context) { work.observeActiveTurn(id, turn, observed) }
    }

    fun readTurns(context: Context, id: String, rows: JSONArray, observed: Long) {
        updateWork(context) { deliver(context, listOfNotNull(work.applyTurns(id, rows, observed))) }
    }

    fun readFrame(context: Context, frame: JSONObject): Boolean {
        if (frame.optString("provider") == "claude") {
            if (frame.optString("type") != "event" || frame.optString("method") != "provider/claude/conversation/changed") return false
            frame.optJSONObject("params")?.let { readClaudePayload(context, it) }
            return true
        }
        when (frame.optString("type")) {
            "event" -> if (frame.optString("method") !in notificationMethods) return false
            "server.request", "server.request.resolved", "server.request.snapshot", "sync.ready", "bridge.status" -> Unit
            else -> return false
        }
        updateWork(context) { deliver(context, work.applyFrame(frame)) }
        return true
    }

    private val notificationMethods = setOf("thread/started", "thread/status/changed", "thread/archived",
        "thread/deleted", "turn/started", "turn/completed")

    private fun deliver(context: Context, events: List<BackgroundEvent>) {
        val gateway = origin ?: return
        for (event in events) {
            if (!claim(event) || !enabled(context) || !hasPermission(context)) continue
            if (foreground && visibleProvider == "codex" && visibleThread == event.threadId && TaskNotifications.visible(context)) continue
            TaskNotifications.post(context, event, work.title(event.threadId), gateway)
        }
    }

    private fun deliverClaude(context: Context, events: List<BackgroundEvent>) {
        val gateway = origin ?: return
        for (event in events) {
            if (!claim(event, "claude") || !enabled(context) || !hasPermission(context)) continue
            if (foreground && visibleProvider == "claude" && visibleThread == event.threadId && TaskNotifications.visible(context)) continue
            TaskNotifications.post(context, event, claude.title(event.threadId), gateway, "claude")
        }
    }

    @Synchronized fun unknownThreads(): Set<String> = work.unknown
    @Synchronized fun isCurrentOrigin(value: String?): Boolean = value != null && value == origin
    @Synchronized fun settlingThreads(): Set<String> = work.settling

    private fun <T> updateWork(context: Context, update: () -> T): T {
        val (result, changed) = synchronized(this) {
            val before = Triple(counts(), work.targets, work.settling)
            val value = update()
            value to (before != Triple(counts(), work.targets, work.settling))
        }
        if (changed) reevaluate(context)
        return result
    }

    @Synchronized fun threadIds(): Set<String> = work.targets
    @Synchronized fun activeThreads(): Set<String> = work.activeThreads
    @Synchronized fun counts(): Pair<Int, Int> = (work.activeCount + claude.activeCount) to (work.approvalCount + claude.approvalCount)

    @Synchronized fun needsService(context: Context): Boolean =
        !blockedUntilForeground && origin != null && (persistentConnection(context) ||
            !foreground && enabled(context) && hasPermission(context) &&
            (work.activeCount > 0 || work.approvalCount > 0 || claude.activeCount > 0 || claude.approvalCount > 0))

    private fun claim(event: BackgroundEvent, provider: String = "codex"): Boolean {
        val key = provider + ":" + event.kind + ":" + event.threadId + ":" + event.identity
        val added = postedEvents.add(key)
        if (postedEvents.size > 256) postedEvents.remove(postedEvents.first())
        return added
    }

    fun pausedReason(context: Context): String? = preferences(context).getString("pausedReason", null)

    fun blockUntilForeground(context: Context, reason: String) {
        blockedUntilForeground = true
        preferences(context).edit().putString("pausedReason", reason).apply()
        publish()
    }

    fun keepAliveStartFailed(context: Context, request: Long, reason: String) {
        if (keepAlive.rejected(request)) blockUntilForeground(context, reason)
    }

    private fun stopKeepAlive(context: Context) {
        val app = context.applicationContext
        val stop = Runnable {
            if (keepAlive.mayStopNow()) app.stopService(Intent(app, KeepAliveService::class.java))
        }
        if (Looper.myLooper() == Looper.getMainLooper()) stop.run() else main.post(stop)
    }

    fun reevaluate(context: Context, allowStart: Boolean = false) {
        val app = context.applicationContext
        publish()
        val evaluate = Runnable {
            // startForeground still posts its service notification. POST_NOTIFICATIONS
            // controls task alerts, not whether the paired message channel may run.
            if (blockedUntilForeground || (!persistentConnection(app) && (foreground || !enabled(app) || !hasPermission(app)))) {
                stopKeepAlive(app)
                return@Runnable
            }
            // A running service owns its debounced idle shutdown; work arriving during that
            // window must be able to cancel it before Android tears down the connection.
            if (!needsService(app)) return@Runnable
            if (!allowStart || blockedUntilForeground) return@Runnable
            val needsUpgrade = running && !messagingService && persistentConnection(app)
            val request = keepAlive.requestStart(upgrade = needsUpgrade) ?: return@Runnable
            try {
                ContextCompat.startForegroundService(app, Intent(app, KeepAliveService::class.java)
                    .putExtra(KeepAliveStartState.REQUEST_EXTRA, request))
                main.postDelayed({ keepAlive.timeout(request) }, KeepAliveStartState.START_TIMEOUT_MS)
            } catch (_: IllegalStateException) {
                keepAliveStartFailed(app, request, "START_REJECTED")
            } catch (_: SecurityException) {
                keepAliveStartFailed(app, request, "PERMISSION_REQUIRED")
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) evaluate.run() else main.post(evaluate)
    }
}
