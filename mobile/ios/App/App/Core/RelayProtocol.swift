import CoreFoundation
import CryptoKit
import Darwin
import Foundation

// MARK: - Protocol Constants

let RELAY_ALPN = "agentrelay-relay/1"
let RELAY_SYNTHETIC_HOST = "relay.agentrelay.invalid"
let RELAY_SYNTHETIC_ORIGIN = "https://relay.agentrelay.invalid:443"
let MAX_RELAYS = 16

internal let RELAY_LEGACY_SYNTHETIC_HOST = "agentrelay.local"
internal let RELAY_HANDSHAKE_READ_TIMEOUT_SECONDS: TimeInterval = 5.0
internal let RELAY_RENDEZVOUS_READ_TIMEOUT_SECONDS: TimeInterval = 10.0
internal let RELAY_DEFAULT_CONNECT_TIMEOUT_SECONDS: TimeInterval = 15.0
internal let RELAY_MAX_LINE_BYTES = 256

// MARK: - Shared Error Types

struct GatewayError: Error, LocalizedError {
    let kind: String
    let message: String
    let underlying: Error?

    init(_ kind: String, _ message: String, _ underlying: Error? = nil) {
        self.kind = kind
        self.message = message
        self.underlying = underlying
    }

    var errorDescription: String? { message }
}

struct PinMismatchError: Error, LocalizedError {
    let message: String

    init(_ message: String = "电脑证书指纹不符，连接已拒绝。") {
        self.message = message
    }

    var errorDescription: String? { message }
}

struct PairingUpgradeRequiredError: Error, LocalizedError {
    let message: String

    init(_ message: String = "旧版配对缺少安全传输信息，请升级电脑端后重新扫码。") {
        self.message = message
    }

    var errorDescription: String? { message }
}

struct RelayAuthError: Error, LocalizedError {
    let code: String
    let message: String

    init(code: String, message: String? = nil) {
        self.code = code
        self.message = message ?? "Relay rejected authentication: \(code)"
    }

    var isUnauthorized: Bool {
        code == "unauthorized"
    }

    var errorDescription: String? { message }
}

// MARK: - Strict JSON Primitive Helpers

/// Extracts a boolean strictly, rejecting integer NSNumber values (such as 0 or 1).
internal func jsonStrictBool(_ value: Any?) -> Bool? {
    guard let value else { return nil }
    if type(of: value) == Bool.self, let b = value as? Bool {
        return b
    }
    if let number = value as? NSNumber {
        guard CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
    return nil
}

/// Extracts an Int64 strictly, rejecting booleans, strings, and floating-point numbers.
internal func jsonStrictInt64(_ value: Any?) -> Int64? {
    guard let value else { return nil }
    if type(of: value) == Bool.self { return nil }
    if let number = value as? NSNumber {
        guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        guard !CFNumberIsFloatType(number as CFNumber) else { return nil }
        return number.int64Value
    }
    if let i64 = value as? Int64 { return i64 }
    if let i = value as? Int { return Int64(i) }
    return nil
}

/// Extracts an Int strictly, rejecting booleans, strings, and floating-point numbers.
internal func jsonStrictInt(_ value: Any?) -> Int? {
    guard let i64 = jsonStrictInt64(value) else { return nil }
    return Int(exactly: i64)
}

// MARK: - Hex & Character Validation Helpers

private func isLowerHexByte(_ byte: UInt8) -> Bool {
    (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66)
}

private func isAsciiDigit(_ byte: UInt8) -> Bool {
    byte >= 0x30 && byte <= 0x39
}

private func isLowerAsciiAlnum(_ byte: UInt8) -> Bool {
    (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x7A)
}

private func isAsciiAlnum(_ byte: UInt8) -> Bool {
    (byte >= 0x30 && byte <= 0x39)
        || (byte >= 0x41 && byte <= 0x5A)
        || (byte >= 0x61 && byte <= 0x7A)
}

func isValidSha256Hex(_ value: String?) -> Bool {
    guard let value else { return false }
    let bytes = Array(value.utf8)
    guard bytes.count == 64 else { return false }
    return bytes.allSatisfy(isLowerHexByte)
}

internal func isValidHex32(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    guard bytes.count == 32 else { return false }
    return bytes.allSatisfy(isLowerHexByte)
}

internal func isValidRelayId(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    guard !bytes.isEmpty && bytes.count <= 64 else { return false }
    return bytes.allSatisfy { b in
        isAsciiAlnum(b) || b == 0x2E || b == 0x5F || b == 0x2D // . _ -
    }
}

internal func isValidRelaySecret(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    guard bytes.count >= 32 && bytes.count <= 64 else { return false }
    return bytes.allSatisfy { b in
        isAsciiAlnum(b) || b == 0x5F || b == 0x2D // _ -
    }
}

internal func dataToLowercaseHex(_ data: Data) -> String {
    let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)
    var out = [UInt8]()
    out.reserveCapacity(data.count * 2)
    for byte in data {
        out.append(hexDigits[Int(byte >> 4)])
        out.append(hexDigits[Int(byte & 0x0F)])
    }
    return String(decoding: out, as: UTF8.self)
}

internal func hexStringToData(_ hex: String) -> Data? {
    let bytes = Array(hex.utf8)
    guard bytes.count % 2 == 0 else { return nil }
    var result = Data(capacity: bytes.count / 2)
    var i = 0
    while i < bytes.count {
        guard let hi = hexNibble(bytes[i]), let lo = hexNibble(bytes[i + 1]) else {
            return nil
        }
        result.append((hi << 4) | lo)
        i += 2
    }
    return result
}

private func hexNibble(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 0x30...0x39: return byte - 0x30
    case 0x61...0x66: return byte - 0x61 + 10
    case 0x41...0x46: return byte - 0x41 + 10
    default: return nil
    }
}

// MARK: - Relay Host & Address Validation

internal func isValidIpv4Literal(_ host: String, allowLoopback: Bool = false) -> Bool {
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return false }
    var octets = [Int]()
    octets.reserveCapacity(4)
    for part in parts {
        let bytes = Array(part.utf8)
        guard !bytes.isEmpty && bytes.count <= 3 else { return false }
        if bytes.count > 1 && bytes[0] == 0x30 { return false } // Reject leading zeros
        guard bytes.allSatisfy(isAsciiDigit), let value = Int(part), (0...255).contains(value) else {
            return false
        }
        octets.append(value)
    }
    let first = octets[0]
    let second = octets[1]
    if first == 0 || first >= 224 { return false } // Unspecified 0.0.0.0/8, multicast/reserved 224.0.0.0+
    if first == 169 && second == 254 { return false } // Link-local 169.254.0.0/16
    if !allowLoopback && first == 127 { return false } // Loopback 127.0.0.0/8 unless opted in
    return true
}

internal func isValidIpv6Literal(_ host: String, allowLoopback: Bool = false) -> Bool {
    let bytes = Array(host.utf8)
    guard bytes.count >= 2 && bytes.count <= 39 else { return false }
    var colonCount = 0
    for b in bytes {
        if b == 0x3A { // ':'
            colonCount += 1
        } else if !isLowerHexByte(b) {
            return false // Rejects uppercase, dotted IPv4-mapped, zone IDs, etc.
        }
    }
    guard colonCount >= 2 else { return false }

    // Reject single leading or single trailing colon.
    if host.hasPrefix(":") && !host.hasPrefix("::") { return false }
    if host.hasSuffix(":") && !host.hasSuffix("::") { return false }

    // Check for "::" and ensure at most one "::".
    let doubleColonRange = host.range(of: "::")
    if let firstRange = doubleColonRange {
        if host[firstRange.upperBound...].range(of: "::") != nil {
            return false
        }
    }

    func parseGroups(_ segment: Substring) -> [UInt16]? {
        if segment.isEmpty { return [] }
        let tokens = segment.split(separator: ":", omittingEmptySubsequences: false)
        var groups = [UInt16]()
        groups.reserveCapacity(tokens.count)
        for token in tokens {
            let tBytes = Array(token.utf8)
            guard !tBytes.isEmpty && tBytes.count <= 4 && tBytes.allSatisfy(isLowerHexByte) else {
                return nil
            }
            guard let val = UInt16(token, radix: 16) else { return nil }
            groups.append(val)
        }
        return groups
    }

    let allGroups: [UInt16]
    if let dcRange = doubleColonRange {
        guard let left = parseGroups(host[..<dcRange.lowerBound]),
              let right = parseGroups(host[dcRange.upperBound...]) else {
            return false
        }
        let missing = 8 - (left.count + right.count)
        guard missing >= 1 else { return false }
        allGroups = left + Array(repeating: 0, count: missing) + right
    } else {
        guard let parsed = parseGroups(host[...]), parsed.count == 8 else {
            return false
        }
        allGroups = parsed
    }

    if allGroups.allSatisfy({ $0 == 0 }) { return false } // Reject unspecified ::
    if !allowLoopback && allGroups[0..<7].allSatisfy({ $0 == 0 }) && allGroups[7] == 1 {
        return false // Reject loopback ::1 unless opted in
    }
    if (allGroups[0] & 0xFF00) == 0xFF00 { return false } // Reject multicast ff00::/8
    if (allGroups[0] & 0xFFC0) == 0xFE80 { return false } // Reject link-local fe80::/10
    if allGroups[0] == 0 && allGroups[1] == 0 && allGroups[2] == 0
        && allGroups[3] == 0 && allGroups[4] == 0 && allGroups[5] == 0xFFFF
    {
        return false // Reject ALL IPv4-mapped IPv6 ::ffff:0:0/96
    }
    return true
}

private func isValidDnsLabel(_ label: Substring) -> Bool {
    let bytes = Array(label.utf8)
    guard !bytes.isEmpty && bytes.count <= 63 else { return false }
    guard isLowerAsciiAlnum(bytes[0]) && isLowerAsciiAlnum(bytes[bytes.count - 1]) else {
        return false
    }
    for b in bytes {
        if !isLowerAsciiAlnum(b) && b != 0x2D { // '-'
            return false
        }
    }
    return true
}

func isValidRelayHost(_ rawHost: String, allowLoopback: Bool = false) -> Bool {
    let rawBytes = Array(rawHost.utf8)
    guard !rawBytes.isEmpty && rawBytes.count <= 253 else { return false }
    for b in rawBytes {
        if b < 0x20 || b == 0x7F || b == 0x20 { return false } // Control chars or ASCII space
        // Reject forbidden URI/delimiter/zone characters: / \ ? # @ [ ] %
        if b == 0x2F || b == 0x5C || b == 0x3F || b == 0x23
            || b == 0x40 || b == 0x5B || b == 0x5D || b == 0x25
        {
            return false
        }
    }
    if rawHost.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || !$0.isASCII }) {
        return false
    }
    if rawHost.contains("://") { return false }

    let lower = rawHost.lowercased()
    if lower.contains(":") {
        return isValidIpv6Literal(lower, allowLoopback: allowLoopback)
    }
    if lower.utf8.allSatisfy({ isAsciiDigit($0) || $0 == 0x2E }) {
        return isValidIpv4Literal(lower, allowLoopback: allowLoopback)
    }
    if lower.hasPrefix(".") || lower.hasSuffix(".") { return false }
    let labels = lower.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 2 else { return false }
    guard labels.allSatisfy(isValidDnsLabel) else { return false }
    if let tld = labels.last, tld.utf8.allSatisfy(isAsciiDigit) {
        return false
    }
    return true
}

internal func isIpLiteral(_ host: String) -> Bool {
    let lower = host.lowercased()
    return isValidIpv4Literal(lower, allowLoopback: true) || isValidIpv6Literal(lower, allowLoopback: true)
}

internal func isAllowedResolvedIPv4(_ bytes: [UInt8], allowLoopback: Bool = false) -> Bool {
    guard bytes.count == 4 else { return false }
    let first = bytes[0]
    let second = bytes[1]
    if first == 0 || first >= 224 { return false }
    if first == 169 && second == 254 { return false }
    if !allowLoopback && first == 127 { return false }
    return true
}

internal func isAllowedResolvedIPv6(_ bytes: [UInt8], allowLoopback: Bool = false) -> Bool {
    guard bytes.count == 16 else { return false }
    if bytes.allSatisfy({ $0 == 0 }) { return false }
    let g0 = (UInt16(bytes[0]) << 8) | UInt16(bytes[1])
    if (g0 & 0xFF00) == 0xFF00 { return false } // Multicast ff00::/8
    if (g0 & 0xFFC0) == 0xFE80 { return false } // Link-local fe80::/10
    let isIpv4Mapped = bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xFF && bytes[11] == 0xFF
    if isIpv4Mapped { return false }
    let isLoopback = bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1
    if !allowLoopback && isLoopback { return false }
    return true
}

internal func isAllowedResolvedSockaddr(_ addr: UnsafePointer<sockaddr>, allowLoopback: Bool = false) -> Bool {
    let family = Int32(addr.pointee.sa_family)
    if family == AF_INET {
        let sin = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
        let bytes = withUnsafeBytes(of: sin.sin_addr) { Array($0) }
        return isAllowedResolvedIPv4(bytes, allowLoopback: allowLoopback)
    } else if family == AF_INET6 {
        let sin6 = addr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
        let bytes = withUnsafeBytes(of: sin6.sin6_addr) { Array($0) }
        return isAllowedResolvedIPv6(bytes, allowLoopback: allowLoopback)
    }
    return false
}

internal func verifyRelayNegotiatedAlpn(_ negotiated: String?) throws {
    guard let negotiated, !negotiated.isEmpty else { return }
    if negotiated != RELAY_ALPN {
        throw GatewayError("RELAY_ALPN_MISMATCH", "Unexpected relay ALPN: \(negotiated)")
    }
}

// MARK: - Relay Cryptography (AR1 Protocol)

func deriveRelayKey(secret: String) -> SymmetricKey {
    let digest = SHA256.hash(data: Data("ar-key-v1|\(secret)".utf8))
    return SymmetricKey(data: Data(digest))
}

func computeRelayMacHex(
    role: String,
    gatewayId: String,
    subjectId: String,
    nonceHex: String,
    relayFingerprint: String,
    secret: String
) -> String {
    let key = deriveRelayKey(secret: secret)
    let payload = "AR1|\(role)|\(gatewayId)|\(subjectId.lowercased())|\(nonceHex.lowercased())|\(relayFingerprint.lowercased())"
    let mac = HMAC<SHA256>.authenticationCode(for: Data(payload.utf8), using: key)
    return dataToLowercaseHex(Data(mac))
}

// MARK: - Relay Endpoint Models

struct RelayEndpoint: Equatable, Codable, Hashable, CustomStringConvertible {
    let id: String
    let name: String
    let host: String
    let port: Int
    let fingerprint: String
    let gatewayId: String
    let pairId: String?
    let pairSecret: String?
    let deviceId: String?
    let deviceSecret: String?
    let allowLoopback: Bool

    init(
        id: String,
        name: String,
        host: String,
        port: Int,
        fingerprint: String,
        gatewayId: String,
        pairId: String? = nil,
        pairSecret: String? = nil,
        deviceId: String? = nil,
        deviceSecret: String? = nil,
        allowLoopback: Bool = false
    ) {
        self.id = id
        self.name = name
        self.host = host
        self.port = port
        self.fingerprint = fingerprint
        self.gatewayId = gatewayId
        self.pairId = pairId
        self.pairSecret = pairSecret
        self.deviceId = deviceId
        self.deviceSecret = deviceSecret
        self.allowLoopback = allowLoopback
    }

    enum CodingKeys: String, CodingKey {
        case id, name, host, port, fingerprint, gatewayId
        case pairId, pairSecret, deviceId, deviceSecret, allowLoopback
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        host = try c.decode(String.self, forKey: .host)
        port = try c.decode(Int.self, forKey: .port)
        fingerprint = try c.decode(String.self, forKey: .fingerprint)
        gatewayId = try c.decode(String.self, forKey: .gatewayId)
        pairId = try c.decodeIfPresent(String.self, forKey: .pairId)
        pairSecret = try c.decodeIfPresent(String.self, forKey: .pairSecret)
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId)
        deviceSecret = try c.decodeIfPresent(String.self, forKey: .deviceSecret)
        allowLoopback = try c.decodeIfPresent(Bool.self, forKey: .allowLoopback) ?? false
    }

    func withClearedPairing() -> RelayEndpoint {
        RelayEndpoint(
            id: id,
            name: name,
            host: host,
            port: port,
            fingerprint: fingerprint,
            gatewayId: gatewayId,
            pairId: nil,
            pairSecret: nil,
            deviceId: deviceId,
            deviceSecret: deviceSecret,
            allowLoopback: allowLoopback
        )
    }

    internal func withDeviceCredentials(deviceId: String?, deviceSecret: String?) -> RelayEndpoint {
        RelayEndpoint(
            id: id,
            name: name,
            host: host,
            port: port,
            fingerprint: fingerprint,
            gatewayId: gatewayId,
            pairId: pairId,
            pairSecret: pairSecret,
            deviceId: deviceId,
            deviceSecret: deviceSecret,
            allowLoopback: allowLoopback
        )
    }

    internal func validate(allowLoopback overrideLoopback: Bool? = nil) throws {
        let effectiveLoopback = overrideLoopback ?? allowLoopback
        guard isValidRelayId(id) else {
            throw GatewayError("INVALID_RELAY", "Invalid relay id")
        }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty && trimmedName.count <= 64
            && !trimmedName.contains("\r") && !trimmedName.contains("\n") && !trimmedName.contains("\0")
        else {
            throw GatewayError("INVALID_RELAY", "Invalid relay name")
        }
        guard isValidRelayHost(host, allowLoopback: effectiveLoopback) else {
            throw GatewayError("INVALID_RELAY_HOST", "Invalid relay host")
        }
        guard (1...65535).contains(port) && port != 22 else {
            throw GatewayError("INVALID_RELAY", "Invalid relay port")
        }
        guard isValidSha256Hex(fingerprint) else {
            throw GatewayError("INVALID_RELAY", "Invalid relay fingerprint")
        }
        guard isValidHex32(gatewayId) else {
            throw GatewayError("INVALID_RELAY", "Invalid relay gatewayId")
        }
        guard (deviceId == nil) == (deviceSecret == nil) else {
            throw GatewayError("INVALID_RELAY", "Incomplete relay device credentials")
        }
        if let deviceId {
            guard isValidHex32(deviceId) else {
                throw GatewayError("INVALID_RELAY", "Invalid relay deviceId")
            }
        }
        if let deviceSecret {
            guard isValidRelaySecret(deviceSecret) else {
                throw GatewayError("INVALID_RELAY", "Invalid relay deviceSecret")
            }
        }
        guard (pairId == nil) == (pairSecret == nil) else {
            throw GatewayError("INVALID_RELAY", "Incomplete relay pair credentials")
        }
        if let pairId {
            guard isValidHex32(pairId) else {
                throw GatewayError("INVALID_RELAY", "Invalid relay pairId")
            }
        }
        if let pairSecret {
            guard isValidRelaySecret(pairSecret) else {
                throw GatewayError("INVALID_RELAY", "Invalid relay pairSecret")
            }
        }
    }

    func toJSON() -> [String: Any] {
        var obj: [String: Any] = [
            "id": id,
            "name": name,
            "host": host,
            "port": port,
            "fingerprint": fingerprint,
            "gatewayId": gatewayId,
        ]
        if let deviceId { obj["deviceId"] = deviceId }
        if let deviceSecret { obj["deviceSecret"] = deviceSecret }
        if let pairId { obj["pairId"] = pairId }
        if let pairSecret { obj["pairSecret"] = pairSecret }
        return obj
    }

    var description: String {
        "RelayEndpoint(id=\(id), name=\(name), host=\(host), port=\(port), gatewayId=\(gatewayId.prefix(8))..., hasDevice=\(deviceId != nil), hasPair=\(pairId != nil))"
    }

    private static func requireStringField(_ json: [String: Any], key: String) throws -> String {
        guard let value = json[key] as? String, !value.isEmpty else {
            throw GatewayError("INVALID_RELAY", "Missing or invalid \(key)")
        }
        return value
    }

    private static func optionalStringField(_ json: [String: Any], key: String) throws -> String? {
        guard let raw = json[key], !(raw is NSNull) else { return nil }
        guard let value = raw as? String else {
            throw GatewayError("INVALID_RELAY", "Invalid \(key)")
        }
        return value.isEmpty ? nil : value
    }

    static func from(json: [String: Any], allowLoopback: Bool = false) throws -> RelayEndpoint {
        let id = try requireStringField(json, key: "id")
        let name = try requireStringField(json, key: "name").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawHost = try requireStringField(json, key: "host")
        guard rawHost == rawHost.trimmingCharacters(in: .whitespacesAndNewlines) else {
            throw GatewayError("INVALID_RELAY_HOST", "Invalid relay host whitespace")
        }
        let host = rawHost.lowercased()
        guard let portLong = jsonStrictInt64(json["port"]),
              (1...65535).contains(portLong) && portLong != 22
        else {
            throw GatewayError("INVALID_RELAY", "Invalid relay port")
        }
        let fingerprint = try requireStringField(json, key: "fingerprint")
        let gatewayId = try requireStringField(json, key: "gatewayId")
        let deviceId = try optionalStringField(json, key: "deviceId")
        let deviceSecret = try optionalStringField(json, key: "deviceSecret")
        let pairId = try optionalStringField(json, key: "pairId")
        let pairSecret = try optionalStringField(json, key: "pairSecret")

        let endpoint = RelayEndpoint(
            id: id,
            name: name,
            host: host,
            port: Int(portLong),
            fingerprint: fingerprint,
            gatewayId: gatewayId,
            pairId: pairId,
            pairSecret: pairSecret,
            deviceId: deviceId,
            deviceSecret: deviceSecret,
            allowLoopback: allowLoopback
        )
        try endpoint.validate(allowLoopback: allowLoopback)
        return endpoint
    }
}

struct QuarantinedRelayEndpoint: Equatable, Codable, Hashable {
    let id: String?
    let name: String?
    let host: String?
    let reason: String

    init(id: String? = nil, name: String? = nil, host: String? = nil, reason: String) {
        self.id = id
        self.name = name
        self.host = host
        self.reason = reason
    }

    func toJSON() -> [String: Any] {
        var obj: [String: Any] = ["reason": reason]
        if let id { obj["id"] = id }
        if let name { obj["name"] = name }
        if let host { obj["host"] = host }
        return obj
    }

    internal static func fromStoredJSON(
        _ json: [String: Any],
        fallbackIndex: Int,
        defaultReason: String = "invalid_host"
    ) -> QuarantinedRelayEndpoint {
        let rawId = (json["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (rawId?.isEmpty == false) ? rawId! : "legacy-\(fallbackIndex)"
        let rawHost = (json["host"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawName = (json["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let name: String
        if let rawName, !rawName.isEmpty {
            name = rawName
        } else if !rawHost.isEmpty {
            name = rawHost
        } else {
            name = id
        }
        let rawReason = (json["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = (rawReason?.isEmpty == false) ? rawReason! : defaultReason
        return QuarantinedRelayEndpoint(id: id, name: name, host: rawHost, reason: reason)
    }
}

// MARK: - Per-Item Quarantine Parser

func parseRelayEndpointsPreservingValid(
    _ rawList: [[String: Any]]?,
    allowLoopback: Bool = false
) -> (valid: [RelayEndpoint], quarantined: [QuarantinedRelayEndpoint]) {
    var quarantined: [QuarantinedRelayEndpoint] = []
    var quarantinedIds = Set<String>()
    let valid = parseRelayAnyArrayPreservingValid(
        rawList,
        allowLoopback: allowLoopback,
        quarantinedOut: &quarantined,
        quarantinedIds: &quarantinedIds
    )
    return (valid, quarantined)
}

internal func parseRelayAnyArrayPreservingValid(
    _ rawArray: [Any]?,
    allowLoopback: Bool = false,
    quarantinedOut: inout [QuarantinedRelayEndpoint],
    quarantinedIds: inout Set<String>
) -> [RelayEndpoint] {
    guard let rawArray else { return [] }
    var valid: [RelayEndpoint] = []
    var seenIds = Set<String>()
    let count = min(rawArray.count, MAX_RELAYS)
    for index in 0..<count {
        guard let item = rawArray[index] as? [String: Any] else {
            let id = "legacy-invalid-\(index)"
            if quarantinedIds.insert(id).inserted {
                quarantinedOut.append(
                    QuarantinedRelayEndpoint(id: id, name: id, host: "", reason: "invalid_entry")
                )
            }
            continue
        }
        do {
            let parsed = try RelayEndpoint.from(json: item, allowLoopback: allowLoopback)
            if seenIds.insert(parsed.id).inserted {
                valid.append(parsed)
            }
        } catch let error as GatewayError {
            let reason = error.kind == "INVALID_RELAY_HOST" ? "invalid_host" : "invalid_entry"
            let q = QuarantinedRelayEndpoint.fromStoredJSON(item, fallbackIndex: index, defaultReason: reason)
            let dedupKey = q.id ?? "legacy-\(index)"
            if quarantinedIds.insert(dedupKey).inserted {
                quarantinedOut.append(q)
            }
        } catch {
            let q = QuarantinedRelayEndpoint.fromStoredJSON(item, fallbackIndex: index, defaultReason: "invalid_entry")
            let dedupKey = q.id ?? "legacy-\(index)"
            if quarantinedIds.insert(dedupKey).inserted {
                quarantinedOut.append(q)
            }
        }
    }
    return valid
}
