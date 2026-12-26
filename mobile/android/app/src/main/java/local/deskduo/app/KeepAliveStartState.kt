package local.deskduo.app

/** Main-thread state for Android's startForegroundService → startForeground handshake. */
internal class KeepAliveStartState {
    enum class StartResult { CONTINUE, STOP, STALE }

    private var generation = 0L
    private var startPending: Long? = null
    // A timeout releases the retry gate, but does not prove Android cancelled the old start.
    private val awaitingPromotion = mutableMapOf<Long, Boolean>()
    private var foregroundRequest: Long? = null
    private var foregroundOwner: Any? = null
    private var foregroundResult = StartResult.STALE

    fun requestStart(upgrade: Boolean = false): Long? {
        if (startPending != null || (foregroundOwner != null && !upgrade)) return null
        val request = ++generation
        startPending = request
        awaitingPromotion[request] = false
        return request
    }

    fun requestSystemRestart(persistent: Boolean, paired: Boolean, blocked: Boolean): Long? {
        if (!persistent || !paired || blocked) return null
        return requestStart()
    }

    /** False means let onStartCommand promote the service and then stop it safely. */
    fun mayStopNow(): Boolean {
        if (awaitingPromotion.isEmpty()) return true
        awaitingPromotion.replaceAll { _, _ -> true }
        return false
    }

    fun promoted(request: Long, owner: Any): StartResult {
        val stopRequested = awaitingPromotion.remove(request)
            ?: return if (foregroundRequest == request && foregroundOwner === owner) foregroundResult else StartResult.STALE
        if (request != generation) return StartResult.STALE
        val expired = startPending != request
        startPending = null
        // Android has now accepted promotion for the newest start on this service.
        awaitingPromotion.clear()
        foregroundRequest = request
        foregroundOwner = owner
        foregroundResult = if (stopRequested || expired) StartResult.STOP else StartResult.CONTINUE
        return foregroundResult
    }

    /** Returns whether the rejected start still describes the current launch attempt. */
    fun rejected(request: Long): Boolean {
        if (awaitingPromotion.remove(request) == null) return false
        if (startPending != request) return false
        startPending = null
        return true
    }

    fun timeout(request: Long) {
        if (startPending == request) startPending = null
    }

    fun ownsForeground(owner: Any): Boolean = foregroundOwner === owner

    fun destroyed(owner: Any): Boolean {
        if (!ownsForeground(owner)) return false
        foregroundOwner = null
        foregroundRequest = null
        foregroundResult = StartResult.STALE
        return true
    }

    companion object {
        const val REQUEST_EXTRA = "local.deskduo.app.keep_alive_request"
        const val START_TIMEOUT_MS = 15_000L
    }
}
