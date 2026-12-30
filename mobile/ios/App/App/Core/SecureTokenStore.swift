import Foundation
import Security

// MARK: - Storage Backend Abstraction

internal enum TokenStoreBackendError: Error {
    case corruptItem
    case interactionNotAllowed
    case writeFailed(OSStatus)
}

internal protocol TokenStoreBackend: AnyObject {
    func getRaw(_ key: String) throws -> String?
    func putRaw(_ key: String, value: String) throws
    func removeAndPut(removeKeys: [String], putValues: [String: String]) throws
}

/// Production iOS Keychain backend using `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`
/// so pairing cookies and relay credentials never migrate off-device via backups or iCloud Keychain.
internal final class KeychainTokenStoreBackend: TokenStoreBackend {
    private let service: String

    init(service: String) {
        self.service = service
    }

    func getRaw(_ key: String) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return nil
        }
        if status == errSecInteractionNotAllowed {
            throw TokenStoreBackendError.interactionNotAllowed
        }
        if status == errSecDecode || status == errSecAuthFailed {
            throw TokenStoreBackendError.corruptItem
        }
        guard status == errSecSuccess, let data = item as? Data,
              let string = String(data: data, encoding: .utf8)
        else {
            throw TokenStoreBackendError.corruptItem
        }
        return string
    }

    func putRaw(_ key: String, value: String) throws {
        guard let data = value.data(using: .utf8) else {
            throw TokenStoreBackendError.corruptItem
        }
        let lookupQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(lookupQuery as CFDictionary, attributesToUpdate as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = lookupQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            if addStatus == errSecSuccess {
                return
            }
            if addStatus == errSecDuplicateItem {
                let retryStatus = SecItemUpdate(lookupQuery as CFDictionary, attributesToUpdate as CFDictionary)
                if retryStatus == errSecSuccess { return }
                throw TokenStoreBackendError.writeFailed(retryStatus)
            }
            throw TokenStoreBackendError.writeFailed(addStatus)
        }
        throw TokenStoreBackendError.writeFailed(updateStatus)
    }

    func removeAndPut(removeKeys: [String], putValues: [String: String]) throws {
        for key in removeKeys {
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: key,
            ]
            let status = SecItemDelete(query as CFDictionary)
            if status != errSecSuccess && status != errSecItemNotFound {
                throw TokenStoreBackendError.writeFailed(status)
            }
        }
        for (key, value) in putValues {
            try putRaw(key, value: value)
        }
    }
}

/// Pure in-memory backend for unit tests without Keychain entitlements.
internal final class InMemoryTokenStoreBackend: TokenStoreBackend {
    var storage: [String: String] = [:]
    var failNextReadAsCorrupt = false

    func getRaw(_ key: String) throws -> String? {
        if failNextReadAsCorrupt {
            failNextReadAsCorrupt = false
            throw TokenStoreBackendError.corruptItem
        }
        return storage[key]
    }

    func putRaw(_ key: String, value: String) throws {
        storage[key] = value
    }

    func removeAndPut(removeKeys: [String], putValues: [String: String]) throws {
        for key in removeKeys {
            storage.removeValue(forKey: key)
        }
        for (key, value) in putValues {
            storage[key] = value
        }
    }
}

// MARK: - Stored Session Parsing & Legacy Migration

private func parseStoredLanUrl(_ raw: String?) -> String? {
    guard let url = parseSafeHttpsOriginURL(raw), isPrivateIp(url.host ?? "") else { return nil }
    return canonicalHttpsOriginString(url)
}

private func parseStoredTailnetOrigin(_ raw: String?) -> String? {
    guard let url = parseSafeHttpsOriginURL(raw) else { return nil }
    let host = url.host ?? ""
    guard isMagicDns(host) || isTailnetIp(host) else { return nil }
    return canonicalHttpsOriginString(url)
}

/// Separates core pairing identity parsing from per-item candidate route validation.
/// Only structurally unreadable root JSON or missing core identity throws;
/// legacy/incompatible individual routes are quarantined without discarding pairing identity.
internal func parseStoredGatewaySession(
    _ json: [String: Any],
    allowLoopback: Bool = false
) throws -> GatewaySession {
    guard let name = json["name"] as? String,
          let origin = json["origin"] as? String,
          let cookie = json["cookie"] as? String,
          let issuedAt = jsonStrictInt64(json["issuedAt"])
    else {
        throw GatewayError("CORRUPT_SESSION", "Missing core pairing identity fields")
    }

    let fingerprint = (json["fingerprint"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let identityOrigin = (json["identityOrigin"] as? String).flatMap { $0.isEmpty ? nil : $0 }

    var quarantined: [QuarantinedRelayEndpoint] = []
    var quarantinedIds = Set<String>()
    if let existingQ = json["quarantinedRelays"] as? [Any] {
        for i in 0..<min(existingQ.count, MAX_RELAYS) {
            if let obj = existingQ[i] as? [String: Any] {
                let q = QuarantinedRelayEndpoint.fromStoredJSON(obj, fallbackIndex: i)
                let dedupKey = q.id ?? "legacy-\(i)"
                if quarantinedIds.insert(dedupKey).inserted {
                    quarantined.append(q)
                }
            }
        }
    }

    let relays = parseRelayAnyArrayPreservingValid(
        json["relays"] as? [Any],
        allowLoopback: allowLoopback,
        quarantinedOut: &quarantined,
        quarantinedIds: &quarantinedIds
    )
    let knownRelays = parseRelayAnyArrayPreservingValid(
        json["knownRelays"] as? [Any],
        allowLoopback: allowLoopback,
        quarantinedOut: &quarantined,
        quarantinedIds: &quarantinedIds
    )
    let relayRouteId = (json["relayRouteId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    // Active reference is automatically cleared when the previously selected relay was quarantined.
    let relayRoute = relayRouteId.flatMap { id in relays.first(where: { $0.id == id }) }

    var lanUrls: [String] = []
    var seenLan = Set<String>()
    if let rawLan = json["lanUrls"] as? [Any] {
        for idx in 0..<min(rawLan.count, 12) {
            if let str = rawLan[idx] as? String,
               let parsed = parseStoredLanUrl(str),
               seenLan.insert(parsed).inserted
            {
                lanUrls.append(parsed)
            }
        }
    }
    let lanRoute = parseStoredLanUrl(json["lanRoute"] as? String)
    let tailnetOrigin = parseStoredTailnetOrigin(json["tailnetOrigin"] as? String)
    let fallbackIp = (json["fallbackIp"] as? String).flatMap { !$0.isEmpty && isTailnetIp($0) ? $0 : nil }
    let useFallback = jsonStrictBool(json["useFallback"]) ?? false
    let routeMode = PhoneRouteMode.parse(json["routeMode"] as? String) ?? .follow
    let routePolicy = try? ComputerRoutePolicy.from(json: json)

    return GatewaySession(
        origin: origin,
        name: name,
        cookie: cookie,
        issuedAt: issuedAt,
        tailnetOrigin: tailnetOrigin,
        fallbackIp: fallbackIp,
        useFallback: useFallback,
        fingerprint: fingerprint,
        lanUrls: lanUrls,
        lanRoute: lanRoute,
        identityOrigin: identityOrigin,
        routeMode: routeMode,
        routePolicy: routePolicy,
        relays: relays,
        knownRelays: knownRelays,
        relayRoute: relayRoute,
        quarantinedRelays: quarantined
    )
}

// MARK: - SecureTokenStore

final class SecureTokenStore {
    static let shared = SecureTokenStore()

    private static let keySession = "session"
    private static let keyInstallation = "installation"
    private static let keyPairingNamespaces = "pairing_namespaces"
    private static let keyPairingRouteModes = "pairing_route_modes"
    private static let keyRecoveryReason = "recovery_reason"

    private let lock = NSLock()
    private let backend: TokenStoreBackend
    private let allowLoopback: Bool

    private var cachedRawSession: String?
    private var cachedSession: GatewaySession?

    init(service: String = "local.deskduo.app.securestore") {
        self.backend = KeychainTokenStoreBackend(service: service)
        self.allowLoopback = false
    }

    init(inMemory: Bool, allowLoopback: Bool = false) {
        if inMemory {
            self.backend = InMemoryTokenStoreBackend()
        } else {
            self.backend = KeychainTokenStoreBackend(service: "local.deskduo.app.securestore")
        }
        self.allowLoopback = allowLoopback
    }

    internal init(backend: TokenStoreBackend, allowLoopback: Bool = false) {
        self.backend = backend
        self.allowLoopback = allowLoopback
    }

    func installId() -> String {
        lock.lock()
        defer { lock.unlock() }
        if let existing = readRecoverableLocked(Self.keyInstallation), !existing.isEmpty {
            return existing
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess {
            for i in 0..<bytes.count {
                bytes[i] = UInt8.random(in: 0...255)
            }
        }
        let id = Data(bytes)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        try? backend.putRaw(Self.keyInstallation, value: id)
        return id
    }

    func session() -> GatewaySession? {
        lock.lock()
        defer { lock.unlock() }
        return sessionLocked()
    }

    func recoveryReason() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return try? backend.getRaw(Self.keyRecoveryReason)
    }

    /// Store settings by paired certificate, never by an IP that may be recycled by DHCP.
    func routeModeFor(fingerprint: String) -> PhoneRouteMode {
        lock.lock()
        defer { lock.unlock() }
        if let current = sessionLocked(), current.fingerprint == fingerprint {
            return current.routeMode
        }
        let modes = knownModesLocked()
        return PhoneRouteMode.parse(modes[fingerprint]) ?? .follow
    }

    func savePairedSession(_ session: GatewaySession) -> GatewaySession {
        lock.lock()
        defer { lock.unlock() }

        let previousSession = sessionLocked()
        let previousAssoc = pairingAssociation(previousSession)
        if let previousSession {
            rememberModeLocked(previousSession)
        }
        var (order, known) = knownPairingsLocked()
        if let (prevPin, prevStable) = previousAssoc {
            if let idx = order.firstIndex(of: prevPin) { order.remove(at: idx) }
            order.append(prevPin)
            known[prevPin] = prevStable
        }

        var updated = session
        updated.quarantinedRelays = []
        if let pin = session.fingerprint, isValidSha256Hex(pin),
           let stable = try? pairingNamespace(fingerprint: pin, known: known)
        {
            if let idx = order.firstIndex(of: pin) { order.remove(at: idx) }
            order.append(pin)
            known[pin] = stable
            rememberPairingsLocked(order: order, known: known)
            // Drafts, image blobs, model preferences and dispatch markers use this
            // stable namespace. Adopting it in one save preserves all of them.
            updated.identityOrigin = stable
        }

        saveSessionLocked(updated)
        return updated
    }

    func saveSession(_ session: GatewaySession) {
        lock.lock()
        defer { lock.unlock() }
        saveSessionLocked(session)
    }

    /// Reset is deliberately independent of decrypting any previous credential.
    func clearSession(forgetPairing: Bool = false) {
        lock.lock()
        defer { lock.unlock() }
        if !forgetPairing, let current = sessionLocked(),
           let (pin, stable) = pairingAssociation(current)
        {
            rememberModeLocked(current)
            var (order, known) = knownPairingsLocked()
            if let idx = order.firstIndex(of: pin) { order.remove(at: idx) }
            order.append(pin)
            known[pin] = stable
            rememberPairingsLocked(order: order, known: known)
        }
        var toRemove = [Self.keySession, Self.keyRecoveryReason]
        if forgetPairing {
            toRemove.append(Self.keyPairingNamespaces)
            toRemove.append(Self.keyPairingRouteModes)
        }
        try? backend.removeAndPut(removeKeys: toRemove, putValues: [:])
        cachedRawSession = nil
        cachedSession = nil
    }

    // MARK: - Private Locked Helpers

    private func sessionLocked() -> GatewaySession? {
        guard let raw = readRecoverableLocked(Self.keySession) else {
            return nil
        }
        if let cachedRawSession, cachedRawSession == raw, let cachedSession {
            return cachedSession
        }
        guard let data = raw.data(using: .utf8),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else {
            recoverUnreadableLocked()
            return nil
        }
        do {
            let parsed = try parseStoredGatewaySession(json, allowLoopback: allowLoopback)
            cachedRawSession = raw
            cachedSession = parsed
            return parsed
        } catch {
            recoverUnreadableLocked()
            return nil
        }
    }

    private func saveSessionLocked(_ session: GatewaySession) {
        var payload: [String: Any] = [
            "name": session.name,
            "origin": session.origin,
            "cookie": session.cookie,
            "issuedAt": session.issuedAt,
            "useFallback": session.useFallback,
            "lanUrls": session.lanUrls,
            "routeMode": session.routeMode.wire,
            "relays": session.relays.map { $0.toJSON() },
            "knownRelays": session.knownRelays.map { $0.toJSON() },
        ]
        if let fallbackIp = session.fallbackIp { payload["fallbackIp"] = fallbackIp }
        if let identityOrigin = session.identityOrigin { payload["identityOrigin"] = identityOrigin }
        if let tailnetOrigin = session.tailnetOrigin { payload["tailnetOrigin"] = tailnetOrigin }
        if let fingerprint = session.fingerprint { payload["fingerprint"] = fingerprint }
        if let lanRoute = session.lanRoute { payload["lanRoute"] = lanRoute }
        if let routePolicy = session.routePolicy { payload["routePolicy"] = routePolicy.toJSON() }
        if let relayRouteId = session.relayRoute?.id { payload["relayRouteId"] = relayRouteId }
        if !session.quarantinedRelays.isEmpty {
            payload["quarantinedRelays"] = session.quarantinedRelays.map { $0.toJSON() }
        }

        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let encoded = String(data: data, encoding: .utf8)
        else {
            return
        }
        try? backend.removeAndPut(
            removeKeys: [Self.keyRecoveryReason],
            putValues: [Self.keySession: encoded]
        )
        cachedRawSession = encoded
        cachedSession = session
    }

    private func readRecoverableLocked(_ key: String) -> String? {
        do {
            return try backend.getRaw(key)
        } catch TokenStoreBackendError.interactionNotAllowed {
            // Device locked before first unlock: do NOT wipe pairing credentials.
            return nil
        } catch {
            recoverUnreadableLocked()
            return nil
        }
    }

    private func recoverUnreadableLocked() {
        cachedRawSession = nil
        cachedSession = nil
        try? backend.removeAndPut(
            removeKeys: [
                Self.keySession,
                Self.keyInstallation,
                Self.keyPairingNamespaces,
                Self.keyPairingRouteModes,
            ],
            putValues: [Self.keyRecoveryReason: "PAIRING_UNREADABLE"]
        )
    }

    private func knownModesLocked() -> [String: String] {
        guard let raw = readRecoverableLocked(Self.keyPairingRouteModes),
              let data = raw.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else {
            return [:]
        }
        var modes: [String: String] = [:]
        for (k, v) in dict {
            if let s = v as? String, !s.isEmpty {
                modes[k] = s
            }
        }
        return modes
    }

    private func rememberModeLocked(_ session: GatewaySession) {
        guard let pin = session.fingerprint else { return }
        var modes = knownModesLocked()
        if session.routeMode == .follow {
            modes.removeValue(forKey: pin)
        } else {
            modes[pin] = session.routeMode.wire
        }
        let (order, _) = knownPairingsLocked()
        let retainedKeys = Array((order + [pin]).suffix(32))
        var retained: [String: String] = [:]
        for key in retainedKeys {
            if let val = modes[key] {
                retained[key] = val
            }
        }
        if let data = try? JSONSerialization.data(withJSONObject: retained),
           let encoded = String(data: data, encoding: .utf8)
        {
            try? backend.putRaw(Self.keyPairingRouteModes, value: encoded)
        }
    }

    private func knownPairingsLocked() -> ([String], [String: String]) {
        guard let raw = readRecoverableLocked(Self.keyPairingNamespaces),
              let data = raw.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else {
            return ([], [:])
        }
        var order: [String] = []
        var map: [String: String] = [:]
        for (k, v) in dict {
            if let s = v as? String, !s.isEmpty {
                order.append(k)
                map[k] = s
            }
        }
        return (order, map)
    }

    private func rememberPairingsLocked(order: [String], known: [String: String]) {
        let keptOrder = Array(order.suffix(32))
        var dict: [String: String] = [:]
        for key in keptOrder {
            if let val = known[key] {
                dict[key] = val
            }
        }
        if let data = try? JSONSerialization.data(withJSONObject: dict),
           let encoded = String(data: data, encoding: .utf8)
        {
            try? backend.putRaw(Self.keyPairingNamespaces, value: encoded)
        }
    }
}
