package local.deskduo.app

import android.os.SystemClock

/**
 * Injectable monotonic + wall clock used by reconnect & backoff decisions so
 * foreground/background transitions, network changes, auth recovery, and late
 * responses can be deterministically replayed without real timers or sockets.
 */
internal interface PhoneClock {
    fun elapsedRealtime(): Long
    fun currentTimeMillis(): Long
}

internal object SystemPhoneClock : PhoneClock {
    override fun elapsedRealtime(): Long = SystemClock.elapsedRealtime()
    override fun currentTimeMillis(): Long = System.currentTimeMillis()
}

internal enum class PhoneFailureKind {
    PIN_MISMATCH,
    PAIRING_UPGRADE_REQUIRED,
    SESSION_UNAUTHORIZED,
    DEVICE_PAUSED,
    RELAY_AUTH_UNAUTHORIZED,
    NO_AVAILABLE_ROUTE,
    TRANSIENT_IO,
}

internal fun classifyPhoneConnectFailure(
    error: Throwable? = null,
    unauthorizedHttp: Boolean = false,
    closeCode: Int? = null,
    closeReason: String? = null,
): PhoneFailureKind {
    if (unauthorizedHttp || closeCode == 1008) {
        return PhoneFailureKind.SESSION_UNAUTHORIZED
    }
    if ((error is GatewayError && error.kind == "LAN_PIN_MISMATCH") ||
        (error != null && phonePinMismatch(error)) ||
        closeReason == "pin"
    ) {
        return PhoneFailureKind.PIN_MISMATCH
    }
    if ((error is GatewayError && error.kind == "PAIRING_UPGRADE_REQUIRED") ||
        error is PairingUpgradeRequired
    ) {
        return PhoneFailureKind.PAIRING_UPGRADE_REQUIRED
    }
    if (error is GatewayError && error.kind == "NO_AVAILABLE_ROUTE") {
        return PhoneFailureKind.NO_AVAILABLE_ROUTE
    }
    if ((error is GatewayError && error.kind == "DEVICE_PAUSED") ||
        closeReason == "device_paused" ||
        (closeCode == 1013 && closeReason == "Device paused")
    ) {
        return PhoneFailureKind.DEVICE_PAUSED
    }
    if ((error is GatewayError && error.kind == "RELAY_AUTH_FAILED") ||
        (error != null && relayAuthUnauthorized(error)) ||
        closeReason == "relay_auth"
    ) {
        return PhoneFailureKind.RELAY_AUTH_UNAUTHORIZED
    }
    return PhoneFailureKind.TRANSIENT_IO
}

internal sealed class PhoneReconnectDecision {
    /** A stale callback from an older generation/network topology; ignore without mutating current state. */
    data object IgnoreStale : PhoneReconnectDecision()

    /** Explicit HTTP 401 / WS 1008 session revocation: clear saved session cookie cleanly. */
    data object ClearUnauthorizedSession : PhoneReconnectDecision()

    /** Certificate pin mismatch or pairing upgrade required: stop automatic retries and never auto-trust. */
    data class BlockSecurity(
        val kind: String,
        val message: String,
        val blockBackgroundUntilForeground: Boolean,
    ) : PhoneReconnectDecision()

    /** Pairing identity is valid, but all saved routes are quarantined or unavailable; preserve pairing without wiping. */
    data class HoldNoAvailableRoute(val message: String) : PhoneReconnectDecision()

    /** Schedule/perform reconnect after delayMs while preserving pairing and existing outbox receipts. */
    data class RetryAfter(
        val delayMs: Long,
        val markFailedRoute: Boolean,
        val cause: String,
        val immediateHealthyRetry: Boolean = false,
    ) : PhoneReconnectDecision()

    /** No reconnect action needed right now (for example, default network is blocked or no socket is wanted). */
    data object NoAction : PhoneReconnectDecision()
}

/**
 * Production handle binding an in-flight connection attempt or WebSocket to the exact
 * generation active when it was initiated. Callbacks MUST report through their captured
 * [BoundAttempt] rather than reading `coordinator.currentGeneration()` on arrival.
 */
internal class PhoneAttemptBinder(
    val coordinator: PhoneReconnectCoordinator,
) {
    inner class BoundAttempt internal constructor(val generation: Long) {
        fun isCurrent(): Boolean = generation == coordinator.currentGeneration()

        fun onOpen(): Boolean = coordinator.onSocketOpened(generation)

        fun onConnectError(
            error: Throwable?,
            unauthorizedHttp: Boolean = false,
        ): PhoneReconnectDecision = coordinator.onConnectFailure(
            generation = generation,
            error = error,
            unauthorizedHttp = unauthorizedHttp,
        )

        fun onSocketClosed(
            unauthorizedHttp: Boolean = false,
            closeCode: Int? = null,
            closeReason: String? = null,
            socketWasOpened: Boolean,
            error: Throwable? = null,
        ): PhoneReconnectDecision = coordinator.onSocketClosed(
            generation = generation,
            kind = classifyPhoneConnectFailure(
                error = error,
                unauthorizedHttp = unauthorizedHttp,
                closeCode = closeCode,
                closeReason = closeReason,
            ),
            socketWasOpened = socketWasOpened,
            reason = closeReason.orEmpty(),
        )
    }

    fun captureAttempt(): BoundAttempt = BoundAttempt(coordinator.currentGeneration())

    fun invalidate(): Long = coordinator.invalidateInFlight()
}

/**
 * Pure, single-threaded reconnect decision state machine extracted from [GatewayConnectionEngine].
 * Owns failure classification reactions, backoff progression, security blocks, and generation gating
 * for out-of-order late responses.
 */
internal class PhoneReconnectCoordinator(
    private val clock: PhoneClock = SystemPhoneClock,
) {
    var uiForeground: Boolean = false
        private set
    var backgroundActive: Boolean = false
        private set
    var defaultNetworkBlocked: Boolean = false
        private set
    var attemptGeneration: Long = 0L
        private set
    var backgroundBackoffMs: Long = INITIAL_BACKOFF_MS
        private set
    var securityBlockKind: String? = null
        private set
    var holdingNoAvailableRoute: Boolean = false
        private set
    var relayAuthRecovering: Boolean = false
        private set
    var connectedSinceElapsedMs: Long? = null
        private set
    var lastReturnElapsedMs: Long? = null
        private set

    fun currentGeneration(): Long = attemptGeneration

    fun invalidateInFlight(): Long {
        attemptGeneration++
        connectedSinceElapsedMs = null
        return attemptGeneration
    }

    fun setBackgroundActive(active: Boolean) {
        backgroundActive = active
    }

    fun setDefaultNetworkBlocked(blocked: Boolean) {
        defaultNetworkBlocked = blocked
        if (!blocked) {
            backgroundBackoffMs = INITIAL_BACKOFF_MS
        }
    }

    fun clearSecurityBlock() {
        securityBlockKind = null
    }

    fun resetForNewPairing() {
        attemptGeneration++
        backgroundBackoffMs = INITIAL_BACKOFF_MS
        securityBlockKind = null
        holdingNoAvailableRoute = false
        relayAuthRecovering = false
        connectedSinceElapsedMs = null
    }

    /**
     * Updates foreground lifecycle state. Foreground socket establishment is driven by the UI
     * resume/connect calls, while this resets transient background backoff and clears relay-auth
     * recovery throttling without ever auto-clearing a pin-mismatch / upgrade security block.
     */
    fun onForegroundEntered() {
        uiForeground = true
        defaultNetworkBlocked = false
        lastReturnElapsedMs = clock.elapsedRealtime()
        backgroundBackoffMs = INITIAL_BACKOFF_MS
        holdingNoAvailableRoute = false
        relayAuthRecovering = false
    }

    fun onBackgroundEntered() {
        uiForeground = false
    }

    fun onNetworkChanged(): PhoneReconnectDecision {
        attemptGeneration++
        backgroundBackoffMs = INITIAL_BACKOFF_MS
        connectedSinceElapsedMs = null
        holdingNoAvailableRoute = false
        securityBlockKind?.let { kind ->
            return PhoneReconnectDecision.BlockSecurity(
                kind = kind,
                message = securityMessage(kind),
                blockBackgroundUntilForeground = !uiForeground && backgroundActive,
            )
        }
        if (defaultNetworkBlocked) return PhoneReconnectDecision.NoAction
        if (!uiForeground && !backgroundActive) return PhoneReconnectDecision.NoAction
        return PhoneReconnectDecision.RetryAfter(
            delayMs = 0L,
            markFailedRoute = false,
            cause = "network_changed",
        )
    }

    fun onAuthorizationRestored(): PhoneReconnectDecision {
        backgroundBackoffMs = INITIAL_BACKOFF_MS
        relayAuthRecovering = false
        holdingNoAvailableRoute = false
        securityBlockKind?.let { kind ->
            return PhoneReconnectDecision.BlockSecurity(
                kind = kind,
                message = securityMessage(kind),
                blockBackgroundUntilForeground = !uiForeground && backgroundActive,
            )
        }
        if (defaultNetworkBlocked) return PhoneReconnectDecision.NoAction
        if (!uiForeground && !backgroundActive) return PhoneReconnectDecision.NoAction
        return PhoneReconnectDecision.RetryAfter(
            delayMs = 0L,
            markFailedRoute = false,
            cause = "auth_restored",
        )
    }

    fun onSocketOpened(generation: Long): Boolean {
        if (generation != attemptGeneration) return false
        connectedSinceElapsedMs = clock.elapsedRealtime()
        backgroundBackoffMs = INITIAL_BACKOFF_MS
        relayAuthRecovering = false
        holdingNoAvailableRoute = false
        return true
    }

    fun onSocketClosed(
        generation: Long,
        kind: PhoneFailureKind,
        socketWasOpened: Boolean,
        reason: String = "",
    ): PhoneReconnectDecision {
        if (generation != attemptGeneration) return PhoneReconnectDecision.IgnoreStale
        val now = clock.elapsedRealtime()
        val healthyDuration = connectedSinceElapsedMs?.let { now - it } ?: -1L
        val retryImmediately = socketWasOpened && healthyDuration >= LinkHeartbeat.PROBE_INTERVAL_MS
        val justResumed = lastReturnElapsedMs?.let { now - it in 0 until RECENT_RESUME_WINDOW_MS } == true
        connectedSinceElapsedMs = null

        return when (kind) {
            PhoneFailureKind.SESSION_UNAUTHORIZED -> PhoneReconnectDecision.ClearUnauthorizedSession

            PhoneFailureKind.PIN_MISMATCH -> {
                securityBlockKind = "LAN_PIN_MISMATCH"
                PhoneReconnectDecision.BlockSecurity(
                    kind = "LAN_PIN_MISMATCH",
                    message = securityMessage("LAN_PIN_MISMATCH"),
                    blockBackgroundUntilForeground = !uiForeground && backgroundActive,
                )
            }

            PhoneFailureKind.PAIRING_UPGRADE_REQUIRED -> {
                securityBlockKind = "PAIRING_UPGRADE_REQUIRED"
                PhoneReconnectDecision.BlockSecurity(
                    kind = "PAIRING_UPGRADE_REQUIRED",
                    message = securityMessage("PAIRING_UPGRADE_REQUIRED"),
                    blockBackgroundUntilForeground = !uiForeground && backgroundActive,
                )
            }

            PhoneFailureKind.NO_AVAILABLE_ROUTE -> {
                holdingNoAvailableRoute = true
                PhoneReconnectDecision.HoldNoAvailableRoute(
                    "已配对，暂无可用线路，请更新连接地址或重新扫码。",
                )
            }

            PhoneFailureKind.RELAY_AUTH_UNAUTHORIZED -> {
                relayAuthRecovering = true
                backgroundBackoffMs = nextRelayAuthBackgroundBackoff(backgroundBackoffMs)
                val markFailed = shouldMarkFailedRoute(
                    reason.ifEmpty { "relay_auth" },
                    !uiForeground || justResumed,
                    socketWasOpened,
                )
                PhoneReconnectDecision.RetryAfter(
                    delayMs = backgroundBackoffMs,
                    markFailedRoute = markFailed,
                    cause = "relay_auth",
                )
            }

            PhoneFailureKind.DEVICE_PAUSED, PhoneFailureKind.TRANSIENT_IO -> {
                val effectiveReason = reason.ifEmpty {
                    if (kind == PhoneFailureKind.DEVICE_PAUSED) "device_paused" else "io"
                }
                val markFailed = shouldMarkFailedRoute(
                    effectiveReason,
                    !uiForeground || justResumed,
                    socketWasOpened,
                )
                if (retryImmediately) {
                    PhoneReconnectDecision.RetryAfter(
                        delayMs = 0L,
                        markFailedRoute = markFailed,
                        cause = effectiveReason,
                        immediateHealthyRetry = true,
                    )
                } else {
                    backgroundBackoffMs = (backgroundBackoffMs * 2L).coerceAtMost(MAX_TRANSIENT_BACKOFF_MS)
                    PhoneReconnectDecision.RetryAfter(
                        delayMs = backgroundBackoffMs,
                        markFailedRoute = markFailed,
                        cause = effectiveReason,
                    )
                }
            }
        }
    }

    fun onConnectFailure(
        generation: Long,
        error: Throwable?,
        unauthorizedHttp: Boolean = false,
    ): PhoneReconnectDecision = onSocketClosed(
        generation = generation,
        kind = classifyPhoneConnectFailure(error = error, unauthorizedHttp = unauthorizedHttp),
        socketWasOpened = false,
    )

    companion object {
        const val INITIAL_BACKOFF_MS = 1_000L
        const val MAX_TRANSIENT_BACKOFF_MS = 30_000L
        const val RECENT_RESUME_WINDOW_MS = 5_000L

        private fun securityMessage(kind: String): String = when (kind) {
            "PAIRING_UPGRADE_REQUIRED" -> "请重新扫码配对。"
            else -> "电脑证书指纹不符，连接已拒绝。"
        }
    }
}
