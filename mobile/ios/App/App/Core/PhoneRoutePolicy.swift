import Foundation

// MARK: - Transport Classes & Phone Route Mode

/// Transport classes supported by AgentRelay phone routing.
enum RouteKind: String, Codable, CaseIterable {
    case lan
    case tailscale
    case relay
}

/// The phone can narrow the computer's choices but cannot re-enable a closed listener.
enum PhoneRouteMode: String, Codable, CaseIterable {
    case follow = "follow"
    case auto = "auto"
    case lanOnly = "lan"
    case tailscaleOnly = "tailscale"
    case relayOnly = "relay"
    case lanFirst = "lan-first"
    case tailscaleFirst = "tailscale-first"
    case relayFirst = "relay-first"

    var wire: String { rawValue }

    func allows(_ kind: RouteKind) -> Bool {
        switch self {
        case .lanOnly:
            return kind == .lan
        case .tailscaleOnly:
            return kind == .tailscale
        case .relayOnly:
            return kind == .relay
        case .follow, .auto, .lanFirst, .tailscaleFirst, .relayFirst:
            return true
        }
    }

    func allows(lan: Bool) -> Bool {
        allows(lan ? .lan : .tailscale)
    }

    static func parse(_ value: String?) -> PhoneRouteMode? {
        guard let value else { return nil }
        return PhoneRouteMode(rawValue: value)
    }
}

// MARK: - Computer Route Policy

struct ComputerRoutePolicy: Equatable, Codable {
    let revision: Int64
    let lanEnabled: Bool
    let tailscaleEnabled: Bool
    let preferred: String
    let relayEnabled: Bool
    let preferredV2: String?

    init(
        revision: Int64,
        lanEnabled: Bool,
        tailscaleEnabled: Bool,
        preferred: String,
        relayEnabled: Bool = false,
        preferredV2: String? = nil
    ) {
        self.revision = revision
        self.lanEnabled = lanEnabled
        self.tailscaleEnabled = tailscaleEnabled
        self.preferred = preferred
        self.relayEnabled = relayEnabled
        self.preferredV2 = preferredV2
    }

    func effectivePreferred() -> String {
        if let v2 = preferredV2, !v2.isEmpty {
            return v2
        }
        return preferred
    }

    func toJSON() -> [String: Any] {
        var obj: [String: Any] = [
            "revision": revision,
            "lanEnabled": lanEnabled,
            "tailscaleEnabled": tailscaleEnabled,
            "relayEnabled": relayEnabled,
            "preferred": preferred,
        ]
        if let v2 = preferredV2, !v2.isEmpty {
            obj["preferredV2"] = v2
        }
        return obj
    }

    private static func isValidPreferred(_ value: String) -> Bool {
        value == "auto" || value == "lan" || value == "tailscale" || value == "relay"
    }

    /// Parses a `ComputerRoutePolicy` either from an outer gateway payload containing
    /// `"routePolicy"` or directly from a policy dictionary (such as `toJSON()`).
    /// Returns `nil` for outer gateway payloads predating per-computer settings.
    static func from(json: [String: Any]) throws -> ComputerRoutePolicy? {
        let policyDict: [String: Any]
        if let nestedRaw = json["routePolicy"] {
            if nestedRaw is NSNull { return nil }
            guard let dict = nestedRaw as? [String: Any] else {
                throw GatewayError("INVALID_POLICY", "Invalid routePolicy object")
            }
            policyDict = dict
        } else if json["revision"] != nil || json["lanEnabled"] != nil
            || json["tailscaleEnabled"] != nil || json["preferred"] != nil
        {
            policyDict = json
        } else {
            return nil
        }

        guard let revision = jsonStrictInt64(policyDict["revision"]), revision >= 0 else {
            throw GatewayError("INVALID_POLICY", "Invalid routePolicy.revision")
        }
        guard let lan = jsonStrictBool(policyDict["lanEnabled"]) else {
            throw GatewayError("INVALID_POLICY", "Invalid routePolicy.lanEnabled")
        }
        guard let tailscale = jsonStrictBool(policyDict["tailscaleEnabled"]) else {
            throw GatewayError("INVALID_POLICY", "Invalid routePolicy.tailscaleEnabled")
        }
        let relay: Bool
        if let rawRelay = policyDict["relayEnabled"], !(rawRelay is NSNull) {
            guard let parsedRelay = jsonStrictBool(rawRelay) else {
                throw GatewayError("INVALID_POLICY", "Invalid routePolicy.relayEnabled")
            }
            relay = parsedRelay
        } else {
            relay = false
        }
        guard let preferred = policyDict["preferred"] as? String, isValidPreferred(preferred) else {
            throw GatewayError("INVALID_POLICY", "Invalid routePolicy.preferred")
        }
        let rawPreferredV2: String?
        if let v2Raw = policyDict["preferredV2"], !(v2Raw is NSNull) {
            guard let v2Str = v2Raw as? String else {
                throw GatewayError("INVALID_POLICY", "Invalid routePolicy.preferredV2")
            }
            rawPreferredV2 = v2Str.isEmpty ? nil : v2Str
        } else {
            rawPreferredV2 = nil
        }
        let effective = rawPreferredV2 ?? preferred
        guard isValidPreferred(effective) else {
            throw GatewayError("INVALID_POLICY", "Invalid routePolicy.preferredV2")
        }

        return ComputerRoutePolicy(
            revision: revision,
            lanEnabled: lan,
            tailscaleEnabled: tailscale,
            preferred: preferred,
            relayEnabled: relay,
            preferredV2: rawPreferredV2
        )
    }
}

// MARK: - GatewaySession

struct GatewaySession: Equatable, Codable {
    var origin: String
    var name: String
    var cookie: String
    var issuedAt: Int64
    var tailnetOrigin: String?
    var fallbackIp: String?
    var useFallback: Bool
    var fingerprint: String?
    var lanUrls: [String]
    var lanRoute: String?
    var identityOrigin: String?
    var routeMode: PhoneRouteMode
    var routePolicy: ComputerRoutePolicy?
    var relays: [RelayEndpoint]
    var knownRelays: [RelayEndpoint]
    var relayRoute: RelayEndpoint?
    var quarantinedRelays: [QuarantinedRelayEndpoint]

    init(
        origin: String,
        name: String,
        cookie: String,
        issuedAt: Int64,
        tailnetOrigin: String? = nil,
        fallbackIp: String? = nil,
        useFallback: Bool = false,
        fingerprint: String? = nil,
        lanUrls: [String] = [],
        lanRoute: String? = nil,
        identityOrigin: String? = nil,
        routeMode: PhoneRouteMode = .follow,
        routePolicy: ComputerRoutePolicy? = nil,
        relays: [RelayEndpoint] = [],
        knownRelays: [RelayEndpoint] = [],
        relayRoute: RelayEndpoint? = nil,
        quarantinedRelays: [QuarantinedRelayEndpoint] = []
    ) {
        self.origin = origin
        self.name = name
        self.cookie = cookie
        self.issuedAt = issuedAt
        self.tailnetOrigin = tailnetOrigin
        self.fallbackIp = fallbackIp
        self.useFallback = useFallback
        self.fingerprint = fingerprint
        self.lanUrls = lanUrls
        self.lanRoute = lanRoute
        self.identityOrigin = identityOrigin
        self.routeMode = routeMode
        self.routePolicy = routePolicy
        self.relays = relays
        self.knownRelays = knownRelays
        self.relayRoute = relayRoute
        self.quarantinedRelays = quarantinedRelays
    }

    var routeKind: RouteKind {
        if relayRoute != nil { return .relay }
        if lanRoute != nil { return .lan }
        return .tailscale
    }

    func allowsRoute(_ kind: RouteKind) -> Bool {
        guard routeMode.allows(kind) else { return false }
        switch kind {
        case .lan:
            return routePolicy?.lanEnabled != false
        case .tailscale:
            return routePolicy?.tailscaleEnabled != false
        case .relay:
            return routePolicy?.relayEnabled != false
        }
    }

    func allowsRoute(lan: Bool) -> Bool {
        allowsRoute(lan ? .lan : .tailscale)
    }

    var preferredRoute: String {
        switch routeMode {
        case .follow:
            return routePolicy?.effectivePreferred() ?? "auto"
        case .lanFirst, .lanOnly:
            return "lan"
        case .tailscaleFirst, .tailscaleOnly:
            return "tailscale"
        case .relayFirst, .relayOnly:
            return "relay"
        case .auto:
            return "auto"
        }
    }

    func needsPolicyReconnect(updated: GatewaySession) -> Bool {
        if !updated.allowsRoute(routeKind) || preferredRoute != updated.preferredRoute {
            return true
        }
        if routePolicy != updated.routePolicy {
            switch updated.preferredRoute {
            case "lan":
                return routeKind != .lan && updated.allowsRoute(.lan)
            case "tailscale":
                return routeKind != .tailscale && updated.allowsRoute(.tailscale)
            case "relay":
                return routeKind != .relay && updated.allowsRoute(.relay)
            default:
                return false
            }
        }
        return false
    }
}

// MARK: - Explicit Device Policy Notices & Read-Only Refusals

/// A permission refusal is not a lost login. Only use explicit server signals,
/// never infer a device policy from a generic 403 or an unrelated RPC error.
func phoneAccessNotice(statusCode: Int, bodyData: Data?) -> String? {
    guard statusCode == 403, let bodyData, !bodyData.isEmpty else { return nil }
    let slice = bodyData.count > 1024 ? Data(bodyData.prefix(1024)) : bodyData
    guard let obj = try? JSONSerialization.jsonObject(with: slice) as? [String: Any],
          let code = obj["code"] as? String
    else {
        return nil
    }
    switch code {
    case "device_paused":
        return "paused"
    case "device_readonly":
        return "readonly"
    default:
        return nil
    }
}

func phoneReadOnlyRefusal(frame: [String: Any]) -> Bool {
    guard let error = frame["error"] as? [String: Any],
          let type = frame["type"] as? String
    else {
        return false
    }
    let message = error["message"] as? String
    switch type {
    case "rpc.error":
        return jsonStrictInt64(error["code"]) == -32003
            && message == "此设备仅可查看，无法执行操作。"
    case "server.request.failed":
        return message == "此设备仅可查看，无法提交审批或回答。"
    default:
        return false
    }
}
