import Foundation

// MARK: - Roaming Decision Types

enum TopologyChangeDecision: Equatable {
    case tearDownAndReconnect(reason: String)
    case immediateCutoffAndReconnect(reason: String)
    case verifyExistingLan(timeoutMs: Int64)
    case verifyRemoteWithParallelStandby(
        standbyDelayMs: Int64,
        maxWaitMs: Int64,
        scheduleLanUpgradeOnConfirm: Bool
    )
}

struct UpgradeProbeToken: Equatable {
    let upgradeGeneration: Int64
    let pairingGeneration: Int64
    let networkKey: String
    let startedAtElapsedMs: Int64
}

enum LanUpgradePlan: Equatable {
    case skip(reason: String)
    case delay(delayMs: Int64, reason: String)
    case probeNow(token: UpgradeProbeToken)
}

enum LanUpgradeProbeOutcome: Equatable {
    case authenticated(session: GatewaySession)
    case unreachable(reason: String)
    case authRejected(reason: String)
    case pinMismatchSkipped
    case cancelled
}

enum LanUpgradeCommitDecision: Equatable {
    case ignoreStale(reason: String)
    case deferInFlight(delayMs: Int64, reason: String)
    case commitSwitch(target: GatewaySession)
}

struct LanUpgradeCandidates: Equatable {
    let sameSubnetUrls: [String]
    let routedFallbackUrls: [String]

    func all() -> [String] {
        sameSubnetUrls + routedFallbackUrls
    }
}

// MARK: - Pure Policy & Revalidation Helpers

/// Returns whether an established non-LAN session should opportunistically probe and upgrade to LAN
/// on the current local Wi-Fi network.
///
/// Strictly honors single-route locks (`relayOnly`, `tailscaleOnly`), remote-first preferences
/// (`relayFirst`, `tailscaleFirst`, or `follow` with PC `relay`/`tailscale`), and PC `lanEnabled`.
func isLanUpgradeDesired(
    session: GatewaySession,
    connectedRouteKind: RouteKind?,
    networkKey: String
) -> Bool {
    guard let connectedRouteKind, connectedRouteKind != .lan else { return false }
    guard networkKey != CELLULAR_NETWORK_KEY else { return false }
    guard session.allowsRoute(.lan) else { return false }
    switch session.preferredRoute {
    case "lan", "auto":
        return true
    default:
        return false
    }
}

/// Selects LAN URLs eligible for background upgrade preflight.
/// - Same-subnet addresses always run first.
/// - `"lan"` allows routed saved LAN URLs after same-subnet + mDNS.
/// - `"auto"` also allows up to 2 saved routed LAN URLs when no same-subnet LAN address matches,
///   strictly within the bounded 4s preflight budget.
func lanUpgradeCandidateUrls(
    session: GatewaySession,
    isSameSubnet: (String) -> Bool
) -> LanUpgradeCandidates {
    var distinct: [String] = []
    var seen = Set<String>()
    for url in session.lanUrls where seen.insert(url).inserted {
        distinct.append(url)
    }
    let nearby = distinct.filter { isSameSubnet($0) }
    let other = distinct.filter { !isSameSubnet($0) }
    let routed: [String]
    if session.preferredRoute == "lan" {
        routed = other
    } else if session.preferredRoute == "auto" && nearby.isEmpty {
        routed = Array(other.prefix(2))
    } else {
        routed = []
    }
    return LanUpgradeCandidates(sameSubnetUrls: nearby, routedFallbackUrls: routed)
}

/// Re-validates a standby candidate captured during a parallel roam probe (or LAN preflight)
/// against the latest persisted session, route mode, PC route policy, active network key,
/// and relay credentials before committing a cutover. Returns `nil` if any prerequisite changed.
func revalidateStandbyCandidate(
    latest: GatewaySession?,
    verified: GatewaySession,
    currentNetworkKey: String
) -> GatewaySession? {
    guard let latest else { return nil }
    guard !latest.cookie.isEmpty, latest.cookie == verified.cookie else { return nil }
    guard let latestFp = latest.fingerprint, latestFp == verified.fingerprint else { return nil }
    let kind = verified.routeKind
    if kind == .lan && currentNetworkKey == CELLULAR_NETWORK_KEY { return nil }
    guard latest.allowsRoute(kind) else { return nil }

    let resolvedRelay: RelayEndpoint?
    switch kind {
    case .relay:
        guard let targetId = verified.relayRoute?.id else { return nil }
        if latest.quarantinedRelays.contains(where: { $0.id == targetId }) { return nil }
        guard let liveRelay = latest.relays.first(where: { endpoint in
            endpoint.id == targetId
                && !(endpoint.deviceId ?? "").isEmpty
                && !(endpoint.deviceSecret ?? "").isEmpty
        }) else {
            return nil
        }
        resolvedRelay = liveRelay
    case .lan, .tailscale:
        resolvedRelay = nil
    }

    let resolvedLan: String?
    if kind == .lan {
        guard let lanUrl = verified.lanRoute,
              let parsed = parseSafeHttpsOriginURL(lanUrl),
              isPrivateIp(parsed.host ?? "")
        else {
            return nil
        }
        resolvedLan = lanUrl
    } else {
        resolvedLan = nil
    }

    var mergedLanUrls: [String] = []
    var seenLan = Set<String>()
    for url in verified.lanUrls + latest.lanUrls where seenLan.insert(url).inserted {
        mergedLanUrls.append(url)
        if mergedLanUrls.count >= 12 { break }
    }

    var updated = latest
    updated.identityOrigin = displayedGateway(latest)
    updated.lanRoute = resolvedLan
    updated.relayRoute = resolvedRelay
    updated.useFallback = (kind == .tailscale) ? verified.useFallback : latest.useFallback
    updated.lanUrls = mergedLanUrls
    return updated
}

// MARK: - PhoneRoamingCoordinator

/// Pure, single-threaded automatic route roaming & upgrade coordinator shared symmetrically
/// with Android (`PhoneRoamingCoordinator.kt`).
final class PhoneRoamingCoordinator {
    static let lanSameSubnetVerifyMs: Int64 = 2_500
    static let lanSameSubnetStandbyDelayMs: Int64 = 1_000
    static let lanCrossSubnetVerifyMs: Int64 = 1_200
    static let remoteRoamStandbyDelayMs: Int64 = 1_500
    static let remoteRoamMaxWaitMs: Int64 = 4_500
    static let remoteRoamInflightGraceMs: Int64 = 3_000
    static let remoteRoamInflightHardCapMs: Int64 = 12_000
    static let lanUpgradeSettleMs: Int64 = 1_200
    static let lanUpgradeProbeBudgetMs: Int64 = 2_000
    static let lanUpgradeRoutedBudgetMs: Int64 = 1_200
    static let lanUpgradeTotalBudgetMs: Int64 = 4_000
    static let lanUpgradeRouteRefreshBudgetMs: Int64 = 1_500
    static let lanUpgradeMaxCandidates: Int = 4
    static let minUpgradeDwellMs: Int64 = 15_000
    static let flapWindowMs: Int64 = 20_000
    static let transientUnreachableInitialBackoffMs: Int64 = 3_000
    static let initialBackoffMs: Int64 = 30_000
    static let maxBackoffMs: Int64 = 120_000
    static let inflightDeferRetryMs: Int64 = 3_000

    static func nextBackoffMs(currentMs: Int64, initialMs: Int64, maxMs: Int64) -> Int64 {
        if currentMs <= 0 { return initialMs }
        return min(currentMs * 2, maxMs)
    }

    static func nextTransientUnreachableBackoffMs(currentMs: Int64) -> Int64 {
        if currentMs <= 0 { return transientUnreachableInitialBackoffMs }
        if currentMs < 12_000 { return 12_000 }
        if currentMs < initialBackoffMs { return initialBackoffMs }
        return min(currentMs * 2, maxBackoffMs)
    }

    private let clock: PhoneClock

    private(set) var roamGeneration: Int64 = 0
    private(set) var upgradeGeneration: Int64 = 0
    private(set) var upgradeInFlight: Bool = false
    private(set) var lastTopologyChangeAtMs: Int64? = nil
    private(set) var lastLanCutoffAtMs: Int64? = nil
    private(set) var lastStandbyProbeAtMs: Int64? = nil
    private(set) var lastUpgradeProbeAtMs: Int64? = nil
    private(set) var lastUpgradeSwitchAtMs: Int64? = nil
    private(set) var lastUpgradeResult: String = "idle"
    private(set) var lastUpgradeDeferredReason: String? = nil
    private(set) var flapCount: Int = 0

    private var lastNetworkKey: String? = nil
    private var networkEnteredElapsedMs: Int64
    private var lastUpgradeSwitchElapsedMs: Int64? = nil
    private var lastUpgradeSwitchNetworkKey: String? = nil

    private var probeBackoffNetworkKey: String? = nil
    private var probeBackoffMs: Int64 = 0
    private var probeBlockedUntilElapsedMs: Int64 = 0

    private var flapBackoffNetworkKey: String? = nil
    private var flapBackoffMs: Int64 = 0
    private var flapBlockedUntilElapsedMs: Int64 = 0

    init(clock: PhoneClock = SystemPhoneClock.shared) {
        self.clock = clock
        self.networkEnteredElapsedMs = clock.elapsedRealtime()
    }

    func evaluateTopologyChange(
        hasConnectedSocket: Bool,
        activeRouteKind: RouteKind?,
        routeMode: PhoneRouteMode,
        currentNetworkKey: String,
        isActiveLanOnCurrentSubnet: Bool,
        reason: String = "network_changed",
        allowsRemoteFallback: Bool = false
    ) -> TopologyChangeDecision {
        let nowElapsed = clock.elapsedRealtime()
        lastTopologyChangeAtMs = clock.currentTimeMillis()
        roamGeneration += 1
        onNetworkKeyObserved(currentNetworkKey, nowElapsed: nowElapsed)

        let hasLocalTransport = currentNetworkKey != CELLULAR_NETWORK_KEY
        guard hasConnectedSocket, let activeRouteKind else {
            return .tearDownAndReconnect(reason: reason)
        }

        switch activeRouteKind {
        case .lan:
            if !hasLocalTransport {
                lastLanCutoffAtMs = clock.currentTimeMillis()
                _ = invalidateUpgrade()
                return .immediateCutoffAndReconnect(reason: "lan_cellular_cutoff")
            }
            if routeMode != .lanOnly && allowsRemoteFallback {
                _ = invalidateUpgrade()
                if !isActiveLanOnCurrentSubnet {
                    return .verifyRemoteWithParallelStandby(
                        standbyDelayMs: 0,
                        maxWaitMs: Self.lanCrossSubnetVerifyMs,
                        scheduleLanUpgradeOnConfirm: false
                    )
                }
                return .verifyRemoteWithParallelStandby(
                    standbyDelayMs: Self.lanSameSubnetStandbyDelayMs,
                    maxWaitMs: Self.lanSameSubnetVerifyMs,
                    scheduleLanUpgradeOnConfirm: false
                )
            }
            if isActiveLanOnCurrentSubnet {
                return .verifyExistingLan(timeoutMs: Self.lanSameSubnetVerifyMs)
            }
            return .verifyExistingLan(timeoutMs: Self.lanCrossSubnetVerifyMs)

        case .relay, .tailscale:
            _ = invalidateUpgrade()
            return .verifyRemoteWithParallelStandby(
                standbyDelayMs: Self.remoteRoamStandbyDelayMs,
                maxWaitMs: Self.remoteRoamMaxWaitMs,
                scheduleLanUpgradeOnConfirm: hasLocalTransport
            )
        }
    }

    func onNetworkKeyObserved(_ currentNetworkKey: String, nowElapsed: Int64? = nil) {
        let now = nowElapsed ?? clock.elapsedRealtime()
        if lastNetworkKey != currentNetworkKey {
            lastNetworkKey = currentNetworkKey
            networkEnteredElapsedMs = now
            if let switchNet = lastUpgradeSwitchNetworkKey, switchNet != currentNetworkKey {
                lastUpgradeSwitchElapsedMs = nil
                lastUpgradeSwitchNetworkKey = nil
            }
            if probeBackoffNetworkKey != currentNetworkKey {
                probeBackoffNetworkKey = nil
                probeBackoffMs = 0
                probeBlockedUntilElapsedMs = 0
            }
            _ = invalidateUpgrade()
        }
    }

    func recordForeignLanPinObserved(_ networkKey: String) {
        guard networkKey != CELLULAR_NETWORK_KEY else { return }
        let now = clock.elapsedRealtime()
        onNetworkKeyObserved(networkKey, nowElapsed: now)
        applyProbeFailureBackoff(
            networkKey: networkKey,
            now: now,
            resultTag: "pin_mismatch_skipped",
            transientUnreachable: false
        )
    }

    func recordStandbyProbeStarted() {
        lastStandbyProbeAtMs = clock.currentTimeMillis()
    }

    func recordLanCutoff() {
        lastLanCutoffAtMs = clock.currentTimeMillis()
    }

    func onNewLanAddressesAvailable(_ networkKey: String) {
        if probeBackoffNetworkKey == networkKey {
            probeBackoffNetworkKey = nil
            probeBackoffMs = 0
            probeBlockedUntilElapsedMs = 0
        }
    }

    func onManualReconnect() {
        roamGeneration += 1
        _ = invalidateUpgrade()
        probeBackoffNetworkKey = nil
        probeBackoffMs = 0
        probeBlockedUntilElapsedMs = 0
        flapBackoffNetworkKey = nil
        flapBackoffMs = 0
        flapBlockedUntilElapsedMs = 0
        flapCount = 0
        lastUpgradeDeferredReason = nil
    }

    func resetForPairingChange() {
        onManualReconnect()
        lastNetworkKey = nil
        lastUpgradeSwitchElapsedMs = nil
        lastUpgradeSwitchNetworkKey = nil
        lastUpgradeResult = "idle"
    }

    @discardableResult
    func invalidateUpgrade() -> Int64 {
        upgradeGeneration += 1
        upgradeInFlight = false
        return upgradeGeneration
    }

    /// Records a socket disconnection to detect short-lived LAN flap loops after an upgrade switch.
    /// Returns `true` if a flap penalty was recorded.
    @discardableResult
    func onSocketDisconnected(routeKind: RouteKind?, networkKey: String, reason: String) -> Bool {
        guard routeKind == .lan else { return false }
        if reason == "manual_reconnect" || reason == "route_policy" || reason == "background"
            || reason == "lan_cellular_cutoff" || reason == "renewal"
        {
            return false
        }
        guard let switchAt = lastUpgradeSwitchElapsedMs,
              let switchNet = lastUpgradeSwitchNetworkKey
        else {
            return false
        }
        let now = clock.elapsedRealtime()
        let delta = now - switchAt
        if switchNet == networkKey && delta >= 0 && delta <= Self.flapWindowMs {
            flapCount += 1
            flapBackoffNetworkKey = networkKey
            flapBackoffMs = Self.nextBackoffMs(
                currentMs: flapBackoffMs,
                initialMs: Self.initialBackoffMs,
                maxMs: Self.maxBackoffMs
            )
            flapBlockedUntilElapsedMs = now + flapBackoffMs
            lastUpgradeResult = "flap_backoff"
            lastUpgradeDeferredReason = "flap_backoff"
            return true
        }
        return false
    }

    func planLanUpgrade(
        session: GatewaySession,
        connectedRouteKind: RouteKind?,
        networkKey: String,
        pairingGeneration: Int64,
        defaultNetworkBlocked: Bool,
        hasSecurityBlock: Bool,
        hasInFlightProtectedWork: Bool
    ) -> LanUpgradePlan {
        if defaultNetworkBlocked { return .skip(reason: "network_blocked") }
        if hasSecurityBlock { return .skip(reason: "security_blocked") }

        let now = clock.elapsedRealtime()
        onNetworkKeyObserved(networkKey, nowElapsed: now)

        if !isLanUpgradeDesired(session: session, connectedRouteKind: connectedRouteKind, networkKey: networkKey) {
            return .skip(reason: "policy_ineligible")
        }
        if upgradeInFlight { return .skip(reason: "already_probing") }

        let settleRemaining = (networkEnteredElapsedMs + Self.lanUpgradeSettleMs) - now
        if settleRemaining > 0 {
            return .delay(delayMs: settleRemaining, reason: "wifi_settle")
        }

        if let switchAt = lastUpgradeSwitchElapsedMs {
            let dwellRemaining = (switchAt + Self.minUpgradeDwellMs) - now
            if dwellRemaining > 0 {
                return .delay(delayMs: dwellRemaining, reason: "min_dwell")
            }
        }

        if flapBackoffNetworkKey == networkKey && now < flapBlockedUntilElapsedMs {
            lastUpgradeResult = "flap_backoff"
            lastUpgradeDeferredReason = "flap_backoff"
            return .delay(delayMs: flapBlockedUntilElapsedMs - now, reason: "flap_backoff")
        }

        if probeBackoffNetworkKey == networkKey && now < probeBlockedUntilElapsedMs {
            return .delay(delayMs: probeBlockedUntilElapsedMs - now, reason: "probe_backoff")
        }

        if hasInFlightProtectedWork {
            lastUpgradeResult = "deferred_inflight_write"
            lastUpgradeDeferredReason = "inflight_write"
            return .delay(delayMs: Self.inflightDeferRetryMs, reason: "inflight_write")
        }

        upgradeGeneration += 1
        upgradeInFlight = true
        lastUpgradeProbeAtMs = clock.currentTimeMillis()
        lastUpgradeResult = "probing"
        lastUpgradeDeferredReason = nil
        return .probeNow(
            token: UpgradeProbeToken(
                upgradeGeneration: upgradeGeneration,
                pairingGeneration: pairingGeneration,
                networkKey: networkKey,
                startedAtElapsedMs: now
            )
        )
    }

    func evaluateLanUpgradeOutcome(
        token: UpgradeProbeToken,
        outcome: LanUpgradeProbeOutcome,
        currentPairingGeneration: Int64,
        currentNetworkKey: String,
        currentSession: GatewaySession?,
        connectedRouteKind: RouteKind?,
        sameSourceSocket: Bool,
        hasInFlightProtectedWork: Bool
    ) -> LanUpgradeCommitDecision {
        if token.upgradeGeneration != upgradeGeneration {
            // An older generation callback arriving after a newer probe started must NEVER clear
            // upgradeInFlight of the newer probe.
            return .ignoreStale(reason: "stale_generation_or_socket")
        }
        // Current generation owns the active slot: always release upgradeInFlight before checking
        // network/pairing/socket staleness so a mid-probe IPv4 -> IPv4+IPv6 transition never wedges.
        upgradeInFlight = false
        let now = clock.elapsedRealtime()
        if currentNetworkKey != token.networkKey {
            onNetworkKeyObserved(currentNetworkKey, nowElapsed: now)
            return .ignoreStale(reason: "stale_generation_or_socket")
        }
        if token.pairingGeneration != currentPairingGeneration || !sameSourceSocket {
            return .ignoreStale(reason: "stale_generation_or_socket")
        }

        switch outcome {
        case .cancelled:
            return .ignoreStale(reason: "cancelled")

        case .pinMismatchSkipped:
            applyProbeFailureBackoff(networkKey: token.networkKey, now: now, resultTag: "pin_mismatch_skipped", transientUnreachable: false)
            return .ignoreStale(reason: "pin_mismatch_skipped")

        case .authRejected(let reason):
            applyProbeFailureBackoff(networkKey: token.networkKey, now: now, resultTag: "auth_rejected", transientUnreachable: false)
            return .ignoreStale(reason: reason)

        case .unreachable(let reason):
            applyProbeFailureBackoff(networkKey: token.networkKey, now: now, resultTag: "failed", transientUnreachable: true)
            return .ignoreStale(reason: reason)

        case .authenticated(let verifiedSession):
            guard let active = currentSession,
                  active.cookie == verifiedSession.cookie,
                  isLanUpgradeDesired(session: active, connectedRouteKind: connectedRouteKind, networkKey: currentNetworkKey)
            else {
                return .ignoreStale(reason: "policy_or_session_changed")
            }
            if hasInFlightProtectedWork {
                lastUpgradeResult = "deferred_inflight_write"
                lastUpgradeDeferredReason = "inflight_write"
                return .deferInFlight(delayMs: Self.inflightDeferRetryMs, reason: "inflight_write")
            }
            probeBackoffNetworkKey = nil
            probeBackoffMs = 0
            probeBlockedUntilElapsedMs = 0
            lastUpgradeSwitchElapsedMs = now
            lastUpgradeSwitchNetworkKey = currentNetworkKey
            lastUpgradeSwitchAtMs = clock.currentTimeMillis()
            lastUpgradeResult = "switched"
            lastUpgradeDeferredReason = nil
            return .commitSwitch(target: verifiedSession)
        }
    }

    private func applyProbeFailureBackoff(
        networkKey: String,
        now: Int64,
        resultTag: String,
        transientUnreachable: Bool = false
    ) {
        probeBackoffNetworkKey = networkKey
        if transientUnreachable {
            probeBackoffMs = Self.nextTransientUnreachableBackoffMs(currentMs: probeBackoffMs)
        } else {
            probeBackoffMs = Self.nextBackoffMs(
                currentMs: probeBackoffMs,
                initialMs: Self.initialBackoffMs,
                maxMs: Self.maxBackoffMs
            )
        }
        probeBlockedUntilElapsedMs = now + probeBackoffMs
        lastUpgradeResult = resultTag
        lastUpgradeDeferredReason = resultTag
    }

    func cooldownRemainingMs(networkKey: String) -> Int64 {
        let now = clock.elapsedRealtime()
        let probeWait: Int64 = probeBackoffNetworkKey == networkKey ? max(0, probeBlockedUntilElapsedMs - now) : 0
        let flapWait: Int64 = flapBackoffNetworkKey == networkKey ? max(0, flapBlockedUntilElapsedMs - now) : 0
        let dwellWait: Int64 = lastUpgradeSwitchElapsedMs.map { max(0, ($0 + Self.minUpgradeDwellMs) - now) } ?? 0
        return max(probeWait, max(flapWait, dwellWait))
    }

    func diagnosticsDictionary(
        networkKey: String,
        vpnActive: Bool,
        connectedRouteKind: String?
    ) -> [String: Any] {
        var dict: [String: Any] = [
            "networkKey": networkKey,
            "vpnActive": vpnActive,
            "connectedRouteKind": connectedRouteKind ?? NSNull(),
            "roamGeneration": roamGeneration,
            "upgradeGeneration": upgradeGeneration,
            "upgradeInFlight": upgradeInFlight,
            "lastUpgradeResult": lastUpgradeResult,
            "flapCount": flapCount,
            "cooldownRemainingMs": cooldownRemainingMs(networkKey: networkKey),
        ]
        if let v = lastTopologyChangeAtMs { dict["lastTopologyChangeAtMs"] = v }
        if let v = lastLanCutoffAtMs { dict["lastLanCutoffAtMs"] = v }
        if let v = lastStandbyProbeAtMs { dict["lastStandbyProbeAtMs"] = v }
        if let v = lastUpgradeProbeAtMs { dict["lastUpgradeProbeAtMs"] = v }
        if let v = lastUpgradeSwitchAtMs { dict["lastUpgradeSwitchAtMs"] = v }
        if let v = lastUpgradeDeferredReason { dict["lastUpgradeDeferredReason"] = v }
        return dict
    }
}

/// Actor-owned slot tracking the active LAN upgrade probe by exact object identity and generation
/// so a late callback from an older probe can never clear or overwrite a newer active probe.
final class LanUpgradeProbeSlot {
    private(set) var activeProbe: PhoneRouteProbe?
    private(set) var activeGeneration: Int64 = -1

    func register(probe: PhoneRouteProbe, generation: Int64) {
        activeProbe = probe
        activeGeneration = generation
    }

    @discardableResult
    func releaseIfOwned(probe: PhoneRouteProbe, generation: Int64) -> Bool {
        guard activeProbe === probe, activeGeneration == generation else {
            return false
        }
        activeProbe = nil
        activeGeneration = -1
        return true
    }

    func cancelAll() {
        activeProbe?.cancel()
        activeProbe = nil
        activeGeneration = -1
    }
}

/// Decides whether the engine should immediately re-enter `scheduleLanUpgradeCheckLocked` after an
/// `.ignoreStale` LAN upgrade outcome (e.g. mid-probe `IPv4 -> IPv4+IPv6`, cancelled probe, or
/// transient failure) so bounded settle/backoff retry is armed without interfering with a newer
/// in-flight probe or an already armed timer.
func shouldRescheduleLanUpgradeAfterIgnoreStale(
    socketConnected: Bool,
    socketOpened: Bool,
    shouldMaintainSocket: Bool,
    defaultNetworkBlocked: Bool,
    hasSecurityBlock: Bool,
    connectedRouteKind: RouteKind?,
    activeSocketCookie: String?,
    latestSession: GatewaySession?,
    currentNetworkKey: String,
    hasScheduledTimer: Bool,
    upgradeInFlight: Bool
) -> Bool {
    guard socketConnected, socketOpened, shouldMaintainSocket else { return false }
    guard !defaultNetworkBlocked, !hasSecurityBlock else { return false }
    guard let connectedRouteKind, connectedRouteKind != .lan else { return false }
    guard !hasScheduledTimer, !upgradeInFlight else { return false }
    guard let latestSession, let activeSocketCookie, latestSession.cookie == activeSocketCookie else {
        return false
    }
    return isLanUpgradeDesired(
        session: latestSession,
        connectedRouteKind: connectedRouteKind,
        networkKey: currentNetworkKey
    )
}
