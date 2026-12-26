package local.deskduo.app

internal class ForegroundSocketRetention {
    enum class Resume { REUSE, PING, RESELECT }

    private var generation = 0L
    private var departedAt: Long? = null

    @Synchronized fun background(now: Long): Long {
        departedAt = now
        return ++generation
    }

    @Synchronized fun foreground(now: Long): Long {
        val departed = departedAt ?: return 0L
        val elapsed = (now - departed).coerceAtLeast(0L)
        departedAt = null
        generation++
        return elapsed
    }

    @Synchronized fun isBackground(): Boolean = departedAt != null

    @Synchronized fun epoch(): Long = generation

    @Synchronized fun isCurrentForeground(expected: Long): Boolean = departedAt == null && generation == expected

    @Synchronized fun isCurrentBackground(expected: Long): Boolean = departedAt != null && generation == expected

    // Pausing keeps an existing socket. Only a service may reconnect while backgrounded.
    @Synchronized fun shouldRelease(bridgeAttached: Boolean, serviceActive: Boolean): Boolean =
        departedAt != null && !bridgeAttached && !serviceActive

    @Synchronized fun resume(connectedSocket: Boolean, lastFrameAt: Long?, now: Long): Resume {
        if (departedAt != null || !connectedSocket) return Resume.RESELECT
        return if (lastFrameAt != null && now - lastFrameAt in 0 until FRESH_MS) Resume.REUSE else Resume.PING
    }

    companion object {
        const val FRESH_MS = 3_000L
        const val PING_TIMEOUT_MS = 4_500L
        const val TAILNET_RESUME_MS = 5_000L

        fun resumeBudget(tailnet: Boolean, pingAgeMs: Long?): Long {
            val budget = if (tailnet) TAILNET_RESUME_MS else PING_TIMEOUT_MS
            return (budget - (pingAgeMs ?: 0L)).coerceIn(1_000L, budget)
        }
    }
}
