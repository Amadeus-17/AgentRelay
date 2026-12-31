import Darwin
import Foundation

// MARK: - Constants & Network Classification

let CELLULAR_NETWORK_KEY = "cellular"

private let MAX_MEMORY_NETWORKS = 12
private let MAX_MEMORY_SUBNETS = 12
private let ROUTE_MEMORY_KEY = "agentrelay.routes_by_network"
private let NON_ROUTE_FAILURE_REASONS: Set<String> = [
    "heartbeat",
    "background",
    "resume_reselect",
    "closed",
    "timeout",
]

private func parseStrictIPv4Octets(_ host: String) -> [Int]? {
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return nil }
    var octets: [Int] = []
    octets.reserveCapacity(4)
    for part in parts {
        let bytes = Array(part.utf8)
        guard !bytes.isEmpty && bytes.count <= 3 else { return nil }
        if bytes.count > 1 && bytes[0] == 0x30 { return nil } // No leading zeros
        guard bytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }),
              let value = Int(part),
              (0...255).contains(value)
        else {
            return nil
        }
        octets.append(value)
    }
    return octets
}

func isPrivateIp(_ host: String) -> Bool {
    guard let octets = parseStrictIPv4Octets(host) else { return false }
    let a = octets[0]
    let b = octets[1]
    return a == 10 || (a == 172 && (16...31).contains(b)) || (a == 192 && b == 168)
}

func isTailnetIp(_ host: String) -> Bool {
    guard let octets = parseStrictIPv4Octets(host) else { return false }
    return octets[0] == 100 && (64...127).contains(octets[1])
}

func isMagicDns(_ host: String) -> Bool {
    let lower = host.lowercased()
    return lower.hasSuffix(".ts.net") && lower.count > 7
}

internal func isSyntheticRelayHost(_ host: String) -> Bool {
    let lower = host.lowercased()
    return lower == RELAY_SYNTHETIC_HOST || lower == RELAY_LEGACY_SYNTHETIC_HOST
}

// MARK: - Safe HTTPS Origin Parsing

internal func parseSafeHttpsOriginURL(_ raw: String?) -> URL? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
    }
    if trimmed.contains("?") || trimmed.contains("#") { return nil }
    guard let components = URLComponents(string: trimmed),
          components.scheme?.lowercased() == "https",
          components.user == nil,
          components.password == nil,
          let host = components.host, !host.isEmpty,
          components.path.isEmpty || components.path == "/",
          components.query == nil,
          components.fragment == nil,
          let url = components.url
    else {
        return nil
    }
    return url
}

internal func canonicalHttpsOriginString(_ url: URL) -> String {
    guard let host = url.host?.lowercased() else { return url.absoluteString }
    if let port = url.port {
        return "https://\(host):\(port)"
    }
    return "https://\(host)"
}

private func parseOriginArray(_ payload: [String: Any], field: String, limit: Int) throws -> [URL] {
    guard let raw = payload[field], !(raw is NSNull) else { return [] }
    guard let arr = raw as? [Any] else {
        throw GatewayError("INVALID_ROUTES", "Invalid \(field) array")
    }
    guard arr.count <= limit else {
        throw GatewayError("INVALID_ROUTES", "\(field) exceeds limit \(limit)")
    }
    var result: [URL] = []
    result.reserveCapacity(arr.count)
    for item in arr {
        guard let str = item as? String,
              let components = URLComponents(string: str),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.user == nil,
              components.password == nil,
              let host = components.host, !host.isEmpty,
              components.path.isEmpty || components.path == "/",
              components.query == nil,
              components.fragment == nil,
              !str.contains("?"),
              !str.contains("#"),
              let url = components.url
        else {
            throw GatewayError("INVALID_ROUTES", "Invalid origin URL in \(field)")
        }
        result.append(url)
    }
    return result
}

// MARK: - Pairing Identity & Display Helpers

func gatewayHost(_ url: String) -> String {
    URL(string: url)?.host ?? ""
}

func displayedGateway(_ session: GatewaySession) -> String {
    if let identity = session.identityOrigin {
        return identity
    }
    if session.useFallback, let fallback = session.fallbackIp,
       var comps = URLComponents(string: session.origin)
    {
        comps.host = fallback
        if let rebuilt = comps.url {
            return canonicalHttpsOriginString(rebuilt)
        }
    }
    return session.origin
}

func gatewayEndpointURL(_ session: GatewaySession) throws -> URL {
    try requireSecurePhoneSession(session)
    if session.relayRoute != nil {
        return URL(string: RELAY_SYNTHETIC_ORIGIN)!
    }
    let raw = session.lanRoute ?? session.tailnetOrigin ?? session.origin
    guard let url = URL(string: raw), url.scheme?.lowercased() == "https", url.host != nil else {
        throw GatewayError("INVALID_ROUTE", "Invalid gateway endpoint URL")
    }
    return url
}

func phoneRouteKey(_ session: GatewaySession) -> String {
    if let relay = session.relayRoute {
        return "relay:\(relay.id)"
    }
    if let lan = session.lanRoute {
        return lan
    }
    return "tailnet:\(session.useFallback)"
}

func phoneRouteDisplayName(_ session: GatewaySession) -> String {
    switch session.routeKind {
    case .lan: return "lan"
    case .tailscale: return "tailscale"
    case .relay: return "自建中继"
    }
}

func phoneRouteKindWire(_ session: GatewaySession) -> String {
    switch session.routeKind {
    case .lan: return "lan"
    case .tailscale: return "tailscale"
    case .relay: return "relay"
    }
}

/// A re-pair is a new transport address for the same local data only if the
/// server proves possession of the same certificate during the TLS redemption.
func pairingNamespace(fingerprint: String, known: [String: String]) throws -> String {
    guard isValidSha256Hex(fingerprint) else {
        throw PairingUpgradeRequiredError()
    }
    return known[fingerprint] ?? "agentrelay:\(fingerprint)"
}

func pairingAssociation(_ session: GatewaySession?) -> (String, String)? {
    guard let session,
          let pin = session.fingerprint,
          isValidSha256Hex(pin)
    else {
        return nil
    }
    return (pin, displayedGateway(session))
}

func requireSecurePhoneSession(_ session: GatewaySession) throws {
    guard isValidSha256Hex(session.fingerprint) else {
        throw PairingUpgradeRequiredError()
    }
    var addresses: [String] = [session.origin]
    if let t = session.tailnetOrigin { addresses.append(t) }
    if let l = session.lanRoute { addresses.append(l) }
    addresses.append(contentsOf: session.lanUrls)
    for addr in addresses {
        guard let url = URL(string: addr),
              url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty
        else {
            throw PairingUpgradeRequiredError()
        }
    }
}

// MARK: - Route Payload Parsing & Merging

func readPhoneRoutes(
    _ payload: [String: Any],
    saved: GatewaySession? = nil,
    name: String = "",
    allowLoopback: Bool = false
) throws -> GatewaySession {
    if let saved {
        try requireSecurePhoneSession(saved)
    }

    let tails = try parseOriginArray(payload, field: "urls", limit: 2)
    if tails.contains(where: { $0.scheme?.lowercased() != "https" }) {
        throw PairingUpgradeRequiredError()
    }
    for url in tails {
        let host = url.host ?? ""
        guard isMagicDns(host) || isTailnetIp(host) else {
            throw GatewayError("INVALID_ROUTES", "Invalid Tailnet host in urls")
        }
    }
    let primary = tails.first
    let numeric = tails.last.flatMap { isTailnetIp($0.host ?? "") ? $0 : nil }
    if tails.count == 2 {
        guard let primary, isMagicDns(primary.host ?? ""),
              let numeric, (numeric.port ?? 443) == (primary.port ?? 443)
        else {
            throw GatewayError("INVALID_ROUTES", "Invalid primary/fallback Tailnet pair")
        }
    }
    let tailnet = primary.map(canonicalHttpsOriginString)

    let rawLanUrls = try parseOriginArray(payload, field: "lanUrls", limit: 12)
    var lan: [String] = []
    var seenLan = Set<String>()
    for url in rawLanUrls {
        guard url.scheme?.lowercased() == "https", isPrivateIp(url.host ?? "") else {
            throw GatewayError("INVALID_ROUTES", "Invalid LAN URL")
        }
        let canonical = canonicalHttpsOriginString(url)
        if seenLan.insert(canonical).inserted {
            lan.append(canonical)
        }
    }

    var parsedRelays: [RelayEndpoint]? = nil
    if let rawRelaysVal = payload["relays"], !(rawRelaysVal is NSNull) {
        guard let rawRelays = rawRelaysVal as? [Any], rawRelays.count <= MAX_RELAYS else {
            throw GatewayError("INVALID_RELAY", "Invalid relays array or exceeds limit")
        }
        var seenIds = Set<String>()
        var endpoints: [RelayEndpoint] = []
        endpoints.reserveCapacity(rawRelays.count)
        for item in rawRelays {
            guard let dict = item as? [String: Any] else {
                throw GatewayError("INVALID_RELAY", "Relay entry must be an object")
            }
            let endpoint = try RelayEndpoint.from(json: dict, allowLoopback: allowLoopback)
            guard seenIds.insert(endpoint.id).inserted else {
                throw GatewayError("INVALID_RELAY", "Duplicate relay id")
            }
            endpoints.append(endpoint)
        }
        parsedRelays = endpoints
    }

    var disabledRelayIds: Set<String>? = nil
    if let rawDisabledVal = payload["disabledRelayIds"], !(rawDisabledVal is NSNull) {
        guard let rawDisabled = rawDisabledVal as? [Any], rawDisabled.count <= MAX_RELAYS else {
            throw GatewayError("INVALID_RELAY", "Invalid disabledRelayIds array")
        }
        var ids = Set<String>()
        for item in rawDisabled {
            guard let id = item as? String, isValidRelayId(id) else {
                throw GatewayError("INVALID_RELAY", "Invalid disabledRelayId")
            }
            ids.insert(id)
        }
        disabledRelayIds = ids
    }

    let pin = payload["fingerprint"] as? String
    guard let pin, isValidSha256Hex(pin) else {
        throw PairingUpgradeRequiredError()
    }
    // Network discovery may update addresses, never the identity established by a scanned QR.
    if let savedPin = saved?.fingerprint, savedPin != pin {
        throw GatewayError("IDENTITY_CHANGED", "Certificate identity changed; scan a new QR")
    }

    let policy = try ComputerRoutePolicy.from(json: payload)

    var priorRelays: [RelayEndpoint] = []
    var seenPrior = Set<String>()
    for relay in (saved?.relays ?? []) + (saved?.knownRelays ?? []) {
        if seenPrior.insert(relay.id).inserted {
            priorRelays.append(relay)
        }
    }
    let savedById = Dictionary(uniqueKeysWithValues: priorRelays.map { ($0.id, $0) })

    let mergedRelays: [RelayEndpoint]
    let mergedKnownRelays: [RelayEndpoint]
    if let incomingRelays = parsedRelays {
        if policy?.relayEnabled == false && incomingRelays.isEmpty {
            mergedRelays = saved?.relays ?? []
            mergedKnownRelays = saved?.knownRelays ?? []
        } else {
            mergedRelays = incomingRelays.map { incoming in
                let existing = savedById[incoming.id]
                let sameRelay = existing != nil
                    && existing?.fingerprint == incoming.fingerprint
                    && existing?.gatewayId == incoming.gatewayId
                if incoming.deviceId != nil {
                    return incoming.withClearedPairing()
                } else if sameRelay, let existing, existing.deviceId != nil {
                    return incoming.withDeviceCredentials(
                        deviceId: existing.deviceId,
                        deviceSecret: existing.deviceSecret
                    )
                } else {
                    return incoming
                }
            }
            let activeIds = Set(mergedRelays.map(\.id))
            if let disabledRelayIds {
                mergedKnownRelays = Array(
                    priorRelays
                        .filter { disabledRelayIds.contains($0.id) && !activeIds.contains($0.id) }
                        .prefix(MAX_RELAYS)
                )
            } else if incomingRelays.isEmpty {
                mergedKnownRelays = Array(priorRelays.prefix(MAX_RELAYS))
            } else {
                mergedKnownRelays = []
            }
        }
    } else {
        mergedRelays = saved?.relays ?? []
        mergedKnownRelays = saved?.knownRelays ?? []
    }

    let origin: String
    if let savedOrigin = saved?.origin {
        origin = savedOrigin
    } else if let tailnet {
        origin = tailnet
    } else if let firstLan = lan.first {
        origin = firstLan
    } else if !mergedRelays.isEmpty {
        origin = RELAY_SYNTHETIC_ORIGIN
    } else {
        throw GatewayError("MISSING_ADDRESS", "Missing phone address")
    }

    let identity = saved.map(displayedGateway) ?? tailnet ?? origin
    let previousTailnet = saved?.tailnetOrigin
    let updatedRelayRoute = saved?.relayRoute.flatMap { current in
        mergedRelays.first(where: { $0.id == current.id })
    }

    let nextUseFallback: Bool
    if let tailnet, let primary, (tailnet != previousTailnet || numeric == nil) {
        nextUseFallback = isTailnetIp(primary.host ?? "")
    } else {
        nextUseFallback = saved?.useFallback ?? false
    }

    var result = saved ?? GatewaySession(origin: origin, name: name, cookie: "", issuedAt: 0)
    result.identityOrigin = identity
    result.tailnetOrigin = tailnet ?? saved?.tailnetOrigin
    result.fallbackIp = tailnet != nil ? numeric?.host : saved?.fallbackIp
    result.useFallback = nextUseFallback
    // Keep last known disabled listeners only for a future pinned policy refresh.
    result.lanUrls = (policy?.lanEnabled == false && lan.isEmpty) ? (saved?.lanUrls ?? []) : lan
    result.fingerprint = pin
    result.routePolicy = policy
    result.relays = mergedRelays
    result.relayRoute = updatedRelayRoute
    result.knownRelays = mergedKnownRelays
    result.quarantinedRelays = []
    return result
}

func applyRedeemedRelays(
    route: GatewaySession,
    bodyText: String,
    allowLoopback: Bool = false
) throws -> GatewaySession {
    try applyRedeemedRelays(route: route, bodyData: Data(bodyText.utf8), allowLoopback: allowLoopback)
}

func applyRedeemedRelays(
    route: GatewaySession,
    bodyData: Data,
    allowLoopback: Bool = false
) throws -> GatewaySession {
    let payload = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any]
    guard let rawRelaysVal = payload?["relays"], !(rawRelaysVal is NSNull) else {
        let cleaned = route.relays.map { $0.withClearedPairing() }
        let cleanedRoute = route.relayRoute.flatMap { cur in cleaned.first(where: { $0.id == cur.id }) }
        var updated = route
        updated.relays = cleaned
        updated.relayRoute = cleanedRoute
        return updated
    }
    guard let rawRelays = rawRelaysVal as? [Any], rawRelays.count <= MAX_RELAYS else {
        throw GatewayError("INVALID_RELAY", "Invalid relays array in redeem response")
    }
    var seen = Set<String>()
    var upgradedRelays: [RelayEndpoint] = []
    upgradedRelays.reserveCapacity(rawRelays.count)
    for item in rawRelays {
        guard let dict = item as? [String: Any] else {
            throw GatewayError("INVALID_RELAY", "Invalid relay item in redeem response")
        }
        let endpoint = try RelayEndpoint.from(json: dict, allowLoopback: allowLoopback)
        guard seen.insert(endpoint.id).inserted else {
            throw GatewayError("INVALID_RELAY", "Duplicate relay id")
        }
        upgradedRelays.append(endpoint.withClearedPairing())
    }
    let upgradedRoute = route.relayRoute.flatMap { cur in
        upgradedRelays.first(where: { $0.id == cur.id })
    }
    var updated = route
    updated.relays = upgradedRelays
    updated.relayRoute = upgradedRoute
    return updated
}

// MARK: - Candidate Generation & Ordering

func phoneCandidates(_ session: GatewaySession) throws -> [GatewaySession] {
    try requireSecurePhoneSession(session)

    var lanList: [String] = []
    var seenLan = Set<String>()
    if let currentLan = session.lanRoute, seenLan.insert(currentLan).inserted {
        lanList.append(currentLan)
    }
    for url in session.lanUrls where seenLan.insert(url).inserted {
        lanList.append(url)
    }
    let lan = lanList.map { url -> GatewaySession in
        var copy = session
        copy.lanRoute = url
        copy.relayRoute = nil
        return copy
    }

    var tailnetBase = session
    tailnetBase.lanRoute = nil
    tailnetBase.relayRoute = nil
    let tailAddressRaw = tailnetBase.tailnetOrigin ?? tailnetBase.origin
    guard let tailAddress = URL(string: tailAddressRaw), let host = tailAddress.host else {
        throw GatewayError("INVALID_ROUTE", "Invalid Tailnet address")
    }
    let tails: [GatewaySession]
    if isSyntheticRelayHost(host) || isPrivateIp(host) {
        tails = []
    } else if isTailnetIp(host) {
        var direct = tailnetBase
        direct.useFallback = true
        tails = [direct]
    } else if !isMagicDns(host) {
        throw GatewayError("INVALID_ROUTE", "Invalid Tailnet host")
    } else if session.fallbackIp == nil {
        var magic = tailnetBase
        magic.useFallback = false
        tails = [magic]
    } else {
        var direct = tailnetBase
        direct.useFallback = true
        var magic = tailnetBase
        magic.useFallback = false
        tails = [direct, magic]
    }

    var relayList: [RelayEndpoint] = []
    var seenRelay = Set<String>()
    if let currentRelay = session.relayRoute, seenRelay.insert(currentRelay.id).inserted {
        relayList.append(currentRelay)
    }
    for r in session.relays where seenRelay.insert(r.id).inserted {
        relayList.append(r)
    }
    let relays = relayList.map { endpoint -> GatewaySession in
        var copy = session
        copy.lanRoute = nil
        copy.relayRoute = endpoint
        return copy
    }

    return (lan + tails + relays).filter { session.allowsRoute($0.routeKind) }
}

/// When the PC switched listeners while we were offline, use the old address
/// only to request updated policy, never to probe auth or send business data.
func policyRefreshCandidates(_ session: GatewaySession) throws -> [GatewaySession] {
    let policyDisabled: [GatewaySession]
    if session.routePolicy == nil {
        policyDisabled = []
    } else {
        var relaxed = session
        relaxed.routePolicy = nil
        policyDisabled = try phoneCandidates(relaxed)
            .filter { !session.allowsRoute($0.routeKind) }
            .map { candidate -> GatewaySession in
                var copy = candidate
                copy.routePolicy = session.routePolicy
                return copy
            }
    }

    var activeRelayIds = Set(session.relays.map(\.id))
    if let currentId = session.relayRoute?.id {
        activeRelayIds.insert(currentId)
    }

    var knownRelayCandidates: [GatewaySession] = []
    if session.routeMode.allows(.relay) {
        var seenKnown = Set<String>()
        for relay in session.knownRelays {
            guard !activeRelayIds.contains(relay.id), seenKnown.insert(relay.id).inserted else {
                continue
            }
            var copy = session
            copy.lanRoute = nil
            copy.relayRoute = relay
            knownRelayCandidates.append(copy)
        }
    }

    var combined: [GatewaySession] = []
    var seenKeys = Set<String>()
    for item in policyDisabled + knownRelayCandidates {
        if seenKeys.insert(phoneRouteKey(item)).inserted {
            combined.append(item)
        }
    }
    return combined
}

private func stableSort<T>(_ items: [T], by rank: (T) -> (Int, Int)) -> [T] {
    items.enumerated()
        .sorted { lhs, rhs in
            let rL = rank(lhs.element)
            let rR = rank(rhs.element)
            if rL.0 != rR.0 { return rL.0 > rR.0 }
            if rL.1 != rR.1 { return rL.1 > rR.1 }
            return lhs.offset < rhs.offset
        }
        .map(\.element)
}

func orderPhoneRoutes(
    candidates: [GatewaySession],
    remembered: String?,
    preferredLan: String?,
    avoid: GatewaySession?,
    onCellular: Bool = false,
    vpnActive: Bool = true,
    isOnLocalSubnet: (String) -> Bool
) -> [GatewaySession] {
    var unique: [GatewaySession] = []
    var seen = Set<String>()
    for item in candidates {
        guard item.allowsRoute(item.routeKind) else { continue }
        if onCellular && item.routeMode == .lanOnly { continue }
        if seen.insert(phoneRouteKey(item)).inserted {
            unique.append(item)
        }
    }

    let avoidKey = avoid.map(phoneRouteKey)
    let preferred = unique.first?.preferredRoute

    if onCellular && unique.contains(where: { $0.routeKind != .lan }) {
        let remoteOnly = unique.filter { $0.routeKind != .lan }
        let deferred = remoteOnly.filter { phoneRouteKey($0) == avoidKey }
        let available = remoteOnly.filter { phoneRouteKey($0) != avoidKey }
        let relay = available.filter { $0.routeKind == .relay }
        let tailnet = available.filter { $0.routeKind == .tailscale }
        let sortedRelay = stableSort(relay) { (phoneRouteKey($0) == remembered ? 1 : 0, 0) }
        let sortedTailnet = stableSort(tailnet) {
            (phoneRouteKey($0) == remembered ? 1 : 0, $0.useFallback ? 1 : 0)
        }
        switch preferred {
        case "relay":
            return sortedRelay + sortedTailnet + deferred
        case "tailscale":
            return sortedTailnet + sortedRelay + deferred
        default:
            if !vpnActive && !sortedRelay.isEmpty {
                return sortedRelay + sortedTailnet + deferred
            } else if remembered?.hasPrefix("relay:") == true {
                return sortedRelay + sortedTailnet + deferred
            } else {
                return sortedTailnet + sortedRelay + deferred
            }
        }
    }

    let deferred = unique.filter { phoneRouteKey($0) == avoidKey }
    let available = unique.filter { phoneRouteKey($0) != avoidKey }
    let lan = available.filter { $0.routeKind == .lan }
    let tailnet = available.filter { $0.routeKind == .tailscale }
    let relay = available.filter { $0.routeKind == .relay }

    let nearby = lan.filter { item in
        guard let lanRoute = item.lanRoute else { return false }
        return isOnLocalSubnet(lanRoute)
    }
    let other = lan.filter { item in
        guard let lanRoute = item.lanRoute else { return true }
        return !isOnLocalSubnet(lanRoute)
    }

    let sortedLan = stableSort(nearby) {
        (phoneRouteKey($0) == remembered ? 1 : 0, $0.lanRoute == preferredLan ? 1 : 0)
    }
    let sortedTailnet = stableSort(tailnet) {
        (phoneRouteKey($0) == remembered ? 1 : 0, $0.useFallback ? 1 : 0)
    }
    let sortedRelay = stableSort(relay) {
        (phoneRouteKey($0) == remembered ? 1 : 0, 0)
    }

    // Unified remote fallback order across cellular and Wi-Fi: never let an inactive/stale VPN
    // or old tailnet memory bury an available Relay behind an 18s serial Tailscale timeout.
    let remoteBackups: [GatewaySession]
    if !vpnActive && !sortedRelay.isEmpty {
        remoteBackups = sortedRelay + sortedTailnet
    } else if remembered?.hasPrefix("relay:") == true {
        remoteBackups = sortedRelay + sortedTailnet
    } else {
        remoteBackups = sortedTailnet + sortedRelay
    }

    // A remembered address is a hint inside its route class. An unrelated Wi-Fi
    // with the same private numbering can never authenticate without the paired cert.
    switch preferred {
    case "relay":
        return sortedRelay + sortedLan + sortedTailnet + other + deferred
    case "tailscale":
        return sortedTailnet + sortedLan + sortedRelay + other + deferred
    case "lan":
        let allLan = sortedLan + other
        return Array(allLan.prefix(1)) + remoteBackups + Array(allLan.dropFirst()) + deferred
    default:
        return Array(sortedLan.prefix(1)) + remoteBackups + Array(sortedLan.dropFirst()) + other + deferred
    }
}

func directTailnetRoute(_ ordered: [GatewaySession]) -> GatewaySession? {
    ordered.first(where: { $0.routeKind == .tailscale && $0.useFallback })
        ?? ordered.first(where: { $0.routeKind == .tailscale })
}

func directRemoteRoute(_ ordered: [GatewaySession]) -> GatewaySession? {
    switch ordered.first?.routeKind {
    case .relay:
        return ordered.first
    case .tailscale:
        return directTailnetRoute(ordered)
    default:
        return directTailnetRoute(ordered) ?? ordered.first(where: { $0.routeKind == .relay })
    }
}

func directRememberedRoute(
    ordered: [GatewaySession],
    networkKey: String,
    remembered: String?,
    isOnLocalSubnet: (String) -> Bool
) -> GatewaySession? {
    guard let remembered,
          let candidate = ordered.first(where: { phoneRouteKey($0) == remembered })
    else {
        return nil
    }
    guard candidate.allowsRoute(candidate.routeKind) else { return nil }
    if candidate.preferredRoute == "tailscale" && candidate.routeKind != .tailscale
        && ordered.contains(where: { $0.routeKind == .tailscale })
    {
        return nil
    }
    if candidate.preferredRoute == "relay" && candidate.routeKind != .relay
        && ordered.contains(where: { $0.routeKind == .relay })
    {
        return nil
    }
    if networkKey == CELLULAR_NETWORK_KEY {
        return candidate.routeKind != .lan ? candidate : nil
    }
    if candidate.routeKind == .lan, let lanRoute = candidate.lanRoute, isOnLocalSubnet(lanRoute) {
        return candidate
    }
    if candidate.routeKind == .relay && candidate.preferredRoute == "relay" {
        return candidate
    }
    return nil
}

/// Filters out private LAN candidates whenever the active network is confirmed pure cellular
/// (no Wi-Fi or Ethernet link). Kept separate from `orderPhoneRoutes` so legacy ordering tests
/// on LAN-only pairings remain backward-compatible while the connection engine never initiates
/// private-IP probes over cellular.
func filterProbingCandidatesForNetwork(
    candidates: [GatewaySession],
    networkKey: String
) -> [GatewaySession] {
    if networkKey == CELLULAR_NETWORK_KEY {
        return candidates.filter { $0.routeKind != .lan }
    }
    return candidates
}

/// Selects an unprobed direct WebSocket shortcut only when doing so cannot starve a healthy
/// backup route behind an un-VPN'd Tailscale blackhole, stale route memory, or a colliding
/// same-subnet foreign Wi-Fi private IP.
func selectDirectRouteShortcut(
    ordered: [GatewaySession],
    networkKey: String,
    remembered: String?,
    vpnActive: Bool,
    isOnLocalSubnet: (String) -> Bool
) -> GatewaySession? {
    let eligible = filterProbingCandidatesForNetwork(candidates: ordered, networkKey: networkKey)
    guard !eligible.isEmpty else { return nil }
    var distinctKinds: [RouteKind] = []
    for item in eligible where !distinctKinds.contains(item.routeKind) {
        distinctKinds.append(item.routeKind)
    }
    if distinctKinds.count > 1 { return nil }
    switch distinctKinds[0] {
    case .relay:
        return eligible.count == 1 ? eligible.first : nil
    case .lan:
        guard eligible.count == 1 else { return nil }
        return directRememberedRoute(
            ordered: eligible,
            networkKey: networkKey,
            remembered: remembered,
            isOnLocalSubnet: isOnLocalSubnet
        )
    case .tailscale:
        if !vpnActive && eligible.count > 1 { return nil }
        return directRememberedRoute(
            ordered: eligible,
            networkKey: networkKey,
            remembered: remembered,
            isOnLocalSubnet: isOnLocalSubnet
        ) ?? directRemoteRoute(eligible)
    }
}

/// Mobile OS can reclaim established TCP sockets when the process becomes backgrounded.
/// Do not penalize that address until an actual connection attempt fails.
func shouldMarkFailedRoute(reason: String, parked: Bool = false, established: Bool = false) -> Bool {
    !NON_ROUTE_FAILURE_REASONS.contains(reason) && !(parked && established && reason == "io")
}

// MARK: - Manual LAN Origin Normalization

func normalizeManualLanOrigin(_ rawIp: String, port: Int = 4547) -> String? {
    guard (1...65535).contains(port) else { return nil }
    let trimmed = rawIp.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty && trimmed.count <= 128 else { return nil }

    let withoutScheme: String
    if trimmed.lowercased().hasPrefix("https://") {
        let rest = String(trimmed.dropFirst(8))
        withoutScheme = rest.hasSuffix("/") ? String(rest.dropLast()) : rest
    } else {
        if trimmed.contains("://") || trimmed.contains("/") { return nil }
        withoutScheme = trimmed
    }

    guard !withoutScheme.isEmpty else { return nil }
    if withoutScheme.contains(where: { $0 == "/" || $0 == "?" || $0 == "#" || $0 == "@" || $0.isWhitespace }) {
        return nil
    }

    let host: String
    let resolvedPort: Int
    if let colonIndex = withoutScheme.firstIndex(of: ":") {
        let afterColon = withoutScheme.index(after: colonIndex)
        if withoutScheme[afterColon...].contains(":") { return nil }
        host = String(withoutScheme[..<colonIndex])
        let portStr = String(withoutScheme[afterColon...])
        let portBytes = Array(portStr.utf8)
        guard !portBytes.isEmpty && portBytes.count <= 5 && portBytes[0] >= 0x31 && portBytes[0] <= 0x39
            && portBytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }),
            let parsedPort = Int(portStr),
            (1...65535).contains(parsedPort)
        else {
            return nil
        }
        resolvedPort = parsedPort
    } else {
        host = withoutScheme
        resolvedPort = port
    }

    guard isPrivateIp(host) else { return nil }
    return "https://\(host):\(resolvedPort)"
}

// MARK: - Local Network Subnet Key & Inspection

private func isValidNetworkKey(_ value: String) -> Bool {
    if value == CELLULAR_NETWORK_KEY { return true }
    guard value.count <= 600, value.hasPrefix("local:") else { return false }
    let body = value.dropFirst(6)
    guard !body.isEmpty else { return false }
    let entries = body.split(separator: ",", omittingEmptySubsequences: false)
    for entry in entries {
        let parts = entry.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        let ipPart = parts[0]
        let prefixPart = parts[1]
        guard !ipPart.isEmpty && !prefixPart.isEmpty && prefixPart.count <= 3 else { return false }
        guard ipPart.utf8.allSatisfy({ b in
            (b >= 0x30 && b <= 0x39)
                || (b >= 0x41 && b <= 0x46)
                || (b >= 0x61 && b <= 0x66)
                || b == 0x3A || b == 0x2E
        }) else { return false }
        guard prefixPart.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return false }
    }
    return true
}

private func isValidRouteKey(_ value: String) -> Bool {
    if value == "tailnet:true" || value == "tailnet:false" { return true }
    if value.hasPrefix("relay:") {
        let id = String(value.dropFirst(6))
        return isValidRelayId(id)
    }
    guard value.count <= 128, let url = parseSafeHttpsOriginURL(value) else { return false }
    return isPrivateIp(url.host ?? "")
}

/// Computes a deterministic local network fingerprint from Wi-Fi / Ethernet IPv4 and IPv6 subnets.
/// Cellular leases never contribute to the key.
func phoneRouteNetworkKey(wifiEthernetSubnets: [(ip: String, prefixLength: Int)]) -> String {
    var subnetSet = Set<String>()
    for (ip, prefix) in wifiEthernetSubnets {
        if let octets = parseStrictIPv4Octets(ip) {
            guard (1...32).contains(prefix) else { continue }
            if octets[0] == 0 || octets[0] == 127 || octets[0] >= 224 { continue }
            if octets[0] == 169 && octets[1] == 254 { continue }
            if octets[0] == 100 && (64...127).contains(octets[1]) { continue }
            let ipInt = (UInt32(octets[0]) << 24)
                | (UInt32(octets[1]) << 16)
                | (UInt32(octets[2]) << 8)
                | UInt32(octets[3])
            let mask: UInt32 = prefix == 32 ? 0xFFFF_FFFF : (~UInt32(0) << (32 - prefix))
            let masked = ipInt & mask
            let a = (masked >> 24) & 0xFF
            let b = (masked >> 16) & 0xFF
            let c = (masked >> 8) & 0xFF
            let d = masked & 0xFF
            subnetSet.insert("\(a).\(b).\(c).\(d)/\(prefix)")
        } else if ip.contains(":"), (1...128).contains(prefix) {
            var in6 = in6_addr()
            if ip.withCString({ inet_pton(AF_INET6, $0, &in6) }) == 1 {
                var bytes = withUnsafeBytes(of: &in6) { Array($0) }
                if bytes.count == 16 {
                    let isUnspecified = bytes.allSatisfy { $0 == 0 }
                    let isLoopback = bytes[0..<15].allSatisfy { $0 == 0 } && bytes[15] == 1
                    let isMulticast = bytes[0] == 0xFF
                    let isLinkLocal = bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80
                    if !isUnspecified && !isLoopback && !isMulticast && !isLinkLocal {
                        for index in 0..<16 {
                            let bits = max(0, min(8, prefix - index * 8))
                            let mask: UInt8 = bits == 0 ? 0 : UInt8(truncatingIfNeeded: 0xFF << (8 - bits))
                            bytes[index] &= mask
                        }
                        var maskedIn6 = in6_addr()
                        withUnsafeMutableBytes(of: &maskedIn6) { dst in
                            bytes.withUnsafeBytes { src in
                                dst.copyMemory(from: src)
                            }
                        }
                        var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
                        if inet_ntop(AF_INET6, &maskedIn6, &buf, socklen_t(INET6_ADDRSTRLEN)) != nil {
                            let formatted = String(cString: buf)
                            subnetSet.insert("\(formatted)/\(prefix)")
                        }
                    }
                }
            }
        }
    }
    let sorted = subnetSet.sorted().prefix(MAX_MEMORY_SUBNETS)
    if sorted.isEmpty { return CELLULAR_NETWORK_KEY }
    return "local:" + sorted.joined(separator: ",")
}

/// Inspects active Wi-Fi / Ethernet IPv4 and IPv6 interfaces via `getifaddrs` to compute the current network key.
func currentPhoneRouteNetworkKey() -> String {
    var subnets = activeLocalIPv4Interfaces().map { (ip: $0.ip, prefixLength: $0.prefixLength) }
    subnets.append(contentsOf: activeLocalIPv6Subnets())
    return phoneRouteNetworkKey(wifiEthernetSubnets: subnets)
}

private func activeLocalIPv6Subnets() -> [(ip: String, prefixLength: Int)] {
    var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
    guard Darwin.getifaddrs(&ifaddrPtr) == 0, let first = ifaddrPtr else { return [] }
    defer { Darwin.freeifaddrs(first) }

    var links: [(ip: String, prefixLength: Int)] = []
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let ifa = cursor {
        defer { cursor = ifa.pointee.ifa_next }
        let flags = Int32(ifa.pointee.ifa_flags)
        guard (flags & IFF_UP) != 0, (flags & IFF_RUNNING) != 0, (flags & IFF_LOOPBACK) == 0 else {
            continue
        }
        guard let namePtr = ifa.pointee.ifa_name else { continue }
        let ifName = String(cString: namePtr)
        guard ifName.hasPrefix("en") else { continue }
        guard let addrPtr = ifa.pointee.ifa_addr,
              Int32(addrPtr.pointee.sa_family) == AF_INET6,
              let maskPtr = ifa.pointee.ifa_netmask
        else {
            continue
        }
        let sin6 = addrPtr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
        let maskSin6 = maskPtr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
        var rawAddr = sin6.sin6_addr
        var addrBuf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
        guard inet_ntop(AF_INET6, &rawAddr, &addrBuf, socklen_t(INET6_ADDRSTRLEN)) != nil else { continue }
        let maskBytes = withUnsafeBytes(of: maskSin6.sin6_addr) { Array($0) }
        let prefixLength = maskBytes.reduce(0) { $0 + $1.nonzeroBitCount }
        guard (1...128).contains(prefixLength) else { continue }
        links.append((ip: String(cString: addrBuf), prefixLength: prefixLength))
    }
    return links
}

/// Checks whether a private LAN IPv4 address (or HTTPS LAN URL) shares a local Wi-Fi / Ethernet subnet.
func isIPv4OnLocalSubnet(_ urlOrHost: String) -> Bool {
    let host = urlOrHost.contains("://") ? gatewayHost(urlOrHost) : urlOrHost
    guard isPrivateIp(host), let targetOctets = parseStrictIPv4Octets(host) else { return false }
    let target = (UInt32(targetOctets[0]) << 24)
        | (UInt32(targetOctets[1]) << 16)
        | (UInt32(targetOctets[2]) << 8)
        | UInt32(targetOctets[3])
    for link in activeLocalIPv4Interfaces() {
        let prefix = link.prefixLength
        guard (1...32).contains(prefix) else { continue }
        let mask: UInt32 = prefix == 32 ? 0xFFFF_FFFF : (~UInt32(0) << (32 - prefix))
        if (link.address & mask) == (target & mask) {
            return true
        }
    }
    return false
}

private struct LocalIPv4Link {
    let ip: String
    let address: UInt32
    let prefixLength: Int
}

private func activeLocalIPv4Interfaces() -> [LocalIPv4Link] {
    var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
    guard Darwin.getifaddrs(&ifaddrPtr) == 0, let first = ifaddrPtr else { return [] }
    defer { Darwin.freeifaddrs(first) }

    var links: [LocalIPv4Link] = []
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let ifa = cursor {
        defer { cursor = ifa.pointee.ifa_next }
        let flags = Int32(ifa.pointee.ifa_flags)
        guard (flags & IFF_UP) != 0, (flags & IFF_RUNNING) != 0, (flags & IFF_LOOPBACK) == 0 else {
            continue
        }
        guard let namePtr = ifa.pointee.ifa_name else { continue }
        let ifName = String(cString: namePtr)
        // Only consider Wi-Fi / Ethernet (`en*`) interfaces; skip cellular (`pdp_ip*`), tunnels (`utun*`), etc.
        guard ifName.hasPrefix("en") else { continue }
        guard let addrPtr = ifa.pointee.ifa_addr,
              Int32(addrPtr.pointee.sa_family) == AF_INET,
              let maskPtr = ifa.pointee.ifa_netmask
        else {
            continue
        }
        let sin = addrPtr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
        let maskSin = maskPtr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
        let addrBytes = withUnsafeBytes(of: sin.sin_addr) { Array($0) }
        let maskBytes = withUnsafeBytes(of: maskSin.sin_addr) { Array($0) }
        guard addrBytes.count == 4, maskBytes.count == 4 else { continue }
        let ipStr = "\(addrBytes[0]).\(addrBytes[1]).\(addrBytes[2]).\(addrBytes[3])"
        if isTailnetIp(ipStr) { continue }
        if addrBytes[0] == 169 && addrBytes[1] == 254 { continue }
        let addrInt = (UInt32(addrBytes[0]) << 24)
            | (UInt32(addrBytes[1]) << 16)
            | (UInt32(addrBytes[2]) << 8)
            | UInt32(addrBytes[3])
        let maskInt = (UInt32(maskBytes[0]) << 24)
            | (UInt32(maskBytes[1]) << 16)
            | (UInt32(maskBytes[2]) << 8)
            | UInt32(maskBytes[3])
        let prefixLength = maskInt.nonzeroBitCount
        guard (1...32).contains(prefixLength) else { continue }
        links.append(LocalIPv4Link(ip: ipStr, address: addrInt, prefixLength: prefixLength))
    }
    return links
}

// MARK: - PhoneRouteMemory

/// Route preference is not route authorization. It carries no session or credential material.
final class PhoneRouteMemory {
    private let lock = NSLock()
    private let write: (String?) -> Void
    private var keysOrder: [String] = []
    private var entries: [String: String] = [:]

    init(read: () -> String?, write: @escaping (String?) -> Void) {
        self.write = write
        if let encoded = read(), encoded.count <= MAX_MEMORY_NETWORKS * 800,
           let data = encoded.data(using: .utf8),
           let rows = try? JSONSerialization.jsonObject(with: data) as? [Any]
        {
            let start = max(0, rows.count - MAX_MEMORY_NETWORKS)
            for idx in start..<rows.count {
                guard let row = rows[idx] as? [Any], row.count == 2,
                      let key = row[0] as? String,
                      let route = row[1] as? String,
                      isValidNetworkKey(key), isValidRouteKey(route)
                else {
                    continue
                }
                if let existingIdx = keysOrder.firstIndex(of: key) {
                    keysOrder.remove(at: existingIdx)
                }
                keysOrder.append(key)
                entries[key] = route
            }
        }
    }

    convenience init(userDefaults: UserDefaults = .standard, key: String = ROUTE_MEMORY_KEY) {
        self.init(
            read: { userDefaults.string(forKey: key) },
            write: { value in
                if let value {
                    userDefaults.set(value, forKey: key)
                } else {
                    userDefaults.removeObject(forKey: key)
                }
            }
        )
    }

    func remembered(_ networkKey: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return entries[networkKey]
    }

    func remember(networkKey: String, routeKey: String) {
        guard isValidNetworkKey(networkKey), isValidRouteKey(routeKey) else { return }
        lock.lock()
        defer { lock.unlock() }
        if entries[networkKey] == routeKey && keysOrder.last == networkKey {
            return
        }
        if let existingIdx = keysOrder.firstIndex(of: networkKey) {
            keysOrder.remove(at: existingIdx)
        }
        keysOrder.append(networkKey)
        entries[networkKey] = routeKey
        while keysOrder.count > MAX_MEMORY_NETWORKS {
            let evicted = keysOrder.removeFirst()
            entries.removeValue(forKey: evicted)
        }
        let rows: [[String]] = keysOrder.compactMap { k in
            guard let r = entries[k] else { return nil }
            return [k, r]
        }
        if let data = try? JSONSerialization.data(withJSONObject: rows),
           let encoded = String(data: data, encoding: .utf8)
        {
            write(encoded)
        }
    }

    func clear() {
        lock.lock()
        defer { lock.unlock() }
        keysOrder.removeAll()
        entries.removeAll()
        write(nil)
    }
}

// MARK: - Staggered Route Racing & Paired Route Selection

final class PhoneRouteProbe {
    private let lock = NSLock()
    private let publishPinFailure: (Error) -> Void
    private var cancellations: [() -> Void] = []
    private var cancelled = false

    init(publishPinFailure: @escaping (Error) -> Void) {
        self.publishPinFailure = publishPinFailure
    }

    var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }

    func onCancel(_ action: @escaping () -> Void) {
        let shouldRunNow: Bool
        lock.lock()
        if cancelled {
            shouldRunNow = true
        } else {
            cancellations.append(action)
            shouldRunNow = false
        }
        lock.unlock()
        if shouldRunNow {
            action()
        }
    }

    @discardableResult
    func reportPinFailure(_ failure: Error) -> Bool {
        guard isPinMismatchError(failure) else { return false }
        publishPinFailure(failure)
        return true
    }

    func cancel() {
        lock.lock()
        cancelled = true
        let actions = cancellations
        cancellations.removeAll()
        lock.unlock()
        for action in actions {
            action()
        }
    }
}

private final class RouteRaceAttempt {
    let probe: PhoneRouteProbe
    var finished = false
    var error: Error?
    init(probe: PhoneRouteProbe) { self.probe = probe }
}

private final class RouteRaceState {
    let condition = NSCondition()
    let pinGateLock = NSLock()
    var pinGateError: Error?
    var pinGateClosed = false
    var attempts: [RouteRaceAttempt] = []
    var closed = false
    var firstSuccess: Int?
    var preferredLan: Int?
    var selected: Int?
    var rejected = false

    func publishPin(_ err: Error) {
        pinGateLock.lock()
        if !pinGateClosed && pinGateError == nil {
            pinGateError = err
        }
        pinGateLock.unlock()
        condition.lock()
        condition.broadcast()
        condition.unlock()
    }

    func checkPinGate() -> Error? {
        pinGateLock.lock()
        defer { pinGateLock.unlock() }
        return pinGateError
    }

    func closePinGateAndRead() -> Error? {
        pinGateLock.lock()
        defer { pinGateLock.unlock() }
        pinGateClosed = true
        return pinGateError
    }
}

/// Probes candidates in staggered priority order on a concurrent queue.
/// Returning `false` from `probe` means the endpoint was reachable but rejected auth.
/// Pin mismatches immediately abort the race and are never replaced by a competing success.
func racePhoneRoutes<T>(
    candidates: [T],
    isLan: @escaping (T) -> Bool,
    probe: @escaping (T, PhoneRouteProbe) throws -> Bool,
    onProbeFinished: @escaping (T, Bool?, Error?, Int64) -> Void = { _, _, _, _ in },
    staggerMs: Int64 = 300,
    startFirstPairTogether: Bool = false
) throws -> T? {
    guard (0...10_000).contains(staggerMs) else {
        throw GatewayError("INVALID_ARGUMENT", "staggerMs out of range")
    }
    guard !candidates.isEmpty else {
        throw GatewayError("NO_AVAILABLE_ROUTE", "No reachable route")
    }

    let state = RouteRaceState()
    let staggerNs = UInt64(staggerMs) * 1_000_000
    let firstLaunchNs = DispatchTime.now().uptimeNanoseconds
    let workerQueue = DispatchQueue.global(qos: .userInitiated)

    func start(index: Int) {
        let attempt = RouteRaceAttempt(probe: PhoneRouteProbe(publishPinFailure: { state.publishPin($0) }))
        state.attempts.append(attempt)
        let route = candidates[index]
        workerQueue.async {
            let beganNs = DispatchTime.now().uptimeNanoseconds
            var accepted: Bool?
            var failure: Error?
            do {
                accepted = try probe(route, attempt.probe)
            } catch {
                failure = error
            }
            let completedNs = DispatchTime.now().uptimeNanoseconds
            let mismatch = failure.map { attempt.probe.reportPinFailure($0) } ?? false

            state.condition.lock()
            if state.closed {
                state.condition.unlock()
                return
            }
            attempt.finished = true
            if !mismatch {
                if let failure {
                    attempt.error = failure
                } else if accepted == true {
                    if state.firstSuccess == nil { state.firstSuccess = index }
                    if isLan(route) && (completedNs &- firstLaunchNs) <= staggerNs && state.preferredLan == nil {
                        state.preferredLan = index
                    }
                } else {
                    state.rejected = true
                }
            }
            let elapsedMs = Int64((completedNs &- beganNs) / 1_000_000)
            onProbeFinished(route, accepted, failure, elapsedMs)
            state.condition.broadcast()
            state.condition.unlock()
        }
    }

    defer {
        state.condition.lock()
        state.closed = true
        let snapshot = state.attempts
        let winnerIndex = state.selected
        state.condition.unlock()
        _ = state.closePinGateAndRead()
        for (idx, attempt) in snapshot.enumerated() where idx != winnerIndex && !attempt.finished {
            attempt.probe.cancel()
        }
    }

    state.condition.lock()
    defer { state.condition.unlock() }

    while true {
        if let pinErr = state.checkPinGate() {
            throw pinErr
        }
        let elapsedNs = DispatchTime.now().uptimeNanoseconds &- firstLaunchNs
        if let winner = state.preferredLan ?? state.firstSuccess {
            let waitForLan = !isLan(candidates[winner])
                && elapsedNs < staggerNs
                && state.attempts.indices.contains(where: { !state.attempts[$0].finished && isLan(candidates[$0]) })
            if !waitForLan {
                if let pinErr = state.closePinGateAndRead() {
                    throw pinErr
                }
                state.selected = winner
                return candidates[winner]
            }
            let remainingSec = Double(staggerNs - elapsedNs) / 1_000_000_000.0
            state.condition.wait(until: Date(timeIntervalSinceNow: max(0.001, remainingSec)))
            continue
        }

        let next = state.attempts.count
        if next < candidates.count {
            let wave = startFirstPairTogether ? max(0, next - 1) : next
            let launchTargetNs = UInt64(min(wave, 2)) * staggerNs
            if elapsedNs >= launchTargetNs {
                start(index: next)
            } else {
                let waitSec = Double(launchTargetNs - elapsedNs) / 1_000_000_000.0
                state.condition.wait(until: Date(timeIntervalSinceNow: max(0.001, waitSec)))
            }
        } else if state.attempts.allSatisfy(\.finished) {
            if state.rejected { return nil }
            if let authErr = state.attempts.first(where: { isRelayAuthUnauthorizedError($0.error) })?.error {
                throw authErr
            }
            if let lastErr = state.attempts.last(where: { $0.error != nil })?.error {
                throw lastErr
            }
            throw GatewayError("NO_AVAILABLE_ROUTE", "No reachable route")
        } else {
            state.condition.wait()
        }
    }
}

func selectPairedRoute(
    ordered: [GatewaySession],
    nearby: @escaping (GatewaySession) -> Bool,
    discover: (() -> [GatewaySession])?,
    check: @escaping (GatewaySession, PhoneRouteProbe) throws -> Bool,
    observe: @escaping (GatewaySession, Bool?, Error?, Int64) -> Void = { _, _, _, _ in }
) throws -> GatewaySession? {
    final class RaceCandidate {
        var session: GatewaySession?
        let isDiscovery: Bool
        init(_ session: GatewaySession?) {
            self.session = session
            self.isDiscovery = (session == nil)
        }
    }

    let allowed = ordered.filter { $0.allowsRoute($0.routeKind) }
    var targets = allowed.map { RaceCandidate($0) }
    let preferred = allowed.first?.preferredRoute
    let tailFirst = preferred == "tailscale" && allowed.first?.routeKind == .tailscale
    let relayFirst = preferred == "relay" && allowed.first?.routeKind == .relay
    let remoteFirst = tailFirst || relayFirst
    let firstSession = ordered.first
    let canDiscover = discover != nil
        && firstSession?.allowsRoute(.lan) != false
        && firstSession?.routeMode != .relayOnly
        && firstSession?.routeMode != .tailscaleOnly
    let preferDiscovery = canDiscover && !remoteFirst && !allowed.contains(where: nearby)

    if canDiscover {
        let index: Int
        if tailFirst {
            index = allowed.prefix(while: { $0.routeKind == .tailscale }).count
        } else if relayFirst {
            index = allowed.prefix(while: { $0.routeKind == .relay }).count
        } else if preferDiscovery {
            index = 0
        } else {
            index = min(1, targets.count)
        }
        targets.insert(RaceCandidate(nil), at: index)
    }

    let winner = try racePhoneRoutes(
        candidates: targets,
        isLan: { candidate in
            switch preferred {
            case "tailscale":
                return !candidate.isDiscovery && candidate.session?.routeKind == .tailscale
            case "relay":
                return !candidate.isDiscovery && candidate.session?.routeKind == .relay
            case "lan":
                return candidate.isDiscovery || candidate.session?.routeKind == .lan
            default:
                return candidate.isDiscovery || (candidate.session.map(nearby) ?? false)
            }
        },
        probe: { candidate, probe in
            if let known = candidate.session {
                return try check(known, probe)
            }
            guard let discover else {
                throw GatewayError("NO_AVAILABLE_ROUTE", "Discovery unavailable")
            }
            let live = discover()
            var unavailable: Error?
            var rejected = false
            var found: GatewaySession?
            for route in live {
                if probe.isCancelled {
                    throw GatewayError("CANCELLED", "Discovery cancelled")
                }
                guard route.routeKind == .lan && route.allowsRoute(.lan) else { continue }
                do {
                    let ok = try check(route, probe)
                    if ok {
                        found = route
                        break
                    } else {
                        rejected = true
                    }
                } catch {
                    if isPinMismatchError(error) { throw error }
                    unavailable = error
                }
            }
            if found == nil && !rejected {
                throw unavailable ?? GatewayError("NO_AVAILABLE_ROUTE", "No nearby gateway discovered")
            }
            candidate.session = found
            return found != nil
        },
        onProbeFinished: { target, ok, error, elapsed in
            if let session = target.session {
                observe(session, ok, error, elapsed)
            }
        },
        startFirstPairTogether: canDiscover && !remoteFirst
    )
    return winner?.session
}

/// Unified route selection wrapper that treats untrusted private RFC1918 LAN certificate mismatches
/// on foreign Wi-Fi (same subnet + same private IP belonging to another host) as non-paired hosts
/// when remote fallback routes (Relay / Tailscale) are enabled.
///
/// Security invariants preserved strictly:
/// - Pinned TLS rejects any colliding LAN certificate before any session cookie is transmitted.
/// - A colliding LAN host is NEVER trusted or connected to.
/// - Any pin mismatch on `.tailscale` or `.relay`, or in `.lanOnly` / LAN-only pairings, STILL
///   fails closed immediately with a certificate pin mismatch error.
func selectVerifiedPairedRoute(
    ordered: [GatewaySession],
    nearby: @escaping (GatewaySession) -> Bool,
    discover: (() -> [GatewaySession])?,
    allowRemoteFallbackOnLanPinMismatch: Bool,
    check: @escaping (GatewaySession, PhoneRouteProbe) throws -> Bool,
    observe: @escaping (GatewaySession, Bool?, Error?, Int64) -> Void = { _, _, _, _ in },
    onForeignLanPinMismatch: @escaping (GatewaySession, Error) -> Void = { _, _ in }
) throws -> GatewaySession? {
    let canIsolateForeignLanPin = allowRemoteFallbackOnLanPinMismatch
        && ordered.contains(where: { $0.routeKind != .lan })
    guard canIsolateForeignLanPin else {
        return try selectPairedRoute(
            ordered: ordered,
            nearby: nearby,
            discover: discover,
            check: check,
            observe: observe
        )
    }
    return try selectPairedRoute(
        ordered: ordered,
        nearby: nearby,
        discover: discover,
        check: { candidate, raceProbe in
            guard candidate.routeKind == .lan else {
                return try check(candidate, raceProbe)
            }
            let lanProbe = PhoneRouteProbe { _ in
                // Do NOT poison global race pinGate for a colliding RFC1918 host on foreign Wi-Fi.
            }
            raceProbe.onCancel { lanProbe.cancel() }
            do {
                return try check(candidate, lanProbe)
            } catch {
                if isPinMismatchError(error) {
                    onForeignLanPinMismatch(candidate, error)
                    throw URLError(.cannotConnectToHost)
                }
                throw error
            }
        },
        observe: observe
    )
}
