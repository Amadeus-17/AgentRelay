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

internal object BackgroundMonitor {
    private val main = Handler(Looper.getMainLooper())
    private val work = CodexWork()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private val postedEvents = linkedSetOf<String>()
    private var origin: String? = null
    private var visibleThread: String? = null
    private var startPending = false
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
        if (!enabled) context.stopService(Intent(context, KeepAliveService::class.java))
        reevaluate(context)
    }

    fun listen(listener: () -> Unit) { listeners.add(listener) }
    fun unlisten(listener: () -> Unit) { listeners.remove(listener) }

    fun publish() { main.post { listeners.forEach { it() } } }

    fun activity(context: Context, visible: Boolean) {
        foreground = visible
        reevaluate(context)
    }

    fun running(value: Boolean, online: Boolean = false) {
        synchronized(this) {
            running = value
            connected = online
            startPending = false
        }
        publish()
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
                postedEvents.clear()
                true
            }
        }
        if (changed) {
            context.stopService(Intent(context, KeepAliveService::class.java))
            reevaluate(context)
        }
    }

    @Synchronized fun visibleThread(id: String?) { visibleThread = id }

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
            if (foreground && visibleThread == event.threadId && TaskNotifications.visible(context)) continue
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
    @Synchronized fun counts(): Pair<Int, Int> = work.activeCount to work.approvalCount

    @Synchronized fun needsService(context: Context): Boolean =
        origin != null && (work.activeCount > 0 || work.approvalCount > 0) && enabled(context) && hasPermission(context)

    private fun claim(event: BackgroundEvent): Boolean {
        val key = event.kind + ":" + event.threadId + ":" + event.identity
        val added = postedEvents.add(key)
        if (postedEvents.size > 256) postedEvents.remove(postedEvents.first())
        return added
    }

    fun reevaluate(context: Context) {
        val app = context.applicationContext
        publish()
        main.post {
            if (!enabled(app) || !hasPermission(app)) {
                app.stopService(Intent(app, KeepAliveService::class.java))
                return@post
            }
            val start = synchronized(this) {
                if (!foreground || running || startPending || !needsService(app)) false
                else { startPending = true; true }
            }
            if (start) {
                try {
                    ContextCompat.startForegroundService(app, Intent(app, KeepAliveService::class.java))
                } catch (_: IllegalStateException) {
                    synchronized(this) { startPending = false }
                } catch (_: SecurityException) {
                    synchronized(this) { startPending = false }
                }
            }
        }
    }
}
