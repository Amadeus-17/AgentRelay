package local.deskduo.app

internal class LinkHeartbeat {
    enum class Action { SKIP, PING, EXPIRED }

    private var waiting = false
    private var misses = 0
    private var lastProbeAt: Long? = null

    fun isWaiting(): Boolean = waiting

    fun reset() {
        waiting = false
        lastProbeAt = null
        misses = 0
    }

    fun reply() = reset()

    fun probed(now: Long) {
        reset()
        lastProbeAt = now
        waiting = true
    }

    /** Called once per probe interval. A single late pong does not end the connection. */
    fun shouldPing(): Boolean {
        if (waiting) misses++
        waiting = true
        return misses < 2
    }

    /**
     * Adaptive heartbeat check:
     * - While the default network is blocked (e.g., Android Doze), skip pings without expiring the link.
     * - When already waiting for a reply, advance miss detection on the next check.
     * - Otherwise ping only once the link has been idle for the foreground (20s) or background (55s) cadence.
     */
    fun check(now: Long, lastFrameAt: Long?, background: Boolean, networkBlocked: Boolean = false): Action {
        if (networkBlocked) return Action.SKIP
        val cadenceMs = if (background) BACKGROUND_CADENCE_MS else FOREGROUND_CADENCE_MS
        val idle = lastFrameAt == null || now < lastFrameAt || now - lastFrameAt >= cadenceMs
        if (!waiting && !idle) return Action.SKIP
        // Actor callbacks can arrive in a burst after Doze. Count elapsed probe
        // intervals, not queued callbacks, so a pong has time to arrive.
        lastProbeAt?.let { previous ->
            val elapsed = now - previous
            if (elapsed in 0 until PROBE_INTERVAL_MS) return Action.SKIP
            if (elapsed > 2 * PROBE_INTERVAL_MS) reset()
        }
        lastProbeAt = now
        return if (shouldPing()) Action.PING else Action.EXPIRED
    }

    companion object {
        const val PROBE_INTERVAL_MS = 15_000L
        const val FOREGROUND_CADENCE_MS = 20_000L
        const val BACKGROUND_CADENCE_MS = 55_000L
    }
}
