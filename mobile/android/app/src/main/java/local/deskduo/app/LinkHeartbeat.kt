package local.deskduo.app

/** All times are elapsedRealtime. Only the socket owner advances this clock. */
internal class LinkHeartbeat {
    enum class Action { SKIP, PING, EXPIRED }

    private var probes = 0
    private var lastProbeAt: Long? = null
    private var entryAt: Long? = null
    fun isWaiting() = probes > 0
    fun isConfirming() = probes >= 2

    fun reset() {
        probes = 0
        lastProbeAt = null
        entryAt = null
    }

    fun backgroundEntered(now: Long) {
        entryAt = now
    }

    fun reply() {
        probes = 0
        lastProbeAt = null
    }

    fun probed(now: Long) {
        reset()
        lastProbeAt = now
        probes = 1
    }

    private fun idleInterval(background: Boolean, tailnet: Boolean, maintained: Boolean): Long = when {
        !background -> FOREGROUND_CADENCE_MS
        !maintained -> PASSIVE_CADENCE_MS
        tailnet -> BACKGROUND_TAILNET_MS
        else -> BACKGROUND_LAN_MS
    }

    // A short, one-off handoff check covers a socket that silently goes stale after Home.
    // Regular inbound traffic moves the deadline forward without scheduling a timer per frame.
    fun dueIn(
        now: Long, lastFrameAt: Long?, background: Boolean,
        tailnet: Boolean = true, maintained: Boolean = true,
    ): Long {
        val probe = lastProbeAt
        if (probe != null) return (PROBE_INTERVAL_MS - (now - probe)).coerceIn(0L, PROBE_INTERVAL_MS)
        val interval = idleInterval(background, tailnet, maintained)
        val idle = lastFrameAt?.let { (now - it).coerceAtLeast(0L) } ?: interval
        val remaining = (interval - idle).coerceAtLeast(0L)
        val entry = entryAt ?: return remaining
        if (!background || !maintained || !tailnet) return remaining
        return minOf(remaining, (entry + ENTRY_CHECK_MS - now).coerceAtLeast(0L))
    }

    fun check(
        now: Long, lastFrameAt: Long?, background: Boolean, networkBlocked: Boolean = false,
        tailnet: Boolean = true, maintained: Boolean = true,
    ): Action {
        if (networkBlocked) return Action.SKIP
        if (dueIn(now, lastFrameAt, background, tailnet, maintained) > 0) return Action.SKIP
        val last = lastProbeAt
        if (last != null && now - last > 2 * PROBE_INTERVAL_MS) {
            // A long scheduler pause isn't a missed response. Give a fresh probe a full interval.
            probes = 0
        }
        if (entryAt != null) {
            entryAt = null
            if (last == null && lastFrameAt != null && now - lastFrameAt in 0 until ForegroundSocketRetention.FRESH_MS) {
                return Action.SKIP
            }
        }
        if (probes >= 2) return Action.EXPIRED
        probes++
        lastProbeAt = now
        return Action.PING
    }

    companion object {
        const val PROBE_INTERVAL_MS = 6_000L
        const val ENTRY_CHECK_MS = 6_000L
        const val FOREGROUND_CADENCE_MS = 20_000L
        const val BACKGROUND_TAILNET_MS = 12_000L
        const val BACKGROUND_LAN_MS = 20_000L
        const val PASSIVE_CADENCE_MS = 55_000L
    }
}
