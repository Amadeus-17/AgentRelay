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

internal fun recentNotificationSince(cursor: Long?): Long =
    cursor?.let { (it - 5000L).coerceAtLeast(0L) } ?: 0L

internal fun reconcileNotificationCursor(
    cursor: Long?, serverNow: Long, seedOnly: Boolean, deliver: () -> Long,
): Long = if (seedOnly) serverNow else maxOf(cursor ?: 0L, serverNow, deliver())

internal fun claimNotification(keys: JSONArray, key: String): Boolean {
    for (i in 0 until keys.length()) if (keys.optString(i) == key) return false
    if (keys.length() >= 256) keys.remove(0)
    keys.put(key)
    return true
}

internal fun recordServerDismissal(dismissedAt: MutableMap<String, Long>, key: String, serverAt: Long) {
    // Only record authoritative server timestamps; local UI dismissals (at <= 0) must not
    // store phone local clock values that could outpace PC clock and swallow the next completion.
    if (serverAt <= 0L) return
    val prev = dismissedAt[key] ?: 0L
    if (serverAt > prev) dismissedAt[key] = serverAt
    if (dismissedAt.size > 512) dismissedAt.remove(dismissedAt.keys.first())
}

internal const val SERVER_RUN_PLACEHOLDER = "server-hydrated"

internal fun reconcileProviderRuns(
    runs: MutableMap<String, String>,
    observedAt: MutableMap<String, Long>,
    serverKeys: Set<String>,
    fetchStartedAt: Long,
): Boolean {
    var changed = false
    val iterator = runs.entries.iterator()
    while (iterator.hasNext()) {
        val key = iterator.next().key
        if (key !in serverKeys && (observedAt[key] ?: 0L) < fetchStartedAt) {
            iterator.remove()
            observedAt.remove(key)
            changed = true
        }
    }
    for (key in serverKeys) {
        if (runs.putIfAbsent(key, SERVER_RUN_PLACEHOLDER) == null) changed = true
    }
    return changed
}

internal fun isDismissedItem(dismissedAt: Map<String, Long>, key: String, itemAt: Long): Boolean {
    val dismissedTime = dismissedAt[key] ?: return false
    return itemAt in 0L..dismissedTime
}

internal fun deliverSingle(
    gateway: String, item: JSONObject, muted: (String) -> Boolean, claim: (String) -> Boolean,
    watching: (String, String) -> Boolean, approvalMuted: (String) -> Boolean = muted,
    post: (BackgroundEvent, String, String) -> Unit,
): Long {
    val provider = item.opt("provider") as? String ?: return 0L
    val id = item.opt("conversationId") as? String ?: return 0L
    if (!NotificationConversation(gateway, provider, id).isValid()) return 0L
    val revision = item.opt("revision") as? String ?: return 0L
    val title = item.opt("title") as? String ?: return 0L
    val kind = item.opt("kind") as? String ?: return 0L
    val at = item.optLong("at", -1)
    if (revision.isBlank() || title.isBlank() || at < 0 || kind !in setOf("completed", "failed", "stopped", "approval")) return 0L
    val event = BackgroundEvent(kind, revision, id)
    val key = if (provider == "codex") event.notificationKey() else notificationKey(provider, id, revision)
    val isCodexMuted = provider == "codex" && (if (kind == "approval") approvalMuted(id) else muted(id))
    if (!mutedNotification(item) && !isCodexMuted &&
        claim(key) && !watching(provider, id)) {
        post(event, title, provider)
    }
    return at
}

internal object BackgroundMonitor {
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private var serverActiveCount = 0

    @Synchronized fun updateServerActiveCount(count: Int) {
        if (count >= 0) serverActiveCount = count
    }

    @Synchronized fun hasActiveWork() = maxOf(counts().first, serverActiveCount) > 0
    private val work = CodexWork()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private val dismissedAt = mutableMapOf<String, Long>()
    private var visibleProvider: String? = null
    private var origin: String? = null
    private var visibleThread: String? = null
    private val keepAliveState = KeepAliveStartState()
    @Volatile var foreground = false
        private set
    @Volatile var running = false
        private set
    @Volatile var connected = false
        private set

    private fun preferences(context: Context) = context.getSharedPreferences("deskduo_background", Context.MODE_PRIVATE)

    fun enabled(context: Context): Boolean = preferences(context).getBoolean("enabled", false)

    fun hasPermission(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(
            context, Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED)
        && context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    fun setEnabled(context: Context, enabled: Boolean) {
        preferences(context).edit().putBoolean("enabled", enabled).apply()
        if (!enabled) stopServiceSafely(context.applicationContext)
        reevaluate(context)
    }

    fun listen(listener: () -> Unit) { listeners.add(listener) }
    fun unlisten(listener: () -> Unit) { listeners.remove(listener) }

    fun publish() { main.post { listeners.forEach { it() } } }

    fun activity(context: Context, visible: Boolean) {
        val toDismiss = synchronized(this) {
            foreground = visible
            if (visible && visibleProvider != null && visibleThread != null) visibleProvider!! to visibleThread!! else null
        }
        if (toDismiss != null) dismissConversation(context, toDismiss.first, toDismiss.second)
        reevaluate(context)
    }

    fun running(value: Boolean, online: Boolean = false) {
        synchronized(this) {
            running = value
            connected = online
        }
        publish()
    }

    internal fun restoreKeepAliveRequest(context: Context): Long? = synchronized(this) {
        keepAliveState.requestSystemRestart(
            persistent = enabled(context),
            paired = origin != null,
            blocked = !hasPermission(context),
        )
    }

    internal fun keepAlivePromoted(owner: Any, request: Long): KeepAliveStartState.StartResult = synchronized(this) {
        keepAliveState.promoted(request, owner)
    }

    internal fun keepAliveStartFailed(request: Long) {
        synchronized(this) {
            keepAliveState.rejected(request)
            running = false
            connected = false
        }
        publish()
    }

    internal fun keepAliveDestroyed(owner: Any) {
        synchronized(this) {
            keepAliveState.destroyed(owner)
            running = false
            connected = false
        }
        publish()
    }

    private fun stopServiceSafely(app: Context) {
        val mayStop = synchronized(this) { keepAliveState.mayStopNow() }
        if (mayStop) app.stopService(Intent(app, KeepAliveService::class.java))
    }

    fun connection(value: Boolean) {
        connected = value
        publish()
    }

    fun session(context: Context, newOrigin: String?) {
        val changed = synchronized(this) {
            if (origin == newOrigin) false
            else {
                val switchingGateway = origin != null && origin != newOrigin
                origin = newOrigin
                if (switchingGateway || newOrigin == null) {
                    visibleProvider = null
                    visibleThread = null
                }
                providerRuns.clear()
                providerRunObservedAt.clear()
                dismissedAt.clear()
                serverActiveCount = 0
                work.clear()
                connected = false
                migrateNotifications(context)
                true
            }
        }
        if (changed) {
            reevaluate(context)
        }
    }

    // START_STICKY may recreate the process before any Activity or plugin exists.
    @Synchronized fun restoreOrigin(saved: String?) {
        if (origin == null && !saved.isNullOrBlank()) origin = saved
    }

    fun visibleThread(context: Context, provider: String?, id: String?, gatewayOrigin: String? = null) {
        synchronized(this) {
            if (origin == null && !gatewayOrigin.isNullOrBlank()) origin = gatewayOrigin
            visibleProvider = provider
            visibleThread = id
        }
        // JS only passes a non-null threadId when the conversation is actively on screen.
        // Dismiss immediately without waiting for Activity onResume ordering on cold launch.
        if (provider != null && id != null) {
            dismissConversation(context, provider, id, gatewayOverride = gatewayOrigin)
        }
    }

    @Synchronized fun dismissConversation(
        context: Context,
        provider: String,
        conversationId: String,
        at: Long = 0L,
        gatewayOverride: String? = null,
    ) {
        if (!NotificationConversation("", provider, conversationId).isValid()) return
        val gateway = gatewayOverride ?: origin ?: return
        if (gateway == origin) recordServerDismissal(dismissedAt, "$provider:$conversationId", at)
        TaskNotifications.dismiss(context, gateway, provider, conversationId, at)
    }

    private fun watching(context: Context, provider: String, id: String) =
        foreground && visibleProvider == provider && visibleThread == id && TaskNotifications.visible(context)

    @Synchronized fun revision() = work.revision

    @Synchronized fun markMuted(id: String) = work.markMuted(id)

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

    private val providerRuns = mutableMapOf<String, String>()
    private val providerRunObservedAt = mutableMapOf<String, Long>()

    @Synchronized fun syncServerProviderRuns(keys: Set<String>, fetchStartedAt: Long): Boolean =
        reconcileProviderRuns(providerRuns, providerRunObservedAt, keys, fetchStartedAt)

    fun readProviderFrame(context: Context, frame: JSONObject): Boolean {
        if (frame.optString("type") != "event") return false
        val provider = when (frame.optString("method")) {
            "provider/antigravity/conversation/changed" -> "antigravity"
            "provider/chatgpt/conversation/changed" -> "chatgpt"
            "provider/claude/conversation/changed" -> "claude"
            else -> return false
        }
        val p = frame.optJSONObject("params") ?: return false
        val id = p.optString("conversationId")
        if (!id.matches(if (provider == "chatgpt") chatGptId else antigravityId)) return false
        val key = "$provider:$id"
        updateWork(context) {
            val gateway = origin ?: return@updateWork
            val status = p.optString("status")
            if (status == "running" || status == "waiting") {
                providerRuns.getOrPut(key) {
                    p.optString("startedAt").ifBlank { p.optString("revision").ifBlank { System.nanoTime().toString() } }
                }
                providerRunObservedAt[key] = System.nanoTime() / 1_000_000L
                return@updateWork
            }
            val completion = p.optJSONObject("completion")
            if (provider == "antigravity" && completion == null) {
                if (status in setOf("idle", "failed")) {
                    providerRuns.remove(key)
                    providerRunObservedAt.remove(key)
                }
                return@updateWork
            }
            if (status !in setOf("idle", "failed") && completion == null) return@updateWork
            val previousIdKey = "$provider:" + p.optString("previousId")
            val previous = providerRuns.remove(key) ?: providerRuns.remove(previousIdKey)
            providerRunObservedAt.remove(key)
            providerRunObservedAt.remove(previousIdKey)
            val revision = completion?.optString("revision")?.takeIf { it.isNotBlank() }
                ?: previous?.takeIf { it != SERVER_RUN_PLACEHOLDER }
                ?: return@updateWork
            if (!enabled(context) || !hasPermission(context) || mutedNotification(p) || frame.optBoolean("suppressNotification")) return@updateWork
            if (!claim(context, notificationKey(provider, id, revision)) || watching(context, provider, id)) return@updateWork
            val name = p.optString("title").ifBlank { "会话 " + id.take(8) }
            val rawStatus = completion?.optString("status")?.takeIf { it.isNotBlank() }
                ?: completion?.optString("outcome")?.takeIf { it.isNotBlank() }
                ?: "completed"
            val kind = when (rawStatus) {
                "finished", "completed" -> "completed"
                "cancelled", "stopped" -> "stopped"
                "failed" -> "failed"
                else -> "completed"
            }
            val parentId = p.optString("parentId").takeIf { it.isNotBlank() }
            TaskNotifications.post(context, BackgroundEvent(kind, revision, id), name, gateway, provider, parentId)
        }
        return true
    }

    fun readFrame(context: Context, frame: JSONObject): Boolean {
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
            val isMuted = if (event.kind == "approval") work.approvalMuted(event.threadId) else work.muted(event.threadId)
            if (isMuted || !enabled(context) || !hasPermission(context)) continue
            if (!claim(context, event.notificationKey()) || watching(context, "codex", event.threadId)) continue
            TaskNotifications.post(context, event, work.title(event.threadId), gateway)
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
    @Synchronized fun counts(): Pair<Int, Int> = (work.activeCount + providerRuns.size) to work.approvalCount

    @Synchronized fun needsService(context: Context): Boolean =
        origin != null && enabled(context) && hasPermission(context)

    private fun migrateNotifications(context: Context) {
        val prefs = preferences(context)
        val old = prefs.getString("notification_origin", null) ?: return
        val edit = prefs.edit()
        if (prefs.contains("posted_events")) edit.putString("posted_events:$old", prefs.getString("posted_events", null))
        if (prefs.contains("last_notification_at")) edit.putLong("last_notification_at:$old", prefs.getLong("last_notification_at", 0))
        edit.remove("notification_origin").remove("posted_events").remove("last_notification_at").apply()
    }

    @Synchronized fun forget(context: Context, gateway: String) {
        migrateNotifications(context)
        preferences(context).edit().remove("posted_events:$gateway").remove("last_notification_at:$gateway").apply()
        TaskNotifications.forget(context, gateway)
    }

    // All callers hold the monitor, including WebSocket and HTTP delivery.
    private fun claim(context: Context, key: String): Boolean {
        migrateNotifications(context)
        val prefs = preferences(context)
        val keys = JSONArray(prefs.getString("posted_events:$origin", "[]") ?: "[]")
        if (!claimNotification(keys, key)) return false
        prefs.edit().putString("posted_events:$origin", keys.toString()).apply()
        return true
    }

    @Synchronized fun notificationCursor(context: Context): Long? {
        migrateNotifications(context)
        val prefs = preferences(context)
        return if (prefs.contains("last_notification_at:$origin")) prefs.getLong("last_notification_at:$origin", 0L) else null
    }

    @Synchronized fun deliverSingle(context: Context, item: JSONObject) {
        val gateway = origin ?: return
        if (!enabled(context) || !hasPermission(context)) return
        // Never advance the HTTP catch-up cursor from a single live push so older missed items
        // from a disconnect gap are still retrieved on the next /api/notifications/recent sync.
        deliverItems(context, JSONArray().put(item), gateway)
    }

    @Synchronized fun deliverRecent(context: Context, items: JSONArray, serverNow: Long, seedOnly: Boolean, dismissed: JSONArray? = null) {
        val gateway = origin ?: return
        if (dismissed != null) {
            for (i in 0 until dismissed.length()) {
                val entry = dismissed.optJSONObject(i) ?: continue
                val provider = entry.optString("provider")
                val id = entry.optString("conversationId")
                val at = entry.optLong("at", 0L)
                if (provider.isNotBlank() && id.isNotBlank()) dismissConversation(context, provider, id, at)
            }
        }
        if (!enabled(context) || !hasPermission(context)) return
        val cursor = notificationCursor(context)
        if (seedOnly && cursor != null) return
        val latest = reconcileNotificationCursor(cursor, serverNow, seedOnly) {
            deliverItems(context, items, gateway)
        }
        if (latest > 0L) preferences(context).edit().putLong("last_notification_at:$origin", latest).apply()
    }

    private fun deliverItems(context: Context, items: JSONArray, gateway: String): Long {
        var latest = 0L
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            val provider = item.optString("provider")
            val id = item.optString("conversationId")
            val itemAt = item.optLong("at", -1L)
            if (isDismissedItem(dismissedAt, "$provider:$id", itemAt)) {
                latest = maxOf(latest, itemAt)
                continue
            }
            val parentId = item.optString("parentId").takeIf { it.isNotBlank() }
            val at = deliverSingle(gateway, item, work::muted, { claim(context, it) },
                { p, cid -> watching(context, p, cid) }, work::approvalMuted) { event, title, p ->
                TaskNotifications.post(context, event, title, gateway, p, parentId, itemAt)
            }
            latest = maxOf(latest, at)
        }
        return latest
    }

    fun reevaluate(context: Context) {
        val app = context.applicationContext
        publish()
        main.post {
            if (!needsService(app)) {
                stopServiceSafely(app)
                return@post
            }
            val request = synchronized(this) {
                if (running || !needsService(app)) null
                else keepAliveState.requestStart()
            }
            if (request != null) {
                try {
                    val intent = Intent(app, KeepAliveService::class.java)
                        .putExtra(KeepAliveStartState.REQUEST_EXTRA, request)
                    ContextCompat.startForegroundService(app, intent)
                    main.postDelayed({
                        synchronized(this) { keepAliveState.timeout(request) }
                    }, KeepAliveStartState.START_TIMEOUT_MS)
                } catch (_: IllegalStateException) {
                    synchronized(this) { keepAliveState.rejected(request) }
                } catch (_: SecurityException) {
                    synchronized(this) { keepAliveState.rejected(request) }
                }
            }
        }
    }
}
