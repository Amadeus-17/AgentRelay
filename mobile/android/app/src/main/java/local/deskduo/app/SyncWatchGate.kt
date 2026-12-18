package local.deskduo.app

import org.json.JSONObject
import java.util.ArrayDeque

/** sync.ready has no request id. Pair acknowledgements with sends in wire order. */
internal class SyncWatchGate {
    private val backgroundRequests = ArrayDeque<Boolean>()
    private val pendingReceipts = linkedSetOf<String>()
    private var unsolicitedSyncReady = 0
    @Volatile var needsForegroundSync = false
        private set

    @Synchronized fun park() {
        // A pre-pause foreground sync.ready must not complete the new foreground sync.
        if (!needsForegroundSync) {
            val outstanding = backgroundRequests.size
            backgroundRequests.clear()
            repeat(outstanding) { backgroundRequests.addLast(true) }
        }
        needsForegroundSync = true
    }

    @Synchronized fun parkPendingSync() {
        if (backgroundRequests.isNotEmpty()) park()
    }

    @Synchronized fun send(background: Boolean, perform: () -> Boolean): Boolean {
        if (backgroundRequests.size >= 16 || !perform()) return false
        // A second foreground resume supersedes a timed-out sync on the same
        // socket. Its predecessor still owes one ordered acknowledgement.
        if (!background) parkPendingSync()
        backgroundRequests.addLast(background)
        if (!background) needsForegroundSync = false
        return true
    }

    /**
     * When the gateway emits FRAME_TOO_LARGE, it may also send an unsolicited sync.ready
     * without a corresponding client sync.resume. Track it so backgroundRequests stays aligned.
     */
    @Synchronized fun expectUnsolicitedSyncReady() {
        if (unsolicitedSyncReady < 16) unsolicitedSyncReady++
    }

    @Synchronized fun backgroundReply(): Boolean {
        if (unsolicitedSyncReady > 0) {
            unsolicitedSyncReady--
            return false
        }
        return backgroundRequests.pollFirst() == true
    }

    @Synchronized fun holdJournal(): Boolean = needsForegroundSync || backgroundRequests.peekFirst() == true

    @Synchronized fun sent(frame: JSONObject) {
        val key = when (frame.optString("type")) {
            "rpc" -> "rpc:" + frame.optString("id")
            "server.request.respond" -> "approval:" + frame.optString("requestId")
            else -> return
        }
        pendingReceipts.add(key)
        if (pendingReceipts.size > 1024) pendingReceipts.remove(pendingReceipts.first())
    }

    @Synchronized fun consumeReceipt(frame: JSONObject): Boolean = when (frame.optString("type")) {
        "rpc.result", "rpc.error" -> pendingReceipts.remove("rpc:" + frame.optString("id"))
        "server.request.resolved", "server.request.failed" -> pendingReceipts.remove("approval:" + frame.optString("requestId"))
        "event" -> frame.optString("method") in PROVIDER_OPERATION_RECEIPT_METHODS
        else -> false
    }

    // Discard acknowledgements for a closed transport but retain the missed-journal requirement.
    @Synchronized fun clear() {
        backgroundRequests.clear()
        pendingReceipts.clear()
        unsolicitedSyncReady = 0
    }

    @Synchronized fun resetPairing() {
        clear()
        needsForegroundSync = false
    }

    companion object {
        const val ANTIGRAVITY_OPERATION_CHANGED = "provider/antigravity/operation/changed"
        const val ANTIGRAVITY_CONTROL_OPERATION_CHANGED = "provider/antigravity/control/operation/changed"
        const val CLAUDE_OPERATION_CHANGED = "provider/claude/operation/changed"

        private val PROVIDER_OPERATION_RECEIPT_METHODS = setOf(
            ANTIGRAVITY_OPERATION_CHANGED,
            ANTIGRAVITY_CONTROL_OPERATION_CHANGED,
            CLAUDE_OPERATION_CHANGED,
        )
    }
}
