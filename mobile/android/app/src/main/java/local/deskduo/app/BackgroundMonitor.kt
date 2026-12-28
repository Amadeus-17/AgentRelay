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

internal sealed class BackgroundAlertAction {
    data class PostRaw(
        val gateway: String,
        val provider: String,
        val event: BackgroundEvent,
        val title: String,
        val slotTag: String,
        val onlyAlertOnce: Boolean,
    ) : BackgroundAlertAction()

    data class PostButlerWatch(
        val gateway: String,
        val notification: ButlerWatchNotification,
        val slotTag: String,
        val onlyAlertOnce: Boolean,
    ) : BackgroundAlertAction()

    data class CancelSlot(
        val gateway: String,
        val provider: String,
        val threadId: String,
        val slotTag: String,
    ) : BackgroundAlertAction()
}

/**
 * Pure-Kotlin coordinator backing BackgroundMonitor so single-buzz suppression,
 * expired-watch fallthrough, 60s coalesce, mute slot cancellation, and session cleanup
 * are unit-testable on the JVM without mocked Android Looper/Context internals.
 */
internal class BackgroundAlertCoordinator(
    val work: CodexWork = CodexWork(),
    val claude: ClaudeWork = ClaudeWork(),
    val butlerWatch: ButlerWatchWork = ButlerWatchWork(),
    val alertCoalescer: NotificationAlertCoalescer = NotificationAlertCoalescer(),
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val postedEvents = linkedSetOf<String>()
    var origin: String? = null
        private set

    fun switchSession(newOrigin: String?): Pair<Boolean, List<BackgroundAlertAction.CancelSlot>> {
        if (origin == newOrigin) return false to emptyList()
        val previousOrigin = origin
        val cancellations = if (previousOrigin != null) {
            butlerWatch.trackedSlots().map { slot ->
                val tag = taskSlotTag(previousOrigin, slot.provider, slot.threadId)
                alertCoalescer.resetSlot(tag)
                BackgroundAlertAction.CancelSlot(previousOrigin, slot.provider, slot.threadId, tag)
            }
        } else {
            emptyList()
        }
        origin = newOrigin
        work.clear()
        claude.clear()
        butlerWatch.clear()
        postedEvents.clear()
        alertCoalescer.clear()
        return true to cancellations
    }

    fun hasActiveMonitorWork(now: Long = clock()): Boolean =
        work.activeCount > 0 ||
            work.approvalCount > 0 ||
            claude.activeCount > 0 ||
            claude.approvalCount > 0 ||
            butlerWatch.hasActiveWatches(now)

    fun shouldSuppressRaw(provider: String, threadId: String, eventKind: String, now: Long = clock()): Boolean =
        butlerWatch.isMuted(provider, threadId, now) ||
            butlerWatch.covers(provider, threadId, eventKind, now)

    fun planRawDelivery(
        provider: String,
        events: List<BackgroundEvent>,
        notificationsAllowed: Boolean,
        isThreadVisible: (String, String) -> Boolean,
        now: Long = clock(),
    ): List<BackgroundAlertAction.PostRaw> {
        val gateway = origin ?: return emptyList()
        val out = mutableListOf<BackgroundAlertAction.PostRaw>()
        for (event in events) {
            if (!claimRaw(event, provider) || !notificationsAllowed) continue
            if (shouldSuppressRaw(provider, event.threadId, event.kind, now)) continue
            if (isThreadVisible(provider, event.threadId)) continue
            val slotTag = taskSlotTag(gateway, provider, event.threadId)
            val onlyAlertOnce = alertCoalescer.shouldAlertOnlyOnce(slotTag, now)
            val title = if (provider == "claude") claude.title(event.threadId) else work.title(event.threadId)
            out.add(BackgroundAlertAction.PostRaw(gateway, provider, event, title, slotTag, onlyAlertOnce))
        }
        return out
    }

    fun handleButlerWatchFrame(
        frame: JSONObject,
        notificationsAllowed: Boolean,
        isThreadVisible: (String, String) -> Boolean,
        now: Long = clock(),
    ): Pair<Boolean, List<BackgroundAlertAction>> {
        val gateway = origin ?: return false to emptyList()
        return when (frame.optString("type")) {
            "butler.watch.snapshot" -> {
                val notifications = butlerWatch.applySnapshot(frame, now)
                val actions = buildButlerWatchPosts(gateway, notifications, notificationsAllowed, isThreadVisible, now)
                true to actions
            }
            "butler.watch.event" -> {
                val notification = butlerWatch.handleWatchEvent(frame, now)
                val actions = if (notification != null) {
                    buildButlerWatchPosts(gateway, listOf(notification), notificationsAllowed, isThreadVisible, now)
                } else {
                    emptyList()
                }
                true to actions
            }
            "butler.watch.muted" -> {
                val result = butlerWatch.applyMuted(frame, now)
                val actions = if (result != null && result.shouldCancelSlot) {
                    val slotTag = taskSlotTag(gateway, result.provider, result.threadId)
                    alertCoalescer.resetSlot(slotTag)
                    listOf(BackgroundAlertAction.CancelSlot(gateway, result.provider, result.threadId, slotTag))
                } else {
                    emptyList()
                }
                true to actions
            }
            else -> false to emptyList()
        }
    }

    private fun buildButlerWatchPosts(
        gateway: String,
        notifications: List<ButlerWatchNotification>,
        notificationsAllowed: Boolean,
        isThreadVisible: (String, String) -> Boolean,
        now: Long,
    ): List<BackgroundAlertAction.PostButlerWatch> {
        if (!notificationsAllowed) return emptyList()
        val out = mutableListOf<BackgroundAlertAction.PostButlerWatch>()
        for (notif in notifications) {
            if (isThreadVisible(notif.provider, notif.threadId)) continue
            val slotTag = taskSlotTag(gateway, notif.provider, notif.threadId)
            val onlyAlertOnce = alertCoalescer.shouldAlertOnlyOnce(slotTag, now)
            out.add(BackgroundAlertAction.PostButlerWatch(gateway, notif, slotTag, onlyAlertOnce))
        }
        return out
    }

    private fun claimRaw(event: BackgroundEvent, provider: String = "codex"): Boolean {
        val key = provider + ":" + event.kind + ":" + event.threadId + ":" + event.identity
        val added = postedEvents.add(key)
        if (postedEvents.size > 256) postedEvents.remove(postedEvents.first())
        return added
    }
}

internal object BackgroundMonitor {
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private val work = CodexWork()
    private val claude = ClaudeWork()
    private val butlerWatch = ButlerWatchWork()
    private val coordinator = BackgroundAlertCoordinator(
        work = work,
        claude = claude,
        butlerWatch = butlerWatch,
        alertCoalescer = TaskNotifications.alertCoalescer,
    )
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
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
        val (changed, cancellations) = synchronized(this) {
            val result = coordinator.switchSession(newOrigin)
            if (result.first) visibleThread = null
            result
        }
        if (changed) {
            for (cancel in cancellations) {
                TaskNotifications.cancelTaskSlot(context, cancel.gateway, cancel.provider, cancel.threadId)
            }
            TaskNotifications.clearAlertCoalescer()
            if (newOrigin == null) stopKeepAlive(context)
            reevaluate(context, allowStart = foreground && newOrigin != null && persistentConnection(context))
        }
    }

    @Synchronized fun visibleThread(id: String?) { visibleThread = id; visibleProvider = "codex" }
    @Synchronized fun visibleConversation(provider: String, id: String?) { visibleProvider = provider; visibleThread = id }
    @Synchronized fun claudeTargets(): Set<String> = claude.targets
    @Synchronized fun hasActiveButlerWatches(): Boolean = butlerWatch.hasActiveWatches()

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

    fun readButlerWatchFrame(context: Context, frame: JSONObject): Boolean {
        val notificationsAllowed = enabled(context) && hasPermission(context)
        val (handled, actions) = updateWork(context) {
            coordinator.handleButlerWatchFrame(
                frame = frame,
                notificationsAllowed = notificationsAllowed,
                isThreadVisible = { provider, threadId -> isThreadVisible(context, provider, threadId) },
            )
        }
        for (action in actions) {
            when (action) {
                is BackgroundAlertAction.PostButlerWatch ->
                    TaskNotifications.notifyButlerWatch(
                        context,
                        action.gateway,
                        action.notification,
                        onlyAlertOnceOverride = action.onlyAlertOnce,
                    )
                is BackgroundAlertAction.CancelSlot ->
                    TaskNotifications.cancelTaskSlot(context, action.gateway, action.provider, action.threadId)
                is BackgroundAlertAction.PostRaw ->
                    TaskNotifications.post(
                        context,
                        action.event,
                        action.title,
                        action.gateway,
                        action.provider,
                        onlyAlertOnceOverride = action.onlyAlertOnce,
                    )
            }
        }
        return handled
    }

    fun readFrame(context: Context, frame: JSONObject): Boolean {
        val type = frame.optString("type")
        if (type == "butler.watch.event" || type == "butler.watch.snapshot" || type == "butler.watch.muted") {
            return readButlerWatchFrame(context, frame)
        }
        if (frame.optString("provider") == "claude") {
            if (type != "event" || frame.optString("method") != "provider/claude/conversation/changed") return false
            frame.optJSONObject("params")?.let { readClaudePayload(context, it) }
            return true
        }
        when (type) {
            "event" -> if (frame.optString("method") !in notificationMethods) return false
            "server.request", "server.request.resolved", "server.request.snapshot", "sync.ready", "bridge.status" -> Unit
            else -> return false
        }
        updateWork(context) { deliver(context, work.applyFrame(frame)) }
        return true
    }

    private val notificationMethods = setOf("thread/started", "thread/status/changed", "thread/archived",
        "thread/deleted", "turn/started", "turn/completed")

    private fun isThreadVisible(context: Context, provider: String, threadId: String): Boolean =
        foreground && visibleProvider == provider && visibleThread == threadId && TaskNotifications.visible(context)

    private fun deliver(context: Context, events: List<BackgroundEvent>) {
        val actions = coordinator.planRawDelivery(
            provider = "codex",
            events = events,
            notificationsAllowed = enabled(context) && hasPermission(context),
            isThreadVisible = { provider, threadId -> isThreadVisible(context, provider, threadId) },
        )
        for (action in actions) {
            TaskNotifications.post(
                context,
                action.event,
                action.title,
                action.gateway,
                onlyAlertOnceOverride = action.onlyAlertOnce,
            )
        }
    }

    private fun deliverClaude(context: Context, events: List<BackgroundEvent>) {
        val actions = coordinator.planRawDelivery(
            provider = "claude",
            events = events,
            notificationsAllowed = enabled(context) && hasPermission(context),
            isThreadVisible = { provider, threadId -> isThreadVisible(context, provider, threadId) },
        )
        for (action in actions) {
            TaskNotifications.post(
                context,
                action.event,
                action.title,
                action.gateway,
                "claude",
                onlyAlertOnceOverride = action.onlyAlertOnce,
            )
        }
    }

    @Synchronized fun unknownThreads(): Set<String> = work.unknown
    @Synchronized fun isCurrentOrigin(value: String?): Boolean = value != null && value == coordinator.origin
    @Synchronized fun settlingThreads(): Set<String> = work.settling

    private fun <T> updateWork(context: Context, update: () -> T): T {
        val (result, changed) = synchronized(this) {
            val before = listOf(counts(), work.targets, work.settling, butlerWatch.hasActiveWatches())
            val value = update()
            val after = listOf(counts(), work.targets, work.settling, butlerWatch.hasActiveWatches())
            value to (before != after)
        }
        if (changed) reevaluate(context)
        return result
    }

    @Synchronized fun threadIds(): Set<String> = work.targets
    @Synchronized fun activeThreads(): Set<String> = work.activeThreads
    @Synchronized fun counts(): Pair<Int, Int> = (work.activeCount + claude.activeCount) to (work.approvalCount + claude.approvalCount)

    @Synchronized fun needsService(context: Context): Boolean =
        !blockedUntilForeground && coordinator.origin != null && (persistentConnection(context) ||
            !foreground && enabled(context) && hasPermission(context) &&
            coordinator.hasActiveMonitorWork())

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
