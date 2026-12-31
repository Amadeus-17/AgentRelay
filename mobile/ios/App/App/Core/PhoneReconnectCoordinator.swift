import Foundation

// MARK: - Injectable Monotonic + Wall Clock

/// Injectable monotonic + wall clock used by reconnect & backoff decisions so
/// foreground/background transitions, network changes, auth recovery, and late
/// responses can be deterministically replayed without real timers or sockets.
protocol PhoneClock {
    func elapsedRealtime() -> Int64
    func currentTimeMillis() -> Int64
}

struct SystemPhoneClock: PhoneClock {
    static let shared = SystemPhoneClock()

    init() {}

    func elapsedRealtime() -> Int64 {
        Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }

    func currentTimeMillis() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1_000)
    }
}

// MARK: - Failure Classification & Backoff

enum PhoneFailureKind: Equatable {
    case pinMismatch
    case pairingUpgradeRequired
    case sessionUnauthorized
    case devicePaused
    case relayAuthUnauthorized
    case noAvailableRoute
    case transientIO
}

func nextRelayAuthBackgroundBackoff(_ currentBackoffMs: Int64) -> Int64 {
    max(5_000, min(currentBackoffMs * 2, 60_000))
}

func classifyPhoneConnectFailure(
    error: Error? = nil,
    unauthorizedHttp: Bool = false,
    closeCode: Int? = nil,
    closeReason: String? = nil
) -> PhoneFailureKind {
    if unauthorizedHttp || closeCode == 1008 {
        return .sessionUnauthorized
    }
    if ((error as? GatewayError)?.kind == "LAN_PIN_MISMATCH")
        || isPinMismatchError(error)
        || closeReason == "pin"
    {
        return .pinMismatch
    }
    if ((error as? GatewayError)?.kind == "PAIRING_UPGRADE_REQUIRED")
        || (error is PairingUpgradeRequiredError)
    {
        return .pairingUpgradeRequired
    }
    if (error as? GatewayError)?.kind == "NO_AVAILABLE_ROUTE" {
        return .noAvailableRoute
    }
    if ((error as? GatewayError)?.kind == "DEVICE_PAUSED")
        || closeReason == "device_paused"
        || (closeCode == 1013 && closeReason == "Device paused")
    {
        return .devicePaused
    }
    if ((error as? GatewayError)?.kind == "RELAY_AUTH_FAILED")
        || isRelayAuthUnauthorizedError(error)
        || closeReason == "relay_auth"
    {
        return .relayAuthUnauthorized
    }
    return .transientIO
}

// MARK: - Reconnect Decisions

enum PhoneReconnectDecision: Equatable {
    /// A stale callback from an older generation/network topology; ignore without mutating current state.
    case ignoreStale
    /// Explicit HTTP 401 / WS 1008 session revocation: clear saved session cookie cleanly.
    case clearUnauthorizedSession
    /// Certificate pin mismatch or pairing upgrade required: stop automatic retries and never auto-trust.
    case blockSecurity(kind: String, message: String, blockBackgroundUntilForeground: Bool)
    /// Pairing identity is valid, but all saved routes are quarantined or unavailable; preserve pairing without wiping.
    case holdNoAvailableRoute(message: String)
    /// Schedule/perform reconnect after `delayMs` while preserving pairing and existing outbox receipts.
    case retryAfter(delayMs: Int64, markFailedRoute: Bool, cause: String, immediateHealthyRetry: Bool = false)
    /// No reconnect action needed right now (for example, default network is blocked or no socket is wanted).
    case noAction
}

// MARK: - Attempt Binder

/// Production handle binding an in-flight connection attempt or WebSocket to the exact
/// generation active when it was initiated. Callbacks MUST report through their captured
/// `BoundAttempt` rather than reading `coordinator.currentGeneration()` on arrival.
final class PhoneAttemptBinder {
    let coordinator: PhoneReconnectCoordinator

    init(coordinator: PhoneReconnectCoordinator) {
        self.coordinator = coordinator
    }

    struct BoundAttempt {
        let generation: Int64
        private let coordinator: PhoneReconnectCoordinator

        fileprivate init(generation: Int64, coordinator: PhoneReconnectCoordinator) {
            self.generation = generation
            self.coordinator = coordinator
        }

        func isCurrent() -> Bool {
            generation == coordinator.currentGeneration()
        }

        func onOpen() -> Bool {
            coordinator.onSocketOpened(generation: generation)
        }

        func onConnectError(
            error: Error?,
            unauthorizedHttp: Bool = false
        ) -> PhoneReconnectDecision {
            coordinator.onConnectFailure(
                generation: generation,
                error: error,
                unauthorizedHttp: unauthorizedHttp
            )
        }

        func onSocketClosed(
            unauthorizedHttp: Bool = false,
            closeCode: Int? = nil,
            closeReason: String? = nil,
            socketWasOpened: Bool,
            error: Error? = nil
        ) -> PhoneReconnectDecision {
            coordinator.onSocketClosed(
                generation: generation,
                kind: classifyPhoneConnectFailure(
                    error: error,
                    unauthorizedHttp: unauthorizedHttp,
                    closeCode: closeCode,
                    closeReason: closeReason
                ),
                socketWasOpened: socketWasOpened,
                reason: closeReason ?? ""
            )
        }
    }

    func captureAttempt() -> BoundAttempt {
        BoundAttempt(generation: coordinator.currentGeneration(), coordinator: coordinator)
    }

    @discardableResult
    func invalidate() -> Int64 {
        coordinator.invalidateInFlight()
    }
}

// MARK: - PhoneReconnectCoordinator

/// Pure, single-threaded reconnect decision state machine.
/// Owns failure classification reactions, backoff progression, security blocks, and generation gating
/// for out-of-order late responses.
final class PhoneReconnectCoordinator {
    static let initialBackoffMs: Int64 = 1_000
    static let maxTransientBackoffMs: Int64 = 30_000
    static let recentResumeWindowMs: Int64 = 5_000

    private let clock: PhoneClock

    private(set) var uiForeground: Bool = false
    private(set) var backgroundActive: Bool = false
    private(set) var defaultNetworkBlocked: Bool = false
    private(set) var attemptGeneration: Int64 = 0
    private(set) var backgroundBackoffMs: Int64 = PhoneReconnectCoordinator.initialBackoffMs
    private(set) var securityBlockKind: String? = nil
    private(set) var holdingNoAvailableRoute: Bool = false
    private(set) var relayAuthRecovering: Bool = false
    private(set) var connectedSinceElapsedMs: Int64? = nil
    private(set) var lastReturnElapsedMs: Int64? = nil

    init(clock: PhoneClock = SystemPhoneClock.shared) {
        self.clock = clock
    }

    func currentGeneration() -> Int64 { attemptGeneration }

    @discardableResult
    func invalidateInFlight() -> Int64 {
        attemptGeneration += 1
        connectedSinceElapsedMs = nil
        return attemptGeneration
    }

    func setBackgroundActive(_ active: Bool) {
        backgroundActive = active
    }

    func setDefaultNetworkBlocked(_ blocked: Bool) {
        defaultNetworkBlocked = blocked
        if !blocked {
            backgroundBackoffMs = Self.initialBackoffMs
        }
    }

    func clearSecurityBlock() {
        securityBlockKind = nil
    }

    func resetForNewPairing() {
        attemptGeneration += 1
        backgroundBackoffMs = Self.initialBackoffMs
        securityBlockKind = nil
        holdingNoAvailableRoute = false
        relayAuthRecovering = false
        connectedSinceElapsedMs = nil
    }

    /// Updates foreground lifecycle state. Resets transient background backoff and clears relay-auth
    /// recovery throttling without ever auto-clearing a pin-mismatch / upgrade security block.
    func onForegroundEntered() {
        uiForeground = true
        defaultNetworkBlocked = false
        lastReturnElapsedMs = clock.elapsedRealtime()
        backgroundBackoffMs = Self.initialBackoffMs
        holdingNoAvailableRoute = false
        relayAuthRecovering = false
    }

    func onBackgroundEntered() {
        uiForeground = false
    }

    func onNetworkChanged() -> PhoneReconnectDecision {
        attemptGeneration += 1
        backgroundBackoffMs = Self.initialBackoffMs
        connectedSinceElapsedMs = nil
        holdingNoAvailableRoute = false
        if let kind = securityBlockKind {
            return .blockSecurity(
                kind: kind,
                message: Self.securityMessage(kind),
                blockBackgroundUntilForeground: !uiForeground && backgroundActive
            )
        }
        if defaultNetworkBlocked { return .noAction }
        if !uiForeground && !backgroundActive { return .noAction }
        return .retryAfter(
            delayMs: 0,
            markFailedRoute: false,
            cause: "network_changed",
            immediateHealthyRetry: false
        )
    }

    func onAuthorizationRestored() -> PhoneReconnectDecision {
        backgroundBackoffMs = Self.initialBackoffMs
        relayAuthRecovering = false
        holdingNoAvailableRoute = false
        if let kind = securityBlockKind {
            return .blockSecurity(
                kind: kind,
                message: Self.securityMessage(kind),
                blockBackgroundUntilForeground: !uiForeground && backgroundActive
            )
        }
        if defaultNetworkBlocked { return .noAction }
        if !uiForeground && !backgroundActive { return .noAction }
        return .retryAfter(
            delayMs: 0,
            markFailedRoute: false,
            cause: "auth_restored",
            immediateHealthyRetry: false
        )
    }

    func onSocketOpened(generation: Int64) -> Bool {
        guard generation == attemptGeneration else { return false }
        connectedSinceElapsedMs = clock.elapsedRealtime()
        backgroundBackoffMs = Self.initialBackoffMs
        relayAuthRecovering = false
        holdingNoAvailableRoute = false
        return true
    }

    func onSocketClosed(
        generation: Int64,
        kind: PhoneFailureKind,
        socketWasOpened: Bool,
        reason: String = ""
    ) -> PhoneReconnectDecision {
        guard generation == attemptGeneration else { return .ignoreStale }
        let now = clock.elapsedRealtime()
        let healthyDuration = connectedSinceElapsedMs.map { now - $0 } ?? -1
        let retryImmediately = socketWasOpened && healthyDuration >= LinkHeartbeat.probeIntervalMs
        let justResumed: Bool
        if let lastReturn = lastReturnElapsedMs {
            let delta = now - lastReturn
            justResumed = delta >= 0 && delta < Self.recentResumeWindowMs
        } else {
            justResumed = false
        }
        connectedSinceElapsedMs = nil

        switch kind {
        case .sessionUnauthorized:
            return .clearUnauthorizedSession

        case .pinMismatch:
            securityBlockKind = "LAN_PIN_MISMATCH"
            return .blockSecurity(
                kind: "LAN_PIN_MISMATCH",
                message: Self.securityMessage("LAN_PIN_MISMATCH"),
                blockBackgroundUntilForeground: !uiForeground && backgroundActive
            )

        case .pairingUpgradeRequired:
            securityBlockKind = "PAIRING_UPGRADE_REQUIRED"
            return .blockSecurity(
                kind: "PAIRING_UPGRADE_REQUIRED",
                message: Self.securityMessage("PAIRING_UPGRADE_REQUIRED"),
                blockBackgroundUntilForeground: !uiForeground && backgroundActive
            )

        case .noAvailableRoute:
            holdingNoAvailableRoute = true
            return .holdNoAvailableRoute(
                message: "已配对，暂无可用线路，请更新连接地址或重新扫码。"
            )

        case .relayAuthUnauthorized:
            relayAuthRecovering = true
            backgroundBackoffMs = nextRelayAuthBackgroundBackoff(backgroundBackoffMs)
            let effectiveReason = reason.isEmpty ? "relay_auth" : reason
            let markFailed = shouldMarkFailedRoute(
                reason: effectiveReason,
                parked: !uiForeground || justResumed,
                established: socketWasOpened
            )
            return .retryAfter(
                delayMs: backgroundBackoffMs,
                markFailedRoute: markFailed,
                cause: "relay_auth",
                immediateHealthyRetry: false
            )

        case .devicePaused, .transientIO:
            let effectiveReason = reason.isEmpty
                ? (kind == .devicePaused ? "device_paused" : "io")
                : reason
            let markFailed = shouldMarkFailedRoute(
                reason: effectiveReason,
                parked: !uiForeground || justResumed,
                established: socketWasOpened
            )
            if retryImmediately {
                return .retryAfter(
                    delayMs: 0,
                    markFailedRoute: markFailed,
                    cause: effectiveReason,
                    immediateHealthyRetry: true
                )
            } else {
                backgroundBackoffMs = min(backgroundBackoffMs * 2, Self.maxTransientBackoffMs)
                return .retryAfter(
                    delayMs: backgroundBackoffMs,
                    markFailedRoute: markFailed,
                    cause: effectiveReason,
                    immediateHealthyRetry: false
                )
            }
        }
    }

    func onConnectFailure(
        generation: Int64,
        error: Error?,
        unauthorizedHttp: Bool = false
    ) -> PhoneReconnectDecision {
        onSocketClosed(
            generation: generation,
            kind: classifyPhoneConnectFailure(error: error, unauthorizedHttp: unauthorizedHttp),
            socketWasOpened: false
        )
    }

    private static func securityMessage(_ kind: String) -> String {
        switch kind {
        case "PAIRING_UPGRADE_REQUIRED":
            return "请重新扫码配对。"
        default:
            return "电脑证书指纹不符，连接已拒绝。"
        }
    }
}

// MARK: - LinkHeartbeat

/// All times are monotonic milliseconds (`elapsedRealtime`). Only the socket owner advances this clock.
final class LinkHeartbeat {
    enum Action: Equatable {
        case skip
        case ping
        case expired
    }

    static let probeIntervalMs: Int64 = 6_000
    static let entryCheckMs: Int64 = 6_000
    static let foregroundCadenceMs: Int64 = 20_000
    static let backgroundTailnetMs: Int64 = 12_000
    static let backgroundLanMs: Int64 = 20_000
    static let passiveCadenceMs: Int64 = 55_000

    private var probes: Int = 0
    private var lastProbeAt: Int64? = nil
    private var entryAt: Int64? = nil

    init() {}

    func isWaiting() -> Bool { probes > 0 }
    func isConfirming() -> Bool { probes >= 2 }

    func reset() {
        probes = 0
        lastProbeAt = nil
        entryAt = nil
    }

    func backgroundEntered(now: Int64) {
        entryAt = now
    }

    func reply() {
        probes = 0
        lastProbeAt = nil
    }

    func probed(now: Int64) {
        reset()
        lastProbeAt = now
        probes = 1
    }

    private func idleInterval(background: Bool, tailnet: Bool, maintained: Bool) -> Int64 {
        if !background { return Self.foregroundCadenceMs }
        if !maintained { return Self.passiveCadenceMs }
        return tailnet ? Self.backgroundTailnetMs : Self.backgroundLanMs
    }

    func dueIn(
        now: Int64,
        lastFrameAt: Int64?,
        background: Bool,
        tailnet: Bool = true,
        maintained: Bool = true
    ) -> Int64 {
        if let probe = lastProbeAt {
            let remaining = Self.probeIntervalMs - (now - probe)
            return max(0, min(remaining, Self.probeIntervalMs))
        }
        let interval = idleInterval(background: background, tailnet: tailnet, maintained: maintained)
        let idle = lastFrameAt.map { max(0, now - $0) } ?? interval
        let remaining = max(0, interval - idle)
        guard let entry = entryAt, background && maintained && tailnet else {
            return remaining
        }
        return min(remaining, max(0, entry + Self.entryCheckMs - now))
    }

    func check(
        now: Int64,
        lastFrameAt: Int64?,
        background: Bool,
        networkBlocked: Bool = false,
        tailnet: Bool = true,
        maintained: Bool = true
    ) -> Action {
        if networkBlocked { return .skip }
        if dueIn(now: now, lastFrameAt: lastFrameAt, background: background, tailnet: tailnet, maintained: maintained) > 0 {
            return .skip
        }
        let last = lastProbeAt
        if let last, now - last > 2 * Self.probeIntervalMs {
            // A long scheduler pause isn't a missed response. Give a fresh probe a full interval.
            probes = 0
        }
        if entryAt != nil {
            entryAt = nil
            if last == nil, let lastFrameAt {
                let delta = now - lastFrameAt
                if delta >= 0 && delta < ForegroundSocketRetention.freshMs {
                    return .skip
                }
            }
        }
        if probes >= 2 { return .expired }
        probes += 1
        lastProbeAt = now
        return .ping
    }
}

// MARK: - ForegroundSocketRetention

final class ForegroundSocketRetention {
    enum Resume: Equatable {
        case reuse
        case ping
        case reselect
    }

    static let freshMs: Int64 = 3_000
    static let pingTimeoutMs: Int64 = 4_500
    static let tailnetResumeMs: Int64 = 5_000

    private let lock = NSLock()
    private var generation: Int64 = 0
    private var departedAt: Int64? = nil

    init() {}

    @discardableResult
    func background(now: Int64) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        departedAt = now
        generation += 1
        return generation
    }

    @discardableResult
    func foreground(now: Int64) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        guard let departed = departedAt else { return 0 }
        let elapsed = max(0, now - departed)
        departedAt = nil
        generation += 1
        return elapsed
    }

    func isBackground() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return departedAt != nil
    }

    func epoch() -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        return generation
    }

    func isCurrentForeground(expected: Int64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return departedAt == nil && generation == expected
    }

    func isCurrentBackground(expected: Int64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return departedAt != nil && generation == expected
    }

    func shouldRelease(bridgeAttached: Bool, serviceActive: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return departedAt != nil && !bridgeAttached && !serviceActive
    }

    func resume(connectedSocket: Bool, lastFrameAt: Int64?, now: Int64) -> Resume {
        lock.lock()
        defer { lock.unlock() }
        if departedAt != nil || !connectedSocket { return .reselect }
        if let lastFrameAt {
            let delta = now - lastFrameAt
            if delta >= 0 && delta < Self.freshMs {
                return .reuse
            }
        }
        return .ping
    }

    static func resumeBudget(tailnet: Bool, pingAgeMs: Int64?) -> Int64 {
        let budget = tailnet ? tailnetResumeMs : pingTimeoutMs
        let remaining = budget - (pingAgeMs ?? 0)
        return max(1_000, min(remaining, budget))
    }
}

// MARK: - SyncWatchGate

/// `sync.ready` has no request id. Pair acknowledgements with sends in wire order.
final class SyncWatchGate {
    static let defaultReceiptGuardMs: Int64 = 30_000
    static let antigravityOperationChanged = "provider/antigravity/operation/changed"
    static let antigravityControlOperationChanged = "provider/antigravity/control/operation/changed"
    static let claudeOperationChanged = "provider/claude/operation/changed"

    private static let providerOperationReceiptMethods: Set<String> = [
        antigravityOperationChanged,
        antigravityControlOperationChanged,
        claudeOperationChanged,
    ]

    private let lock = NSLock()
    private let clock: () -> Int64
    private var backgroundRequests: [Bool] = []
    private var pendingReceiptsOrder: [String] = []
    private var pendingReceiptsTimestamps: [String: Int64] = [:]
    private var unsolicitedSyncReady: Int = 0
    private var _needsForegroundSync: Bool = false

    var needsForegroundSync: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _needsForegroundSync
    }

    init(clock: @escaping () -> Int64 = { SystemPhoneClock.shared.elapsedRealtime() }) {
        self.clock = clock
    }

    func park() {
        lock.lock()
        defer { lock.unlock() }
        parkLocked()
    }

    private func parkLocked() {
        // A pre-pause foreground sync.ready must not complete the new foreground sync.
        if !_needsForegroundSync {
            let outstanding = backgroundRequests.count
            backgroundRequests = Array(repeating: true, count: outstanding)
        }
        _needsForegroundSync = true
    }

    func parkPendingSync() {
        lock.lock()
        defer { lock.unlock() }
        if !backgroundRequests.isEmpty {
            parkLocked()
        }
    }

    func send(background: Bool, perform: () -> Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard backgroundRequests.count < 16, perform() else { return false }
        // A second foreground resume supersedes a timed-out sync on the same
        // socket. Its predecessor still owes one ordered acknowledgement.
        if !background && !backgroundRequests.isEmpty {
            parkLocked()
        }
        backgroundRequests.append(background)
        if !background {
            _needsForegroundSync = false
        }
        return true
    }

    /// When the gateway emits `FRAME_TOO_LARGE`, it may also send an unsolicited `sync.ready`
    /// without a corresponding client `sync.resume`. Track it so `backgroundRequests` stays aligned.
    func expectUnsolicitedSyncReady() {
        lock.lock()
        defer { lock.unlock() }
        if unsolicitedSyncReady < 16 {
            unsolicitedSyncReady += 1
        }
    }

    func backgroundReply() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if unsolicitedSyncReady > 0 {
            unsolicitedSyncReady -= 1
            return false
        }
        guard !backgroundRequests.isEmpty else { return false }
        return backgroundRequests.removeFirst() == true
    }

    func holdJournal() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return _needsForegroundSync || backgroundRequests.first == true
    }

    func sent(frame: [String: Any]) {
        guard let type = frame["type"] as? String else { return }
        let key: String
        switch type {
        case "rpc":
            let id = frame["id"].map { "\($0)" } ?? ""
            key = "rpc:\(id)"
        case "server.request.respond":
            let reqId = frame["requestId"].map { "\($0)" } ?? ""
            key = "approval:\(reqId)"
        default:
            return
        }
        let now = clock()
        lock.lock()
        defer { lock.unlock() }
        if let existingIdx = pendingReceiptsOrder.firstIndex(of: key) {
            pendingReceiptsOrder.remove(at: existingIdx)
        }
        pendingReceiptsOrder.append(key)
        pendingReceiptsTimestamps[key] = now
        while pendingReceiptsOrder.count > 1024 {
            let oldest = pendingReceiptsOrder.removeFirst()
            pendingReceiptsTimestamps.removeValue(forKey: oldest)
        }
    }

    func consumeReceipt(frame: [String: Any]) -> Bool {
        guard let type = frame["type"] as? String else { return false }
        lock.lock()
        defer { lock.unlock() }
        switch type {
        case "rpc.result", "rpc.error":
            let id = frame["id"].map { "\($0)" } ?? ""
            let key = "rpc:\(id)"
            if pendingReceiptsTimestamps.removeValue(forKey: key) != nil {
                if let idx = pendingReceiptsOrder.firstIndex(of: key) {
                    pendingReceiptsOrder.remove(at: idx)
                }
                return true
            }
            return false
        case "server.request.resolved", "server.request.failed":
            let reqId = frame["requestId"].map { "\($0)" } ?? ""
            let key = "approval:\(reqId)"
            if pendingReceiptsTimestamps.removeValue(forKey: key) != nil {
                if let idx = pendingReceiptsOrder.firstIndex(of: key) {
                    pendingReceiptsOrder.remove(at: idx)
                }
                return true
            }
            return false
        case "event":
            guard let method = frame["method"] as? String else { return false }
            return Self.providerOperationReceiptMethods.contains(method)
        default:
            return false
        }
    }

    /// Returns whether any outgoing RPC or approval response is still awaiting its gateway receipt
    /// within `maxAgeMs`. Intentionally non-destructive so late receipts arriving after `maxAgeMs`
    /// remain recognized by `consumeReceipt(frame:)` while parked instead of being dropped.
    func hasPendingReceipts(
        nowMs: Int64? = nil,
        maxAgeMs: Int64 = SyncWatchGate.defaultReceiptGuardMs
    ) -> Bool {
        let now = nowMs ?? clock()
        lock.lock()
        defer { lock.unlock() }
        return pendingReceiptsTimestamps.values.contains { now - $0 <= maxAgeMs }
    }

    /// Discard acknowledgements for a closed transport but retain the missed-journal requirement.
    func clear() {
        lock.lock()
        defer { lock.unlock() }
        backgroundRequests.removeAll()
        pendingReceiptsOrder.removeAll()
        pendingReceiptsTimestamps.removeAll()
        unsolicitedSyncReady = 0
    }

    func resetPairing() {
        lock.lock()
        defer { lock.unlock() }
        backgroundRequests.removeAll()
        pendingReceiptsOrder.removeAll()
        pendingReceiptsTimestamps.removeAll()
        unsolicitedSyncReady = 0
        _needsForegroundSync = false
    }
}

// MARK: - Socket Frame Routing & LAN Return Decisions

enum DirectButlerFrameDisposition: Equatable {
    case notApplicable
    case forwardForegroundOnly
    case dispatchWatchAndForwardForeground
    case dispatchWatchBackgroundOnly
    case drop
}

func routeDirectButlerSocketFrame(
    message: [String: Any],
    uiForeground: Bool
) -> DirectButlerFrameDisposition {
    switch message["type"] as? String {
    case "butler.progress":
        return uiForeground ? .forwardForegroundOnly : .drop
    case "butler.watch.event", "butler.watch.snapshot", "butler.watch.muted":
        return uiForeground ? .dispatchWatchAndForwardForeground : .dispatchWatchBackgroundOnly
    default:
        return .notApplicable
    }
}

enum GatedFrameDisposition: Equatable {
    case drop
    case forwardReceiptWithoutCursor
    case forwardFull
}

func routeGatedSocketFrame(
    watchGate: SyncWatchGate,
    message: [String: Any],
    uiForeground: Bool,
    onBackgroundParkedFrame: ([String: Any]) -> Void = { _ in }
) -> GatedFrameDisposition {
    let type = message["type"] as? String
    if type == "error",
       let errObj = message["error"] as? [String: Any],
       (errObj["code"] as? String) == "FRAME_TOO_LARGE"
    {
        watchGate.expectUnsolicitedSyncReady()
    }
    let backgroundAck = (type == "sync.ready") && watchGate.backgroundReply()
    let receipt = watchGate.consumeReceipt(frame: message)
    if !uiForeground {
        watchGate.park()
        onBackgroundParkedFrame(message)
        return receipt ? .forwardReceiptWithoutCursor : .drop
    }
    if backgroundAck || watchGate.holdJournal() {
        return receipt ? .forwardReceiptWithoutCursor : .drop
    }
    return .forwardFull
}

func stripJournalCursor(message: [String: Any]) -> String? {
    var copy = message
    copy.removeValue(forKey: "epoch")
    copy.removeValue(forKey: "sequence")
    guard let data = try? JSONSerialization.data(withJSONObject: copy) else { return nil }
    return String(data: data, encoding: .utf8)
}

enum LanReturnAction: Equatable {
    case skip
    case refreshRoutesOnly
    case probeLan
}

func decideLanReturnAction(
    hasLocalLink: Bool,
    hasSameSubnetSavedLan: Bool,
    lastRouteRefreshAt: Int64?,
    now: Int64,
    refreshCooldownMs: Int64 = 60_000
) -> LanReturnAction {
    if !hasLocalLink { return .skip }
    if hasSameSubnetSavedLan { return .probeLan }
    if lastRouteRefreshAt == nil || (now - lastRouteRefreshAt!) >= refreshCooldownMs {
        return .refreshRoutesOnly
    }
    return .skip
}
