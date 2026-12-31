package local.deskduo.app

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

/**
 * Pure, single-threaded automatic route roaming & upgrade coordinator shared symmetrically
 * with iOS (`PhoneRoamingCoordinator.swift`).
 *
 * Responsibilities:
 * - Classify network topology transitions cleanly (LAN loss on cellular vs same-subnet Wi-Fi roam
 *   vs remote route verification with parallel standby preparation).
 * - Gate background LAN upgrade preflight & safe cutover with policy checks, generation tokens,
 *   in-flight write/receipt deferral, failed-probe backoff, and anti-flap cooldown.
 * - Track structured diagnostic timestamps without touching Android ConnectivityManager or sockets.
 */
internal sealed class TopologyChangeDecision {
    data class TearDownAndReconnect(val reason: String) : TopologyChangeDecision()
    data class ImmediateCutoffAndReconnect(val reason: String) : TopologyChangeDecision()
    data class VerifyExistingLan(val timeoutMs: Long) : TopologyChangeDecision()
    data class VerifyRemoteWithParallelStandby(
        val standbyDelayMs: Long,
        val maxWaitMs: Long,
        val scheduleLanUpgradeOnConfirm: Boolean,
    ) : TopologyChangeDecision()
}

internal data class UpgradeProbeToken(
    val upgradeGeneration: Long,
    val pairingGeneration: Int,
    val networkKey: String,
    val startedAtElapsedMs: Long,
)

internal sealed class LanUpgradePlan {
    data class Skip(val reason: String) : LanUpgradePlan()
    data class Delay(val delayMs: Long, val reason: String) : LanUpgradePlan()
    data class ProbeNow(val token: UpgradeProbeToken) : LanUpgradePlan()
}

internal sealed class LanUpgradeProbeOutcome {
    data class Authenticated(val session: GatewaySession) : LanUpgradeProbeOutcome()
    data class Unreachable(val reason: String) : LanUpgradeProbeOutcome()
    data class AuthRejected(val reason: String) : LanUpgradeProbeOutcome()
    data object PinMismatchSkipped : LanUpgradeProbeOutcome()
    data object Cancelled : LanUpgradeProbeOutcome()
}

internal sealed class LanUpgradeCommitDecision {
    data class IgnoreStale(val reason: String) : LanUpgradeCommitDecision()
    data class DeferInFlight(val delayMs: Long, val reason: String) : LanUpgradeCommitDecision()
    data class CommitSwitch(val target: GatewaySession) : LanUpgradeCommitDecision()
}

internal data class LanUpgradeCandidates(
    val sameSubnetUrls: List<String>,
    val routedFallbackUrls: List<String>,
) {
    fun all(): List<String> = sameSubnetUrls + routedFallbackUrls
}

/**
 * Returns whether an established non-LAN session should opportunistically probe and upgrade to LAN
 * on the current local Wi-Fi network.
 *
 * Strictly honors single-route locks (`RELAY_ONLY`, `TAILSCALE_ONLY`), remote-first preferences
 * (`RELAY_FIRST`, `TAILSCALE_FIRST`, or `FOLLOW` with PC `relay`/`tailscale`), and PC `lanEnabled`.
 */
internal fun isLanUpgradeDesired(
    session: GatewaySession,
    connectedRouteKind: RouteKind?,
    networkKey: String,
): Boolean {
    if (connectedRouteKind == null || connectedRouteKind == RouteKind.LAN) return false
    if (networkKey == CELLULAR_NETWORK_KEY) return false
    if (!session.allowsRoute(RouteKind.LAN)) return false
    return when (session.preferredRoute) {
        "lan", "auto" -> true
        else -> false
    }
}

/**
 * Selects LAN URLs eligible for background upgrade preflight.
 * - Same-subnet addresses always run first.
 * - `"lan"` allows routed saved LAN URLs after same-subnet + mDNS.
 * - `"auto"` also allows up to 2 saved routed LAN URLs when no same-subnet LAN address matches
 *   (e.g. corporate multi-VLAN Wi-Fi), strictly within the bounded 4s preflight budget.
 */
internal fun lanUpgradeCandidateUrls(
    session: GatewaySession,
    isSameSubnet: (String) -> Boolean,
): LanUpgradeCandidates {
    val distinct = session.lanUrls.distinct()
    val (nearby, other) = distinct.partition { isSameSubnet(it) }
    val routed = when {
        session.preferredRoute == "lan" -> other
        session.preferredRoute == "auto" && nearby.isEmpty() -> other.take(2)
        else -> emptyList()
    }
    return LanUpgradeCandidates(sameSubnetUrls = nearby, routedFallbackUrls = routed)
}

/**
 * Re-validates a standby candidate captured during a parallel roam probe against the latest
 * persisted session, route mode, PC route policy, active network key, and relay credentials
 * before committing a cutover. Returns `null` if any prerequisite changed in flight.
 */
internal fun revalidateStandbyCandidate(
    latest: GatewaySession?,
    verified: GatewaySession,
    currentNetworkKey: String,
): GatewaySession? {
    if (latest == null) return null
    if (latest.cookie.isBlank() || latest.cookie != verified.cookie) return null
    if (latest.fingerprint == null || latest.fingerprint != verified.fingerprint) return null
    val kind = verified.routeKind
    if (kind == RouteKind.LAN && currentNetworkKey == CELLULAR_NETWORK_KEY) return null
    if (!latest.allowsRoute(kind)) return null
    val resolvedRelay: RelayEndpoint? = when (kind) {
        RouteKind.RELAY -> {
            val targetId = verified.relayRoute?.id ?: return null
            if (latest.quarantinedRelays.any { it.id == targetId }) return null
            latest.relays.firstOrNull {
                it.id == targetId && !it.deviceId.isNullOrBlank() && !it.deviceSecret.isNullOrBlank()
            } ?: return null
        }
        RouteKind.LAN, RouteKind.TAILSCALE -> null
    }
    val resolvedLan = if (kind == RouteKind.LAN) {
        verified.lanRoute?.takeIf { isPrivateIp(it.toHttpUrlOrNull()?.host.orEmpty()) } ?: return null
    } else null
    return latest.copy(
        identityOrigin = displayedGateway(latest),
        lanRoute = resolvedLan,
        relayRoute = resolvedRelay,
        useFallback = if (kind == RouteKind.TAILSCALE) verified.useFallback else latest.useFallback,
        lanUrls = (verified.lanUrls + latest.lanUrls).distinct().take(12),
    )
}

internal class PhoneRoamingCoordinator(
    private val clock: PhoneClock = SystemPhoneClock,
) {
    var roamGeneration: Long = 0L
        private set
    var upgradeGeneration: Long = 0L
        private set
    var upgradeInFlight: Boolean = false
        private set
    var lastTopologyChangeAtMs: Long? = null
        private set
    var lastLanCutoffAtMs: Long? = null
        private set
    var lastStandbyProbeAtMs: Long? = null
        private set
    var lastUpgradeProbeAtMs: Long? = null
        private set
    var lastUpgradeSwitchAtMs: Long? = null
        private set
    var lastUpgradeResult: String = "idle"
        private set
    var lastUpgradeDeferredReason: String? = null
        private set
    var flapCount: Int = 0
        private set

    private var lastNetworkKey: String? = null
    private var networkEnteredElapsedMs: Long = clock.elapsedRealtime()
    private var lastUpgradeSwitchElapsedMs: Long? = null
    private var lastUpgradeSwitchNetworkKey: String? = null

    private var probeBackoffNetworkKey: String? = null
    private var probeBackoffMs: Long = 0L
    private var probeBlockedUntilElapsedMs: Long = 0L

    private var flapBackoffNetworkKey: String? = null
    private var flapBackoffMs: Long = 0L
    private var flapBlockedUntilElapsedMs: Long = 0L

    fun evaluateTopologyChange(
        hasConnectedSocket: Boolean,
        activeRouteKind: RouteKind?,
        routeMode: PhoneRouteMode,
        currentNetworkKey: String,
        isActiveLanOnCurrentSubnet: Boolean,
        reason: String = "network_changed",
        allowsRemoteFallback: Boolean = false,
    ): TopologyChangeDecision {
        val nowElapsed = clock.elapsedRealtime()
        lastTopologyChangeAtMs = clock.currentTimeMillis()
        roamGeneration++
        onNetworkKeyObserved(currentNetworkKey, nowElapsed)

        val hasLocalTransport = currentNetworkKey != CELLULAR_NETWORK_KEY
        if (!hasConnectedSocket || activeRouteKind == null) {
            return TopologyChangeDecision.TearDownAndReconnect(reason)
        }

        return when (activeRouteKind) {
            RouteKind.LAN -> when {
                !hasLocalTransport -> {
                    lastLanCutoffAtMs = clock.currentTimeMillis()
                    invalidateUpgrade()
                    TopologyChangeDecision.ImmediateCutoffAndReconnect("lan_cellular_cutoff")
                }
                routeMode != PhoneRouteMode.LAN_ONLY && allowsRemoteFallback -> {
                    invalidateUpgrade()
                    if (!isActiveLanOnCurrentSubnet) {
                        // Switched to a different Wi-Fi subnet: start parallel remote standby immediately
                        // while still allowing a routed corporate VLAN 1.2s to confirm via pong.
                        TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                            standbyDelayMs = 0L,
                            maxWaitMs = LAN_CROSS_SUBNET_VERIFY_MS,
                            scheduleLanUpgradeOnConfirm = false,
                        )
                    } else {
                        // Same-subnet AP roam or same-subnet foreign Wi-Fi: home pong arrives <100ms
                        // cancelling standby before 1.0s; blackholing foreign Wi-Fi prepares remote at 1.0s.
                        TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                            standbyDelayMs = LAN_SAME_SUBNET_STANDBY_DELAY_MS,
                            maxWaitMs = LAN_SAME_SUBNET_VERIFY_MS,
                            scheduleLanUpgradeOnConfirm = false,
                        )
                    }
                }
                isActiveLanOnCurrentSubnet -> {
                    TopologyChangeDecision.VerifyExistingLan(LAN_SAME_SUBNET_VERIFY_MS)
                }
                else -> {
                    TopologyChangeDecision.VerifyExistingLan(LAN_CROSS_SUBNET_VERIFY_MS)
                }
            }
            RouteKind.RELAY, RouteKind.TAILSCALE -> {
                invalidateUpgrade()
                TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                    standbyDelayMs = REMOTE_ROAM_STANDBY_DELAY_MS,
                    maxWaitMs = REMOTE_ROAM_MAX_WAIT_MS,
                    scheduleLanUpgradeOnConfirm = hasLocalTransport,
                )
            }
        }
    }

    fun onNetworkKeyObserved(currentNetworkKey: String, nowElapsed: Long = clock.elapsedRealtime()) {
        if (lastNetworkKey != currentNetworkKey) {
            lastNetworkKey = currentNetworkKey
            networkEnteredElapsedMs = nowElapsed
            // Leaving a Wi-Fi (e.g. home -> 5G -> home or home -> cafe -> home) clears same-network dwell
            // so returning to a reachable LAN is never artificially delayed by 15s, while flap backoff remains per-network.
            if (lastUpgradeSwitchNetworkKey != null && lastUpgradeSwitchNetworkKey != currentNetworkKey) {
                lastUpgradeSwitchElapsedMs = null
                lastUpgradeSwitchNetworkKey = null
            }
            if (probeBackoffNetworkKey != currentNetworkKey) {
                probeBackoffNetworkKey = null
                probeBackoffMs = 0L
                probeBlockedUntilElapsedMs = 0L
            }
            invalidateUpgrade()
        }
    }

    fun recordForeignLanPinObserved(networkKey: String) {
        if (networkKey == CELLULAR_NETWORK_KEY) return
        val now = clock.elapsedRealtime()
        onNetworkKeyObserved(networkKey, now)
        applyProbeFailureBackoff(networkKey, now, "pin_mismatch_skipped", transientUnreachable = false)
    }

    fun recordStandbyProbeStarted() {
        lastStandbyProbeAtMs = clock.currentTimeMillis()
    }

    fun recordLanCutoff() {
        lastLanCutoffAtMs = clock.currentTimeMillis()
    }

    fun onNewLanAddressesAvailable(networkKey: String) {
        if (probeBackoffNetworkKey == networkKey) {
            probeBackoffNetworkKey = null
            probeBackoffMs = 0L
            probeBlockedUntilElapsedMs = 0L
        }
    }

    fun onManualReconnect() {
        roamGeneration++
        invalidateUpgrade()
        probeBackoffNetworkKey = null
        probeBackoffMs = 0L
        probeBlockedUntilElapsedMs = 0L
        flapBackoffNetworkKey = null
        flapBackoffMs = 0L
        flapBlockedUntilElapsedMs = 0L
        flapCount = 0
        lastUpgradeDeferredReason = null
    }

    fun resetForPairingChange() {
        onManualReconnect()
        lastNetworkKey = null
        lastUpgradeSwitchElapsedMs = null
        lastUpgradeSwitchNetworkKey = null
        lastUpgradeResult = "idle"
    }

    fun invalidateUpgrade(): Long {
        upgradeGeneration++
        upgradeInFlight = false
        return upgradeGeneration
    }

    /**
     * Records a socket disconnection to detect short-lived LAN flap loops after an upgrade switch.
     * Returns `true` if a flap penalty was recorded.
     */
    fun onSocketDisconnected(routeKind: RouteKind?, networkKey: String, reason: String): Boolean {
        if (routeKind != RouteKind.LAN) return false
        if (reason == "manual_reconnect" || reason == "route_policy" || reason == "background" ||
            reason == "lan_cellular_cutoff" || reason == "renewal"
        ) {
            return false
        }
        val switchAt = lastUpgradeSwitchElapsedMs ?: return false
        val switchNet = lastUpgradeSwitchNetworkKey ?: return false
        val now = clock.elapsedRealtime()
        if (switchNet == networkKey && now - switchAt in 0L..FLAP_WINDOW_MS) {
            flapCount++
            flapBackoffNetworkKey = networkKey
            flapBackoffMs = nextBackoffMs(flapBackoffMs, INITIAL_BACKOFF_MS, MAX_BACKOFF_MS)
            flapBlockedUntilElapsedMs = now + flapBackoffMs
            lastUpgradeResult = "flap_backoff"
            lastUpgradeDeferredReason = "flap_backoff"
            return true
        }
        return false
    }

    fun planLanUpgrade(
        session: GatewaySession,
        connectedRouteKind: RouteKind?,
        networkKey: String,
        pairingGeneration: Int,
        defaultNetworkBlocked: Boolean,
        hasSecurityBlock: Boolean,
        hasInFlightProtectedWork: Boolean,
    ): LanUpgradePlan {
        if (defaultNetworkBlocked) return LanUpgradePlan.Skip("network_blocked")
        if (hasSecurityBlock) return LanUpgradePlan.Skip("security_blocked")

        val now = clock.elapsedRealtime()
        onNetworkKeyObserved(networkKey, now)

        if (!isLanUpgradeDesired(session, connectedRouteKind, networkKey)) {
            return LanUpgradePlan.Skip("policy_ineligible")
        }
        if (upgradeInFlight) return LanUpgradePlan.Skip("already_probing")

        val settleRemaining = (networkEnteredElapsedMs + LAN_UPGRADE_SETTLE_MS) - now
        if (settleRemaining > 0L) {
            return LanUpgradePlan.Delay(settleRemaining, "wifi_settle")
        }

        val dwellRemaining = lastUpgradeSwitchElapsedMs?.let { (it + MIN_UPGRADE_DWELL_MS) - now } ?: 0L
        if (dwellRemaining > 0L) {
            return LanUpgradePlan.Delay(dwellRemaining, "min_dwell")
        }

        if (flapBackoffNetworkKey == networkKey && now < flapBlockedUntilElapsedMs) {
            lastUpgradeResult = "flap_backoff"
            lastUpgradeDeferredReason = "flap_backoff"
            return LanUpgradePlan.Delay(flapBlockedUntilElapsedMs - now, "flap_backoff")
        }

        if (probeBackoffNetworkKey == networkKey && now < probeBlockedUntilElapsedMs) {
            return LanUpgradePlan.Delay(probeBlockedUntilElapsedMs - now, "probe_backoff")
        }

        if (hasInFlightProtectedWork) {
            lastUpgradeResult = "deferred_inflight_write"
            lastUpgradeDeferredReason = "inflight_write"
            return LanUpgradePlan.Delay(INFLIGHT_DEFER_RETRY_MS, "inflight_write")
        }

        upgradeGeneration++
        upgradeInFlight = true
        lastUpgradeProbeAtMs = clock.currentTimeMillis()
        lastUpgradeResult = "probing"
        lastUpgradeDeferredReason = null
        return LanUpgradePlan.ProbeNow(
            UpgradeProbeToken(
                upgradeGeneration = upgradeGeneration,
                pairingGeneration = pairingGeneration,
                networkKey = networkKey,
                startedAtElapsedMs = now,
            ),
        )
    }

    fun evaluateLanUpgradeOutcome(
        token: UpgradeProbeToken,
        outcome: LanUpgradeProbeOutcome,
        currentPairingGeneration: Int,
        currentNetworkKey: String,
        currentSession: GatewaySession?,
        connectedRouteKind: RouteKind?,
        sameSourceSocket: Boolean,
        hasInFlightProtectedWork: Boolean,
    ): LanUpgradeCommitDecision {
        if (token.upgradeGeneration != upgradeGeneration) {
            // An older generation callback arriving after a newer probe started must NEVER clear
            // upgradeInFlight of the newer probe.
            return LanUpgradeCommitDecision.IgnoreStale("stale_generation_or_socket")
        }
        // Current generation owns the active slot: always release upgradeInFlight before checking
        // network/pairing/socket staleness so a mid-probe IPv4 -> IPv4+IPv6 transition never wedges.
        upgradeInFlight = false
        val now = clock.elapsedRealtime()
        if (currentNetworkKey != token.networkKey) {
            onNetworkKeyObserved(currentNetworkKey, now)
            return LanUpgradeCommitDecision.IgnoreStale("stale_generation_or_socket")
        }
        if (token.pairingGeneration != currentPairingGeneration || !sameSourceSocket) {
            return LanUpgradeCommitDecision.IgnoreStale("stale_generation_or_socket")
        }

        return when (outcome) {
            is LanUpgradeProbeOutcome.Cancelled -> {
                LanUpgradeCommitDecision.IgnoreStale("cancelled")
            }
            is LanUpgradeProbeOutcome.PinMismatchSkipped -> {
                applyProbeFailureBackoff(token.networkKey, now, "pin_mismatch_skipped", transientUnreachable = false)
                LanUpgradeCommitDecision.IgnoreStale("pin_mismatch_skipped")
            }
            is LanUpgradeProbeOutcome.AuthRejected -> {
                applyProbeFailureBackoff(token.networkKey, now, "auth_rejected", transientUnreachable = false)
                LanUpgradeCommitDecision.IgnoreStale(outcome.reason)
            }
            is LanUpgradeProbeOutcome.Unreachable -> {
                applyProbeFailureBackoff(token.networkKey, now, "failed", transientUnreachable = true)
                LanUpgradeCommitDecision.IgnoreStale(outcome.reason)
            }
            is LanUpgradeProbeOutcome.Authenticated -> {
                val active = currentSession
                if (active == null || active.cookie != outcome.session.cookie ||
                    !isLanUpgradeDesired(active, connectedRouteKind, currentNetworkKey)
                ) {
                    return LanUpgradeCommitDecision.IgnoreStale("policy_or_session_changed")
                }
                if (hasInFlightProtectedWork) {
                    lastUpgradeResult = "deferred_inflight_write"
                    lastUpgradeDeferredReason = "inflight_write"
                    return LanUpgradeCommitDecision.DeferInFlight(INFLIGHT_DEFER_RETRY_MS, "inflight_write")
                }
                probeBackoffNetworkKey = null
                probeBackoffMs = 0L
                probeBlockedUntilElapsedMs = 0L
                lastUpgradeSwitchElapsedMs = now
                lastUpgradeSwitchNetworkKey = currentNetworkKey
                lastUpgradeSwitchAtMs = clock.currentTimeMillis()
                lastUpgradeResult = "switched"
                lastUpgradeDeferredReason = null
                LanUpgradeCommitDecision.CommitSwitch(outcome.session)
            }
        }
    }

    private fun applyProbeFailureBackoff(
        networkKey: String,
        now: Long,
        resultTag: String,
        transientUnreachable: Boolean = false,
    ) {
        probeBackoffNetworkKey = networkKey
        probeBackoffMs = if (transientUnreachable) {
            nextTransientUnreachableBackoffMs(probeBackoffMs)
        } else {
            nextBackoffMs(probeBackoffMs, INITIAL_BACKOFF_MS, MAX_BACKOFF_MS)
        }
        probeBlockedUntilElapsedMs = now + probeBackoffMs
        lastUpgradeResult = resultTag
        lastUpgradeDeferredReason = resultTag
    }

    fun cooldownRemainingMs(networkKey: String): Long {
        val now = clock.elapsedRealtime()
        val probeWait = if (probeBackoffNetworkKey == networkKey) (probeBlockedUntilElapsedMs - now).coerceAtLeast(0L) else 0L
        val flapWait = if (flapBackoffNetworkKey == networkKey) (flapBlockedUntilElapsedMs - now).coerceAtLeast(0L) else 0L
        val dwellWait = lastUpgradeSwitchElapsedMs?.let { ((it + MIN_UPGRADE_DWELL_MS) - now).coerceAtLeast(0L) } ?: 0L
        return maxOf(probeWait, flapWait, dwellWait)
    }

    fun diagnosticsJson(
        networkKey: String,
        vpnActive: Boolean,
        connectedRouteKind: String?,
    ): JSONObject = JSONObject().apply {
        put("networkKey", networkKey)
        put("vpnActive", vpnActive)
        put("connectedRouteKind", connectedRouteKind ?: JSONObject.NULL)
        put("roamGeneration", roamGeneration)
        put("upgradeGeneration", upgradeGeneration)
        put("upgradeInFlight", upgradeInFlight)
        lastTopologyChangeAtMs?.let { put("lastTopologyChangeAtMs", it) }
        lastLanCutoffAtMs?.let { put("lastLanCutoffAtMs", it) }
        lastStandbyProbeAtMs?.let { put("lastStandbyProbeAtMs", it) }
        lastUpgradeProbeAtMs?.let { put("lastUpgradeProbeAtMs", it) }
        lastUpgradeSwitchAtMs?.let { put("lastUpgradeSwitchAtMs", it) }
        put("lastUpgradeResult", lastUpgradeResult)
        lastUpgradeDeferredReason?.let { put("lastUpgradeDeferredReason", it) }
        put("flapCount", flapCount)
        put("cooldownRemainingMs", cooldownRemainingMs(networkKey))
    }

    companion object {
        const val LAN_SAME_SUBNET_VERIFY_MS = 2_500L
        const val LAN_SAME_SUBNET_STANDBY_DELAY_MS = 1_000L
        const val LAN_CROSS_SUBNET_VERIFY_MS = 1_200L
        const val REMOTE_ROAM_STANDBY_DELAY_MS = 1_500L
        const val REMOTE_ROAM_MAX_WAIT_MS = 4_500L
        const val REMOTE_ROAM_INFLIGHT_GRACE_MS = 3_000L
        const val REMOTE_ROAM_INFLIGHT_HARD_CAP_MS = 12_000L
        const val LAN_UPGRADE_SETTLE_MS = 1_200L
        const val LAN_UPGRADE_PROBE_BUDGET_MS = 2_000L
        const val LAN_UPGRADE_ROUTED_BUDGET_MS = 1_200L
        const val LAN_UPGRADE_TOTAL_BUDGET_MS = 4_000L
        const val LAN_UPGRADE_ROUTE_REFRESH_BUDGET_MS = 1_500L
        const val LAN_UPGRADE_MAX_CANDIDATES = 4
        const val MIN_UPGRADE_DWELL_MS = 15_000L
        const val FLAP_WINDOW_MS = 20_000L
        const val TRANSIENT_UNREACHABLE_INITIAL_BACKOFF_MS = 3_000L
        const val INITIAL_BACKOFF_MS = 30_000L
        const val MAX_BACKOFF_MS = 120_000L
        const val INFLIGHT_DEFER_RETRY_MS = 3_000L

        internal fun nextBackoffMs(currentMs: Long, initialMs: Long, maxMs: Long): Long =
            if (currentMs <= 0L) initialMs else (currentMs * 2L).coerceAtMost(maxMs)

        internal fun nextTransientUnreachableBackoffMs(currentMs: Long): Long = when {
            currentMs <= 0L -> TRANSIENT_UNREACHABLE_INITIAL_BACKOFF_MS
            currentMs < 12_000L -> 12_000L
            currentMs < INITIAL_BACKOFF_MS -> INITIAL_BACKOFF_MS
            else -> (currentMs * 2L).coerceAtMost(MAX_BACKOFF_MS)
        }
    }
}

/**
 * Actor-owned slot tracking the active LAN upgrade probe and background task by exact probe
 * identity and generation so a late callback from an older probe can never clear or overwrite
 * a newer probe/task.
 */
internal class LanUpgradeProbeSlot<TaskRef : Any> {
    var activeProbe: PhoneRouteProbe? = null
        private set
    var activeTask: TaskRef? = null
        private set
    var activeGeneration: Long = -1L
        private set

    fun register(probe: PhoneRouteProbe, generation: Long) {
        activeProbe = probe
        activeTask = null
        activeGeneration = generation
    }

    fun attachTaskIfOwned(probe: PhoneRouteProbe, generation: Long, task: TaskRef): Boolean {
        if (activeProbe !== probe || activeGeneration != generation) return false
        activeTask = task
        return true
    }

    fun releaseIfOwned(probe: PhoneRouteProbe, generation: Long): Boolean {
        if (activeProbe !== probe || activeGeneration != generation) return false
        activeProbe = null
        activeTask = null
        activeGeneration = -1L
        return true
    }

    fun cancelAll(cancelTask: (TaskRef) -> Unit = {}) {
        activeProbe?.cancel()
        activeProbe = null
        activeTask?.let(cancelTask)
        activeTask = null
        activeGeneration = -1L
    }
}

/**
 * Decides whether the engine should immediately invoke `scheduleLanUpgradeCheck` after an
 * `IgnoreStale` LAN upgrade outcome (for example, mid-probe `IPv4 -> IPv4+IPv6` change,
 * cancelled probe, or transient unreachable) so bounded settle/backoff retry is armed
 * without interfering with any newer in-flight probe or already scheduled timer.
 */
internal fun shouldRescheduleLanUpgradeAfterIgnoreStale(
    socketConnected: Boolean,
    socketOpened: Boolean,
    shouldMaintainSocket: Boolean,
    defaultNetworkBlocked: Boolean,
    hasSecurityBlock: Boolean,
    connectedRouteKind: RouteKind?,
    activeSocketCookie: String?,
    latestSession: GatewaySession?,
    currentNetworkKey: String,
    hasScheduledTimer: Boolean,
    upgradeInFlight: Boolean,
): Boolean {
    if (!socketConnected || !socketOpened || !shouldMaintainSocket) return false
    if (defaultNetworkBlocked || hasSecurityBlock) return false
    if (connectedRouteKind == null || connectedRouteKind == RouteKind.LAN) return false
    if (hasScheduledTimer || upgradeInFlight) return false
    if (latestSession == null || activeSocketCookie == null || latestSession.cookie != activeSocketCookie) return false
    return isLanUpgradeDesired(latestSession, connectedRouteKind, currentNetworkKey)
}
