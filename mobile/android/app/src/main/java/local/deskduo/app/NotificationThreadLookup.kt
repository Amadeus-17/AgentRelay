package local.deskduo.app

import android.content.Context
import android.os.SystemClock
import okhttp3.WebSocket
import org.json.JSONObject
import java.util.UUID

/** Global status and approval frames may contain only a thread ID. Look up its actual source before notifying. */
internal class NotificationThreadLookup {
    private data class Lookup(val threadId: String, val started: Long, val revision: Long)
    private val pending = mutableMapOf<String, Lookup>()
    private val lastAttempt = mutableMapOf<String, Long>()

    fun clear() { pending.clear(); lastAttempt.clear() }

    fun receive(context: Context, message: JSONObject): Boolean {
        if (message.optString("type") !in setOf("rpc.result", "rpc.error")) return false
        val (threadId, _, revision) = pending.remove(message.optString("id")) ?: return false
        val result = message.optJSONObject("result")
        if (result?.optBoolean("suppressNotification") == true) BackgroundMonitor.markMuted(threadId)
        val row = result?.optJSONObject("thread")
        if (row != null && row.optString("id") == threadId) BackgroundMonitor.identify(context, row, revision)
        return true
    }

    fun request(socket: WebSocket) {
        val now = SystemClock.elapsedRealtime()
        pending.entries.removeAll { now - it.value.started > 15_000 }
        lastAttempt.entries.removeAll { now - it.value > 15_000 }
        for (threadId in BackgroundMonitor.unknownThreads()) {
            if (pending.size >= 12) break
            if (threadId in lastAttempt) continue
            val id = "background-source-" + UUID.randomUUID()
            val params = JSONObject().put("threadId", threadId).put("includeTurns", false)
            val read = JSONObject().put("type", "rpc").put("method", "thread/read").put("params", params).put("id", id)
            val revision = BackgroundMonitor.revision()
            if (socket.send(read.toString())) {
                pending[id] = Lookup(threadId, now, revision)
                lastAttempt[threadId] = now
            }
        }
    }
}
