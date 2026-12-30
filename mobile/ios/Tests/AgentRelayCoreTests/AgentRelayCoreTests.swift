import CryptoKit
import Foundation
import XCTest
@testable import AgentRelayCore

// MARK: - Shared Test Fixtures

private let sampleGatewayPin = String(repeating: "a", count: 64)
private let sampleRelayPin = String(repeating: "b", count: 64)
private let sampleGatewayId = String(repeating: "c", count: 32)
private let sampleDeviceId = String(repeating: "d", count: 32)
private let samplePairId = String(repeating: "e", count: 32)
private let sampleDeviceSecret = String(repeating: "D", count: 43)
private let samplePairSecret = String(repeating: "P", count: 43)

private func makeRelayDict(
    id: String = "hk-1",
    name: String = "HK Relay",
    host: String = "relay.example.com",
    port: Any = 443,
    fingerprint: String = sampleRelayPin,
    gatewayId: String = sampleGatewayId,
    deviceId: String? = sampleDeviceId,
    deviceSecret: String? = sampleDeviceSecret,
    pairId: String? = nil,
    pairSecret: String? = nil
) -> [String: Any] {
    var dict: [String: Any] = [
        "id": id,
        "name": name,
        "host": host,
        "port": port,
        "fingerprint": fingerprint,
        "gatewayId": gatewayId,
    ]
    if let deviceId { dict["deviceId"] = deviceId }
    if let deviceSecret { dict["deviceSecret"] = deviceSecret }
    if let pairId { dict["pairId"] = pairId }
    if let pairSecret { dict["pairSecret"] = pairSecret }
    return dict
}

private func encodeJSONString(_ object: Any) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: object)
    guard let str = String(data: data, encoding: .utf8) else {
        throw NSError(domain: "AgentRelayCoreTests", code: 1)
    }
    return str
}

// MARK: - 1. Relay Host Validation Tests

final class RelayHostValidationTests: XCTestCase {

    func testSharedConformanceVectorsMatchSwiftHostValidator() throws {
        // Canonical 20 cross-layer vectors from gateway/src/shared/__fixtures__/relay-conformance-vectors.json
        let embeddedVectors: [(host: String, expectedProd: Bool, expectedAllowLoopback: Bool)] = [
            ("relay.example.com", true, true),
            ("test.example", true, true),
            ("198.51.100.20", true, true),
            ("192.0.2.34", true, true),
            ("2001:db8::1", true, true),
            ("169.254.4.3", false, false),
            ("fe80::1", false, false),
            ("127.0.0.1", false, true),
            ("127.0.0.2", false, true),
            ("::1", false, true),
            ("0.0.0.0", false, false),
            ("224.0.0.1", false, false),
            ("::", false, false),
            ("ff02::1", false, false),
            ("::ffff:192.0.2.1", false, false),
            ("::ffff:c000:201", false, false),
            ("::ffff:127.0.0.1", false, false),
            ("localhost", false, false),
            ("relay.example.com:443", false, false),
            ("fe80::1%eth0", false, false),
        ]

        for row in embeddedVectors {
            XCTAssertEqual(
                isValidRelayHost(row.host, allowLoopback: false),
                row.expectedProd,
                "Production host validation mismatch for '\(row.host)'"
            )
            XCTAssertEqual(
                isValidRelayHost(row.host, allowLoopback: true),
                row.expectedAllowLoopback,
                "allowLoopback host validation mismatch for '\(row.host)'"
            )
        }

        // Also validate directly against the repo fixture file when running inside the monorepo.
        if let fixtureURL = locateConformanceFixture() {
            let data = try Data(contentsOf: fixtureURL)
            let root = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            let hosts = try XCTUnwrap(root["hostValidation"] as? [[String: Any]])
            XCTAssertGreaterThanOrEqual(hosts.count, 20)
            for row in hosts {
                let host = try XCTUnwrap(row["host"] as? String)
                let expectedProd = try XCTUnwrap(row["expectedProd"] as? Bool)
                let expectedLoopback = try XCTUnwrap(row["expectedAllowLoopback"] as? Bool)
                XCTAssertEqual(isValidRelayHost(host, allowLoopback: false), expectedProd, "fixture prod host=\(host)")
                XCTAssertEqual(isValidRelayHost(host, allowLoopback: true), expectedLoopback, "fixture loopback host=\(host)")
            }
        }
    }

    func testPublicHostsAndLoopbackOptInRules() {
        let acceptedPublicHosts = [
            "relay.example.com",
            "Relay.Example.COM",
            "hk-node-01.relay.example.org",
            "203.0.113.10",
            "198.51.100.20",
            "192.0.2.34",
            "8.8.8.8",
            "2001:db8::1",
            "2606:4700:4700::1111",
        ]
        for host in acceptedPublicHosts {
            XCTAssertTrue(isValidRelayHost(host), "Expected valid public host '\(host)' to be accepted")
        }

        // Loopback is strictly rejected under production default, accepted only with explicit opt-in.
        for loopback in ["127.0.0.1", "127.0.0.2", "::1"] {
            XCTAssertFalse(isValidRelayHost(loopback, allowLoopback: false), "Loopback '\(loopback)' must be blocked by default")
            XCTAssertTrue(isValidRelayHost(loopback, allowLoopback: true), "Loopback '\(loopback)' must be allowed with opt-in")
        }
    }

    func testDisallowedHostsSchemesZoneIdsAndMalformedInputsAreRejected() {
        let alwaysRejected = [
            "",
            "https://relay.example.com",
            "http://relay.example.com",
            "relay.example.com:443",
            "relay.example.com/path",
            "relay.example.com?a=1",
            "relay.example.com#frag",
            " relay.example.com",
            "relay.example.com ",
            "relay.example.com\n",
            "user@relay.example.com",
            "[::1]",
            "[2001:db8::1]",
            "localhost",
            "singlelabel",
            ".relay.example.com",
            "relay.example.com.",
            "relay..example.com",
            "-bad.example.com",
            "bad-.example.com",
            "relay.123",
            "1.2.3",
            "01.2.3.4",
            "256.0.0.1",
            "0.0.0.0",
            "0.1.2.3",
            "169.254.4.3",
            "169.254.0.1",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "fe80::1",
            "febf::1",
            "fe80::1%en0",
            "fe80::1%eth0",
            "ff02::1",
            "::ffff:192.0.2.1",
            "::ffff:127.0.0.1",
            "::ffff:c000:201",
            "0:0:0:0:0:ffff:7f00:1",
            "2001:db8:::1",
            ":2001:db8::1",
            "2001:db8::1:",
        ]

        for badHost in alwaysRejected {
            XCTAssertFalse(
                isValidRelayHost(badHost, allowLoopback: false),
                "Expected isValidRelayHost('\(badHost)', allowLoopback: false) == false"
            )
            XCTAssertFalse(
                isValidRelayHost(badHost, allowLoopback: true),
                "Expected isValidRelayHost('\(badHost)', allowLoopback: true) == false"
            )
            XCTAssertThrowsError(
                try RelayEndpoint.from(json: makeRelayDict(host: badHost), allowLoopback: false),
                "Expected RelayEndpoint.from to reject host '\(badHost)'"
            )
        }
    }

    func testResolvedAddressGuardsAlpnAndSha256Validators() {
        // Post-DNS IPv4 guards
        XCTAssertTrue(isAllowedResolvedIPv4([203, 0, 113, 10], allowLoopback: false))
        XCTAssertFalse(isAllowedResolvedIPv4([127, 0, 0, 1], allowLoopback: false))
        XCTAssertTrue(isAllowedResolvedIPv4([127, 0, 0, 1], allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv4([169, 254, 4, 3], allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv4([0, 0, 0, 0], allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv4([224, 0, 0, 1], allowLoopback: true))

        // Post-DNS IPv6 guards
        let v6Loopback: [UInt8] = Array(repeating: 0, count: 15) + [1]
        let v6LinkLocal: [UInt8] = [0xFE, 0x80] + Array(repeating: 0, count: 13) + [1]
        let v6Multicast: [UInt8] = [0xFF, 0x02] + Array(repeating: 0, count: 13) + [1]
        let v6MappedLoopback: [UInt8] = Array(repeating: 0, count: 10) + [0xFF, 0xFF, 127, 0, 0, 1]
        let v6MappedPublic: [UInt8] = Array(repeating: 0, count: 10) + [0xFF, 0xFF, 192, 0, 2, 1]
        let v6Public: [UInt8] = [0x20, 0x01, 0x0D, 0xB8] + Array(repeating: 0, count: 11) + [1]

        XCTAssertTrue(isAllowedResolvedIPv6(v6Public, allowLoopback: false))
        XCTAssertFalse(isAllowedResolvedIPv6(v6Loopback, allowLoopback: false))
        XCTAssertTrue(isAllowedResolvedIPv6(v6Loopback, allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv6(v6LinkLocal, allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv6(v6Multicast, allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv6(v6MappedLoopback, allowLoopback: true))
        XCTAssertFalse(isAllowedResolvedIPv6(v6MappedPublic, allowLoopback: true))

        // Private RFC1918 vs Tailnet CGNAT classifiers
        XCTAssertTrue(isPrivateIp("10.0.0.1"))
        XCTAssertTrue(isPrivateIp("172.16.0.1"))
        XCTAssertTrue(isPrivateIp("172.31.255.254"))
        XCTAssertTrue(isPrivateIp("192.168.1.25"))
        XCTAssertFalse(isPrivateIp("100.64.0.1"))
        XCTAssertFalse(isPrivateIp("169.254.4.3"))
        XCTAssertFalse(isPrivateIp("127.0.0.1"))
        XCTAssertFalse(isPrivateIp("172.15.255.255"))
        XCTAssertFalse(isPrivateIp("172.32.0.1"))
        XCTAssertFalse(isPrivateIp("8.8.8.8"))
        XCTAssertFalse(isPrivateIp("10.01.0.1"))

        XCTAssertTrue(isTailnetIp("100.64.0.1"))
        XCTAssertTrue(isTailnetIp("100.127.255.254"))
        XCTAssertFalse(isTailnetIp("100.63.255.255"))
        XCTAssertFalse(isTailnetIp("100.128.0.1"))
        XCTAssertFalse(isTailnetIp("192.168.1.1"))
        XCTAssertFalse(isTailnetIp("10.0.0.1"))

        // 3-state ALPN check
        XCTAssertNoThrow(try verifyRelayNegotiatedAlpn(nil))
        XCTAssertNoThrow(try verifyRelayNegotiatedAlpn(""))
        XCTAssertNoThrow(try verifyRelayNegotiatedAlpn(RELAY_ALPN))
        XCTAssertThrowsError(try verifyRelayNegotiatedAlpn("h2"))
        XCTAssertThrowsError(try verifyRelayNegotiatedAlpn("http/1.1"))

        // SHA-256 hex validator
        XCTAssertTrue(isValidSha256Hex(sampleGatewayPin))
        XCTAssertFalse(isValidSha256Hex(nil))
        XCTAssertFalse(isValidSha256Hex(String(repeating: "A", count: 64)))
        XCTAssertFalse(isValidSha256Hex(String(repeating: "a", count: 63)))
        XCTAssertFalse(isValidSha256Hex(String(repeating: "a", count: 65)))
        XCTAssertFalse(isValidSha256Hex(String(repeating: "g", count: 64)))
    }

    func testRelayEndpointValidatesPortsCredentialsAndRedactsSecrets() throws {
        let endpoint = try RelayEndpoint.from(json: makeRelayDict(host: "Relay.Example.COM", port: 8443))
        XCTAssertEqual(endpoint.host, "relay.example.com")
        XCTAssertEqual(endpoint.port, 8443)
        XCTAssertEqual(endpoint, try RelayEndpoint.from(json: endpoint.toJSON()))
        XCTAssertFalse(endpoint.description.contains(sampleDeviceSecret))

        let loopbackEndpoint = try RelayEndpoint.from(json: makeRelayDict(host: "127.0.0.1"), allowLoopback: true)
        XCTAssertEqual(loopbackEndpoint.host, "127.0.0.1")

        // Reject port 22, out-of-range ports, and non-integer port types
        let badPorts: [Any] = [22, 0, -1, 70_000, "443", 443.5, true]
        for badPort in badPorts {
            XCTAssertThrowsError(try RelayEndpoint.from(json: makeRelayDict(port: badPort)))
        }

        // Reject invalid fingerprint, gatewayId, and half-present credentials
        XCTAssertThrowsError(try RelayEndpoint.from(json: makeRelayDict(fingerprint: String(repeating: "A", count: 64))))
        XCTAssertThrowsError(try RelayEndpoint.from(json: makeRelayDict(fingerprint: String(repeating: "a", count: 63))))
        XCTAssertThrowsError(try RelayEndpoint.from(json: makeRelayDict(gatewayId: String(repeating: "c", count: 31))))
        XCTAssertThrowsError(try RelayEndpoint.from(json: makeRelayDict(deviceId: sampleDeviceId, deviceSecret: nil)))
        XCTAssertThrowsError(try RelayEndpoint.from(json: makeRelayDict(deviceId: nil, deviceSecret: nil, pairId: samplePairId, pairSecret: nil)))
    }

    private func locateConformanceFixture() -> URL? {
        var dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        for _ in 0..<8 {
            let candidate = dir.appendingPathComponent("gateway/src/shared/__fixtures__/relay-conformance-vectors.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
            dir.deleteLastPathComponent()
        }
        return nil
    }
}

// MARK: - 2. Relay Crypto Vector Tests

final class RelayCryptoVectorTests: XCTestCase {

    func testDeriveRelayKeyAndComputeRelayMacHexMatchNodeCryptoVectors() {
        XCTAssertEqual(RELAY_ALPN, "agentrelay-relay/1")
        XCTAssertEqual(RELAY_SYNTHETIC_ORIGIN, "https://relay.agentrelay.invalid:443")
        XCTAssertEqual(MAX_RELAYS, 16)

        // All expected key & MAC digests below were independently generated and cross-checked
        // against Node.js `crypto` using gateway/src/server/relay-protocol.ts formulas:
        //   key = SHA256("ar-key-v1|" + secret)
        //   mac = HMAC-SHA256(key, "AR1|" + role + "|" + gatewayId + "|" + subjectId + "|" + nonceHex + "|" + relayFingerprint)
        struct Vector {
            let role: String
            let gatewayId: String
            let subjectId: String
            let nonceHex: String
            let relayFingerprint: String
            let secret: String
            let expectedDerivedKeyHex: String
            let expectedMacHex: String
        }

        let vectors: [Vector] = [
            Vector(
                role: "DEVICE",
                gatewayId: "0123456789abcdef0123456789abcdef",
                subjectId: "fedcba9876543210fedcba9876543210",
                nonceHex: String(repeating: "0", count: 64),
                relayFingerprint: String(repeating: "a", count: 64),
                secret: "DevSecret_0123456789abcdef0123456789abcdef0",
                expectedDerivedKeyHex: "1f2426625ae7bc8f8edfff53029daa29bed127da3a42ea299de89111b1b4410c",
                expectedMacHex: "31fe704e563c0c2ce5481c89a21fc991b634a81b8524833d49e05b40ceff9d49"
            ),
            Vector(
                role: "PAIR",
                gatewayId: "0123456789abcdef0123456789abcdef",
                subjectId: "11223344556677889900aabbccddeeff",
                nonceHex: String(repeating: "1234567890abcdef", count: 4),
                relayFingerprint: String(repeating: "b", count: 64),
                secret: "PairSecret0123456789abcdef0123456789abcdef0",
                expectedDerivedKeyHex: "bd1b5c68ea2cb3ecfef38d600d69d19dd2f3ddd2c820d168a2e28c54dbaceec8",
                expectedMacHex: "6596b2270c08f124d02d6549908bbb093a1898ca5f16ae4967777dd7c0f9f01e"
            ),
            Vector(
                role: "CONTROL",
                gatewayId: String(repeating: "c", count: 32),
                subjectId: "control",
                nonceHex: String(repeating: "9", count: 64),
                relayFingerprint: String(repeating: "d", count: 64),
                secret: String(repeating: "D", count: 43),
                expectedDerivedKeyHex: "839f234801304804cda3c0fd71737513c9844285f72627557f7534b8b9652ff9",
                expectedMacHex: "ffa165a9430f3c851302e2ace47740e5aee16884e357ea1f66dd1bbae2e831db"
            ),
            Vector(
                role: "ACCEPT",
                gatewayId: String(repeating: "c", count: 32),
                subjectId: String(repeating: "e", count: 32),
                nonceHex: String(repeating: "f", count: 64),
                relayFingerprint: String(repeating: "0123456789abcdef", count: 4),
                secret: "A_b-C_d-E_f-0123456789abcdef0123456789abcd",
                expectedDerivedKeyHex: "7f1fd024adadcc5540a8381fa69ced00aa6cc76079ac51f4cb0f813711965745",
                expectedMacHex: "65b0778a4034f1ace0aba2ff432f19206b0015497f8829e0bfdaa5d769eb7b1c"
            ),
        ]

        for v in vectors {
            let derivedKey: SymmetricKey = deriveRelayKey(secret: v.secret)
            let derivedBytes = derivedKey.withUnsafeBytes { Data($0) }
            XCTAssertEqual(derivedBytes.count, 32)
            XCTAssertEqual(
                dataToLowercaseHex(derivedBytes),
                v.expectedDerivedKeyHex,
                "Derived key mismatch for role \(v.role)"
            )

            let macHex = computeRelayMacHex(
                role: v.role,
                gatewayId: v.gatewayId,
                subjectId: v.subjectId,
                nonceHex: v.nonceHex,
                relayFingerprint: v.relayFingerprint,
                secret: v.secret
            )
            XCTAssertEqual(macHex.count, 64)
            XCTAssertEqual(macHex, v.expectedMacHex, "HMAC mismatch for role \(v.role)")
        }
    }

    func testComputeRelayMacHexNormalizesHexCaseAndRejectsFieldTampering() {
        let gatewayId = "0123456789abcdef0123456789abcdef"
        let subjectId = "fedcba9876543210fedcba9876543210"
        let nonce = String(repeating: "0", count: 64)
        let fp = String(repeating: "a", count: 64)
        let secret = "DevSecret_0123456789abcdef0123456789abcdef0"
        let expected = "31fe704e563c0c2ce5481c89a21fc991b634a81b8524833d49e05b40ceff9d49"

        // Uppercase subjectId / nonce / relayFingerprint normalize to identical canonical lowercase input.
        let upperMac = computeRelayMacHex(
            role: "DEVICE",
            gatewayId: gatewayId,
            subjectId: subjectId.uppercased(),
            nonceHex: nonce.uppercased(),
            relayFingerprint: fp.uppercased(),
            secret: secret
        )
        XCTAssertEqual(upperMac, expected)

        // Domain separation: mutating any single field changes the digest.
        XCTAssertNotEqual(
            computeRelayMacHex(role: "PAIR", gatewayId: gatewayId, subjectId: subjectId, nonceHex: nonce, relayFingerprint: fp, secret: secret),
            expected
        )
        XCTAssertNotEqual(
            computeRelayMacHex(role: "DEVICE", gatewayId: String(repeating: "1", count: 32), subjectId: subjectId, nonceHex: nonce, relayFingerprint: fp, secret: secret),
            expected
        )
        XCTAssertNotEqual(
            computeRelayMacHex(role: "DEVICE", gatewayId: gatewayId, subjectId: String(repeating: "2", count: 32), nonceHex: nonce, relayFingerprint: fp, secret: secret),
            expected
        )
        XCTAssertNotEqual(
            computeRelayMacHex(role: "DEVICE", gatewayId: gatewayId, subjectId: subjectId, nonceHex: String(repeating: "1", count: 64), relayFingerprint: fp, secret: secret),
            expected
        )
        XCTAssertNotEqual(
            computeRelayMacHex(role: "DEVICE", gatewayId: gatewayId, subjectId: subjectId, nonceHex: nonce, relayFingerprint: String(repeating: "b", count: 64), secret: secret),
            expected
        )
        XCTAssertNotEqual(
            computeRelayMacHex(role: "DEVICE", gatewayId: gatewayId, subjectId: subjectId, nonceHex: nonce, relayFingerprint: fp, secret: "OtherSecret0123456789abcdef0123456789abcdef"),
            expected
        )
    }

    func testConstantTimeEqualAndErrorClassifiers() {
        XCTAssertTrue(constantTimeEqual(Data(), Data()))
        XCTAssertTrue(constantTimeEqual(Data([0x01, 0xAB, 0xFF]), Data([0x01, 0xAB, 0xFF])))
        XCTAssertFalse(constantTimeEqual(Data([0x01, 0xAB, 0xFF]), Data([0x01, 0xAB, 0xFE])))
        XCTAssertFalse(constantTimeEqual(Data([0x01, 0xAB]), Data([0x01, 0xAB, 0x00])))

        // Pin mismatch error walker
        XCTAssertTrue(isPinMismatchError(PinMismatchError()))
        XCTAssertTrue(isPinMismatchError(GatewayError("LAN_PIN_MISMATCH", "pin changed")))
        XCTAssertTrue(isPinMismatchError(GatewayError("TLS_ERROR", "wrapped", PinMismatchError())))
        let nsWrappedPin = NSError(
            domain: "AgentRelayTest",
            code: -1,
            userInfo: [NSUnderlyingErrorKey: PinMismatchError()]
        )
        XCTAssertTrue(isPinMismatchError(nsWrappedPin))
        XCTAssertFalse(isPinMismatchError(RelayAuthError(code: "unauthorized")))
        XCTAssertFalse(isPinMismatchError(nil))

        // Relay auth unauthorized error walker
        XCTAssertTrue(isRelayAuthUnauthorizedError(RelayAuthError(code: "unauthorized")))
        XCTAssertTrue(isRelayAuthUnauthorizedError(GatewayError("RELAY_AUTH_FAILED", "auth denied")))
        let nsWrappedAuth = NSError(
            domain: "AgentRelayTest",
            code: -2,
            userInfo: [NSUnderlyingErrorKey: RelayAuthError(code: "unauthorized")]
        )
        XCTAssertTrue(isRelayAuthUnauthorizedError(nsWrappedAuth))
        XCTAssertFalse(isRelayAuthUnauthorizedError(RelayAuthError(code: "gateway_offline")))
        XCTAssertFalse(isRelayAuthUnauthorizedError(PinMismatchError()))
        XCTAssertFalse(isRelayAuthUnauthorizedError(nil))
    }
}

// MARK: - 3. Relay Quarantine & SecureTokenStore Tests

final class RelayQuarantineAndStoreTests: XCTestCase {

    func testParseRelayEndpointsPreservingValidQuarantinesFourLegacyHosts() {
        let rawList: [[String: Any]] = [
            makeRelayDict(id: "valid-public", name: "Public Relay", host: "relay.example.com", port: 443),
            makeRelayDict(id: "legacy-ll4", name: "Legacy LL4", host: "169.254.4.3", port: 443),
            makeRelayDict(id: "legacy-ll6", name: "Legacy LL6", host: "fe80::1", port: 443),
            makeRelayDict(id: "legacy-lo4", name: "Legacy LO4", host: "127.0.0.1", port: 443),
            makeRelayDict(id: "legacy-lo6", name: "Legacy LO6", host: "::1", port: 443),
        ]

        // Production default: preserves the 1 valid public relay and quarantines all 4 legacy hosts.
        let prod = parseRelayEndpointsPreservingValid(rawList, allowLoopback: false)
        XCTAssertEqual(prod.valid.map(\.id), ["valid-public"])
        XCTAssertEqual(prod.quarantined.count, 4)
        XCTAssertEqual(
            Set(prod.quarantined.compactMap(\.id)),
            Set(["legacy-ll4", "legacy-ll6", "legacy-lo4", "legacy-lo6"])
        )
        XCTAssertTrue(prod.quarantined.allSatisfy { $0.reason == "invalid_host" })

        // With allowLoopback: true, loopback hosts are accepted while link-local hosts stay quarantined.
        let loopback = parseRelayEndpointsPreservingValid(rawList, allowLoopback: true)
        XCTAssertEqual(loopback.valid.map(\.id), ["valid-public", "legacy-lo4", "legacy-lo6"])
        XCTAssertEqual(Set(loopback.quarantined.compactMap(\.id)), Set(["legacy-ll4", "legacy-ll6"]))
    }

    func testSecureTokenStoreInstallIdAndSessionPersistence() throws {
        let store = SecureTokenStore(inMemory: true)

        let id1 = store.installId()
        let id2 = store.installId()
        XCTAssertEqual(id1, id2, "installId() must be stable across calls")
        XCTAssertEqual(id1.count, 43)
        let regex = try NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}$")
        let range = NSRange(location: 0, length: id1.utf16.count)
        XCTAssertNotNil(
            regex.firstMatch(in: id1, options: [], range: range),
            "installId '\(id1)' must match ^[A-Za-z0-9_-]{43}$"
        )

        let validRelay = try RelayEndpoint.from(json: makeRelayDict(id: "hk-1", host: "relay.example.org"))
        let paired = store.savePairedSession(
            GatewaySession(
                origin: RELAY_SYNTHETIC_ORIGIN,
                name: "Work PC",
                cookie: "codex_remote_session=keep_cookie",
                issuedAt: 1_767_000_000,
                fingerprint: sampleGatewayPin,
                routeMode: .relayOnly,
                relays: [validRelay],
                relayRoute: validRelay,
                quarantinedRelays: [QuarantinedRelayEndpoint(id: "old", name: "Old", host: "127.0.0.1", reason: "invalid_host")]
            )
        )

        XCTAssertEqual(paired.identityOrigin, "agentrelay:\(sampleGatewayPin)")
        XCTAssertTrue(paired.quarantinedRelays.isEmpty, "savePairedSession must clear stale quarantinedRelays")
        XCTAssertEqual(store.routeModeFor(fingerprint: sampleGatewayPin), .relayOnly)

        let reloaded = try XCTUnwrap(store.session())
        XCTAssertEqual(reloaded.cookie, "codex_remote_session=keep_cookie")
        XCTAssertEqual(reloaded.fingerprint, sampleGatewayPin)
        XCTAssertEqual(reloaded.identityOrigin, "agentrelay:\(sampleGatewayPin)")
        XCTAssertEqual(reloaded.relays.map(\.id), ["hk-1"])
        XCTAssertEqual(reloaded.routeMode, .relayOnly)

        // Switching routeMode via saveSession persists and updates routeModeFor(fingerprint:).
        var switched = reloaded
        switched.routeMode = .tailscaleFirst
        store.saveSession(switched)
        XCTAssertEqual(store.session()?.routeMode, .tailscaleFirst)
        XCTAssertEqual(store.routeModeFor(fingerprint: sampleGatewayPin), .tailscaleFirst)

        // Soft clear preserves remembered routeMode and pairing namespace for the same PC fingerprint.
        store.clearSession(forgetPairing: false)
        XCTAssertNil(store.session())
        XCTAssertEqual(store.routeModeFor(fingerprint: sampleGatewayPin), .tailscaleFirst)
        XCTAssertEqual(store.installId(), id1)

        // Explicit unpair forgets pairing namespaces & route modes while keeping installId intact.
        store.saveSession(switched)
        store.clearSession(forgetPairing: true)
        XCTAssertNil(store.session())
        XCTAssertNil(store.recoveryReason())
        XCTAssertEqual(store.routeModeFor(fingerprint: sampleGatewayPin), .follow)
        XCTAssertEqual(store.installId(), id1)
    }

    func testLegacyStoredSessionMigrationPreservesPairingAndQuarantinesInvalidHosts() throws {
        let validRelay = try RelayEndpoint.from(json: makeRelayDict(id: "live", host: "relay.example.org"))
        let legacyHosts = ["169.254.4.3", "fe80::1", "127.0.0.1", "::1"]

        for host in ["192.0.2.34"] + legacyHosts {
            let backend = InMemoryTokenStoreBackend()
            backend.storage["installation"] = "install-fixture-1"
            backend.storage["pairing_namespaces"] = try encodeJSONString([sampleGatewayPin: "agentrelay:\(sampleGatewayPin)"])
            backend.storage["pairing_route_modes"] = try encodeJSONString([sampleGatewayPin: "relay"])

            let record: [String: Any] = [
                "name": "fixture-pc",
                "issuedAt": 1234,
                "cookie": "codex_remote_session=TEST_COOKIE",
                "fingerprint": sampleGatewayPin,
                "origin": "https://192.168.1.23:4547",
                "lanUrls": ["https://192.168.1.23:4547"],
                "relays": [
                    validRelay.toJSON(),
                    makeRelayDict(id: "old", host: host),
                ],
                "knownRelays": [
                    makeRelayDict(id: "old-known", host: host),
                ],
                "relayRouteId": "old",
            ]
            backend.storage["session"] = try encodeJSONString(record)

            let store = SecureTokenStore(backend: backend, allowLoopback: false)
            let session = try XCTUnwrap(store.session(), "Session must be preserved for host '\(host)'")
            XCTAssertNil(store.recoveryReason())
            XCTAssertEqual(store.installId(), "install-fixture-1")
            XCTAssertEqual(session.cookie, "codex_remote_session=TEST_COOKIE")
            XCTAssertEqual(session.fingerprint, sampleGatewayPin)
            XCTAssertEqual(session.lanUrls, ["https://192.168.1.23:4547"])

            if host == "192.0.2.34" {
                XCTAssertEqual(session.relays.count, 2)
                XCTAssertEqual(session.relayRoute?.id, "old")
                XCTAssertTrue(session.quarantinedRelays.isEmpty)
            } else {
                XCTAssertEqual(session.relays.map(\.id), ["live"])
                XCTAssertNil(session.relayRoute, "Active relayRoute pointing to quarantined id must be cleared")
                XCTAssertTrue(session.knownRelays.isEmpty)
                XCTAssertEqual(Set(session.quarantinedRelays.compactMap(\.id)), Set(["old", "old-known"]))
                let candidates = try phoneCandidates(session)
                XCTAssertTrue(candidates.allSatisfy { $0.relayRoute?.id != "old" })
            }
        }
    }

    func testAllRoutesQuarantinedPreservesPairingAcrossReloadAndRePair() throws {
        let backend = InMemoryTokenStoreBackend()
        backend.storage["installation"] = "install-all-legacy"
        backend.storage["pairing_namespaces"] = try encodeJSONString([sampleGatewayPin: "stable-ns-01"])
        backend.storage["session"] = try encodeJSONString([
            "name": "relay-only-pc",
            "issuedAt": 5678,
            "cookie": "codex_remote_session=KEEP_ME",
            "fingerprint": sampleGatewayPin,
            "origin": RELAY_SYNTHETIC_ORIGIN,
            "identityOrigin": "stable-ns-01",
            "lanUrls": [] as [String],
            "relays": [makeRelayDict(id: "only-old", host: "127.0.0.1")],
            "relayRouteId": "only-old",
            "routeMode": "relay",
        ] as [String: Any])

        // Reload 1
        let store1 = SecureTokenStore(backend: backend)
        var s1 = try XCTUnwrap(store1.session())
        XCTAssertNoThrow(try requireSecurePhoneSession(s1))
        XCTAssertEqual(s1.cookie, "codex_remote_session=KEEP_ME")
        XCTAssertTrue(s1.relays.isEmpty)
        XCTAssertNil(s1.relayRoute)
        XCTAssertEqual(s1.quarantinedRelays.count, 1)
        XCTAssertTrue(try phoneCandidates(s1).isEmpty)

        // Update routeMode while offline & reload on a fresh store instance
        s1.routeMode = .auto
        store1.saveSession(s1)

        let store2 = SecureTokenStore(backend: backend)
        let s2 = try XCTUnwrap(store2.session())
        XCTAssertEqual(s2.routeMode, .auto)
        XCTAssertEqual(s2.cookie, "codex_remote_session=KEEP_ME")
        XCTAssertEqual(s2.quarantinedRelays.count, 1)

        // Re-pair with same certificate adopts existing stable namespace & clears quarantine
        let validRelay = try RelayEndpoint.from(json: makeRelayDict(id: "live", host: "relay.example.org"))
        let upgraded = store2.savePairedSession(
            GatewaySession(
                origin: RELAY_SYNTHETIC_ORIGIN,
                name: "relay-only-pc",
                cookie: "codex_remote_session=NEW_COOKIE",
                issuedAt: 9999,
                fingerprint: sampleGatewayPin,
                relays: [validRelay],
                relayRoute: validRelay
            )
        )
        XCTAssertEqual(upgraded.identityOrigin, "stable-ns-01")
        XCTAssertTrue(upgraded.quarantinedRelays.isEmpty)
        XCTAssertEqual(upgraded.relays.map(\.id), ["live"])
    }

    func testCorruptBackendTriggersPairingUnreadableRecovery() throws {
        let backend = InMemoryTokenStoreBackend()
        backend.storage["installation"] = "install-lost"
        backend.storage["pairing_namespaces"] = try encodeJSONString([sampleGatewayPin: "ns-1"])
        backend.storage["session"] = try encodeJSONString([
            "name": "pc",
            "origin": "https://192.168.1.10:4547",
            "cookie": "codex_remote_session=ABC",
            "issuedAt": 100,
            "fingerprint": sampleGatewayPin,
        ] as [String: Any])
        backend.failNextReadAsCorrupt = true

        let store = SecureTokenStore(backend: backend)
        XCTAssertNil(store.session())
        XCTAssertEqual(store.recoveryReason(), "PAIRING_UNREADABLE")
        XCTAssertEqual(Set(backend.storage.keys), Set(["recovery_reason"]))
    }

    func testReadPhoneRoutesRejectsLegacyDisallowedHostsAndEnforcesMaxRelays() throws {
        for badHost in ["169.254.4.3", "fe80::1", "127.0.0.1", "::1"] {
            let payload: [String: Any] = [
                "fingerprint": sampleGatewayPin,
                "urls": [] as [String],
                "lanUrls": [] as [String],
                "relays": [makeRelayDict(host: badHost)],
            ]
            XCTAssertThrowsError(try readPhoneRoutes(payload, name: "pc"))
        }

        var items: [[String: Any]] = (0..<MAX_RELAYS).map { idx in
            makeRelayDict(id: "node-\(idx)", host: "relay-\(idx).example.com")
        }
        let payloadAtLimit: [String: Any] = [
            "urls": [] as [String],
            "fingerprint": sampleGatewayPin,
            "relays": items,
        ]
        let saved = try readPhoneRoutes(payloadAtLimit)
        XCTAssertEqual(saved.relays.count, MAX_RELAYS)
        let redeemed = try applyRedeemedRelays(route: saved, bodyText: try encodeJSONString(payloadAtLimit))
        XCTAssertEqual(redeemed.relays.count, MAX_RELAYS)

        items.append(makeRelayDict(id: "extra", host: "extra.example.com"))
        let overLimit: [String: Any] = [
            "urls": [] as [String],
            "fingerprint": sampleGatewayPin,
            "relays": items,
        ]
        XCTAssertThrowsError(try readPhoneRoutes(overLimit))
        XCTAssertThrowsError(try applyRedeemedRelays(route: saved, bodyText: try encodeJSONString(overLimit)))
    }
}

// MARK: - 4. Route Policy & Ordering Tests

final class RoutePolicyAndOrderingTests: XCTestCase {
    private let lanOrigin = "https://192.168.20.9:4547"
    private let tailscaleDns = "https://desktop.example.ts.net:4546"
    private let tailscaleIp = "https://100.64.33.44:4546"

    private func makeCombinedSession(
        policy: ComputerRoutePolicy? = ComputerRoutePolicy(
            revision: 12,
            lanEnabled: true,
            tailscaleEnabled: true,
            preferred: "tailscale",
            relayEnabled: true
        ),
        routeMode: PhoneRouteMode = .follow
    ) throws -> GatewaySession {
        var payload: [String: Any] = [
            "urls": [tailscaleDns, tailscaleIp],
            "lanUrls": [lanOrigin],
            "relays": [makeRelayDict(id: "hk-1", host: "relay.example.com")],
            "fingerprint": sampleGatewayPin,
        ]
        if let policy {
            payload["routePolicy"] = policy.toJSON()
        }
        var session = try readPhoneRoutes(payload, name: "Combined PC")
        session.cookie = "codex_remote_session=test-only"
        session.routeMode = routeMode
        return session
    }

    func testAllEightPhoneRouteModesParseWireAndControlRouteKinds() {
        let cases: [(mode: PhoneRouteMode, wire: String, lan: Bool, tailscale: Bool, relay: Bool)] = [
            (.follow, "follow", true, true, true),
            (.auto, "auto", true, true, true),
            (.lanOnly, "lan", true, false, false),
            (.tailscaleOnly, "tailscale", false, true, false),
            (.relayOnly, "relay", false, false, true),
            (.lanFirst, "lan-first", true, true, true),
            (.tailscaleFirst, "tailscale-first", true, true, true),
            (.relayFirst, "relay-first", true, true, true),
        ]

        XCTAssertEqual(PhoneRouteMode.allCases.count, 8)
        for row in cases {
            XCTAssertEqual(row.mode.wire, row.wire)
            XCTAssertEqual(PhoneRouteMode.parse(row.wire), row.mode)
            XCTAssertEqual(row.mode.allows(.lan), row.lan, "allows(.lan) mismatch for \(row.wire)")
            XCTAssertEqual(row.mode.allows(.tailscale), row.tailscale, "allows(.tailscale) mismatch for \(row.wire)")
            XCTAssertEqual(row.mode.allows(.relay), row.relay, "allows(.relay) mismatch for \(row.wire)")
        }
        XCTAssertNil(PhoneRouteMode.parse("arbitrary"))
        XCTAssertNil(PhoneRouteMode.parse(nil))
    }

    func testOrderPhoneRoutesWifiAndCellularAcrossAllEightModes() throws {
        let base = try makeCombinedSession()

        // Wi-Fi ordering for all 8 modes (PC policy preferred = "tailscale")
        let expectedWifi: [(PhoneRouteMode, [String])] = [
            (.follow, ["tailnet:true", "tailnet:false", lanOrigin, "relay:hk-1"]),
            (.auto, [lanOrigin, "tailnet:true", "tailnet:false", "relay:hk-1"]),
            (.lanOnly, [lanOrigin]),
            (.tailscaleOnly, ["tailnet:true", "tailnet:false"]),
            (.relayOnly, ["relay:hk-1"]),
            (.lanFirst, [lanOrigin, "tailnet:true", "tailnet:false", "relay:hk-1"]),
            (.tailscaleFirst, ["tailnet:true", "tailnet:false", lanOrigin, "relay:hk-1"]),
            (.relayFirst, ["relay:hk-1", lanOrigin, "tailnet:true", "tailnet:false"]),
        ]

        for (mode, expectedKeys) in expectedWifi {
            var session = base
            session.routeMode = mode
            session.lanRoute = lanOrigin
            let candidates = try phoneCandidates(session)
            let ordered = orderPhoneRoutes(
                candidates: candidates,
                remembered: lanOrigin,
                preferredLan: lanOrigin,
                avoid: nil,
                onCellular: false,
                isOnLocalSubnet: { _ in true }
            )
            XCTAssertEqual(ordered.map(phoneRouteKey), expectedKeys, "Wi-Fi ordering mismatch for mode \(mode.wire)")

            // Remembered LAN must NOT override tailscale/relay priority modes.
            let fast = directRememberedRoute(
                ordered: ordered,
                networkKey: "local:192.168.20.0/24",
                remembered: lanOrigin,
                isOnLocalSubnet: { _ in true }
            )
            if expectedKeys.first != lanOrigin {
                XCTAssertNil(fast, "Remembered LAN must not escape \(mode.wire)")
            } else {
                XCTAssertEqual(fast.map(phoneRouteKey), lanOrigin)
            }

            // Cellular ordering must NEVER include LAN candidates.
            let cellular = orderPhoneRoutes(
                candidates: candidates,
                remembered: lanOrigin,
                preferredLan: lanOrigin,
                avoid: nil,
                onCellular: true,
                isOnLocalSubnet: { _ in true }
            )
            XCTAssertTrue(cellular.allSatisfy { $0.routeKind != .lan }, "Cellular leaked LAN in mode \(mode.wire)")
            if mode == .lanOnly {
                XCTAssertTrue(cellular.isEmpty)
                XCTAssertNil(directTailnetRoute(cellular))
                XCTAssertNil(directRemoteRoute(cellular))
            }
            if mode == .relayOnly {
                XCTAssertEqual(cellular.map(phoneRouteKey), ["relay:hk-1"])
                XCTAssertEqual(directRemoteRoute(cellular).map(phoneRouteKey), "relay:hk-1")
            }
            if mode == .relayFirst {
                XCTAssertEqual(cellular.map(phoneRouteKey), ["relay:hk-1", "tailnet:true", "tailnet:false"])
            }
            if mode == .tailscaleFirst {
                XCTAssertEqual(cellular.map(phoneRouteKey), ["tailnet:true", "tailnet:false", "relay:hk-1"])
            }
        }

        // On cellular in .auto mode, remembered relay wins ahead of tailnet; avoid pushes failed route to the back.
        var autoSession = base
        autoSession.routeMode = .auto
        let autoCandidates = try phoneCandidates(autoSession)
        let cellularRememberedRelay = orderPhoneRoutes(
            candidates: autoCandidates,
            remembered: "relay:hk-1",
            preferredLan: nil,
            avoid: nil,
            onCellular: true,
            isOnLocalSubnet: { _ in false }
        )
        XCTAssertEqual(cellularRememberedRelay.map(phoneRouteKey), ["relay:hk-1", "tailnet:true", "tailnet:false"])

        let avoided = cellularRememberedRelay.first
        let cellularAvoidRelay = orderPhoneRoutes(
            candidates: autoCandidates,
            remembered: "relay:hk-1",
            preferredLan: nil,
            avoid: avoided,
            onCellular: true,
            isOnLocalSubnet: { _ in false }
        )
        XCTAssertEqual(cellularAvoidRelay.map(phoneRouteKey), ["tailnet:true", "tailnet:false", "relay:hk-1"])
    }

    func testComputerRoutePolicyNarrowingRefreshAndCredentialPreservation() throws {
        // Policy narrowing: PC disables LAN -> phoneCandidates excludes LAN even if phone asks for LAN_ONLY,
        // while policyRefreshCandidates retains the old LAN route (unless phone itself forbids LAN).
        let pcPolicy = ComputerRoutePolicy(
            revision: 12,
            lanEnabled: true,
            tailscaleEnabled: true,
            preferred: "tailscale",
            relayEnabled: true,
            preferredV2: "relay"
        )
        XCTAssertEqual(pcPolicy.effectivePreferred(), "relay")
        XCTAssertEqual(try ComputerRoutePolicy.from(json: ["routePolicy": pcPolicy.toJSON()]), pcPolicy)

        var saved = try makeCombinedSession(policy: pcPolicy, routeMode: .follow)
        saved.lanRoute = lanOrigin

        let disabledLanPolicy = ComputerRoutePolicy(
            revision: 13,
            lanEnabled: false,
            tailscaleEnabled: true,
            preferred: "tailscale",
            relayEnabled: true,
            preferredV2: "relay"
        )
        let reduced = try readPhoneRoutes([
            "urls": [tailscaleDns, tailscaleIp],
            "lanUrls": [] as [String],
            "relays": [makeRelayDict(id: "hk-1", host: "relay2.example.com", port: 8443, deviceId: nil, deviceSecret: nil)],
            "fingerprint": sampleGatewayPin,
            "routePolicy": disabledLanPolicy.toJSON(),
        ], saved: saved)

        XCTAssertTrue(saved.needsPolicyReconnect(updated: reduced))
        XCTAssertTrue(try phoneCandidates(reduced).allSatisfy { $0.routeKind != .lan })

        var lanOnlyReduced = reduced
        lanOnlyReduced.routeMode = .lanOnly
        XCTAssertTrue(try phoneCandidates(lanOnlyReduced).isEmpty)
        XCTAssertEqual(try policyRefreshCandidates(reduced).map(\.lanRoute), [lanOrigin as String?])

        var tailOnlyReduced = reduced
        tailOnlyReduced.routeMode = .tailscaleOnly
        XCTAssertTrue(try policyRefreshCandidates(tailOnlyReduced).isEmpty)

        // Device credentials preserved across refresh omitting deviceSecret when fingerprint & gatewayId match.
        XCTAssertEqual(reduced.relays.first?.host, "relay2.example.com")
        XCTAssertEqual(reduced.relays.first?.port, 8443)
        XCTAssertEqual(reduced.relays.first?.deviceId, sampleDeviceId)
        XCTAssertEqual(reduced.relays.first?.deviceSecret, sampleDeviceSecret)

        // Certificate identity change and malformed policy types are strictly rejected.
        XCTAssertThrowsError(try readPhoneRoutes([
            "urls": [tailscaleDns],
            "fingerprint": String(repeating: "2", count: 64),
        ], saved: saved))
        var badPolicyDict = pcPolicy.toJSON()
        badPolicyDict["lanEnabled"] = "true"
        XCTAssertThrowsError(try readPhoneRoutes([
            "urls": [tailscaleDns],
            "fingerprint": sampleGatewayPin,
            "routePolicy": badPolicyDict,
        ], saved: saved))

        // Plaintext HTTP or missing fingerprint throws PairingUpgradeRequiredError.
        XCTAssertThrowsError(try readPhoneRoutes([
            "urls": ["http://desktop.example.ts.net:4546"],
            "fingerprint": sampleGatewayPin,
        ])) { err in
            XCTAssertTrue(err is PairingUpgradeRequiredError)
        }
        XCTAssertThrowsError(try readPhoneRoutes([
            "urls": [tailscaleDns],
        ])) { err in
            XCTAssertTrue(err is PairingUpgradeRequiredError)
        }
    }

    func testDisplayedGatewayAndNormalizeManualLanOrigin() {
        let withIdentity = GatewaySession(
            origin: tailscaleDns,
            name: "PC",
            cookie: "c",
            issuedAt: 1,
            fallbackIp: "100.64.33.44",
            useFallback: true,
            fingerprint: sampleGatewayPin,
            identityOrigin: "agentrelay:\(sampleGatewayPin)"
        )
        XCTAssertEqual(displayedGateway(withIdentity), "agentrelay:\(sampleGatewayPin)")

        let withFallback = GatewaySession(
            origin: tailscaleDns,
            name: "PC",
            cookie: "c",
            issuedAt: 1,
            fallbackIp: "100.64.33.44",
            useFallback: true,
            fingerprint: sampleGatewayPin
        )
        XCTAssertEqual(displayedGateway(withFallback), "https://100.64.33.44:4546")

        // Valid private LAN manual origins
        XCTAssertEqual(normalizeManualLanOrigin("10.20.65.171"), "https://10.20.65.171:4547")
        XCTAssertEqual(normalizeManualLanOrigin("  10.20.65.171:4547  "), "https://10.20.65.171:4547")
        XCTAssertEqual(normalizeManualLanOrigin("https://192.168.10.7:4547"), "https://192.168.10.7:4547")
        XCTAssertEqual(normalizeManualLanOrigin("https://192.168.10.7:4547/"), "https://192.168.10.7:4547")
        XCTAssertEqual(normalizeManualLanOrigin("192.168.10.7", port: 5001), "https://192.168.10.7:5001")
        XCTAssertEqual(normalizeManualLanOrigin("172.16.0.9:8443"), "https://172.16.0.9:8443")
        XCTAssertEqual(normalizeManualLanOrigin("https://172.31.255.254:65535"), "https://172.31.255.254:65535")

        // Invalid manual LAN origins
        let invalidInputs = [
            "",
            "   ",
            "8.8.8.8",
            "1.1.1.1:4547",
            "100.64.0.83",
            "100.64.0.9:4547",
            "172.15.255.255",
            "172.32.0.1",
            "192.169.1.1",
            "127.0.0.1",
            "169.254.1.5",
            "deskduo.local",
            "fixture.ts.net",
            "http://10.20.65.171:4547",
            "https://10.20.65.171:4547/api",
            "https://user:pass@10.20.65.171:4547",
            "10.20.65.171:0",
            "10.20.65.171:65536",
            "10.20.65.171:-1",
            "10.20.65.171:abc",
            "10.01.0.1",
        ]
        for bad in invalidInputs {
            XCTAssertNil(normalizeManualLanOrigin(bad), "Expected normalizeManualLanOrigin('\(bad)') == nil")
        }
        XCTAssertNil(normalizeManualLanOrigin("10.20.65.171", port: 0))
        XCTAssertNil(normalizeManualLanOrigin("10.20.65.171", port: -4547))
        XCTAssertNil(normalizeManualLanOrigin("10.20.65.171", port: 65536))
    }

    func testPhoneRouteMemoryAndPermissionNotices() {
        var persisted: String?
        let memory = PhoneRouteMemory(read: { persisted }, write: { persisted = $0 })
        memory.remember(networkKey: CELLULAR_NETWORK_KEY, routeKey: "relay:hk-1")
        let lanKey = phoneRouteNetworkKey(wifiEthernetSubnets: [(ip: "10.20.70.12", prefixLength: 16)])
        XCTAssertEqual(lanKey, "local:10.20.0.0/16")
        memory.remember(networkKey: lanKey, routeKey: "https://10.20.65.171:4547")

        let reloaded = PhoneRouteMemory(read: { persisted }, write: { persisted = $0 })
        XCTAssertEqual(reloaded.remembered(CELLULAR_NETWORK_KEY), "relay:hk-1")
        XCTAssertEqual(reloaded.remembered(lanKey), "https://10.20.65.171:4547")

        // Device access refusal notices
        XCTAssertEqual(phoneAccessNotice(statusCode: 403, bodyData: Data(#"{"code":"device_paused"}"#.utf8)), "paused")
        XCTAssertEqual(phoneAccessNotice(statusCode: 403, bodyData: Data(#"{"code":"device_readonly"}"#.utf8)), "readonly")
        XCTAssertNil(phoneAccessNotice(statusCode: 403, bodyData: Data(#"{"code":"provider_forbidden"}"#.utf8)))
        XCTAssertNil(phoneAccessNotice(statusCode: 200, bodyData: Data(#"{"code":"device_paused"}"#.utf8)))

        XCTAssertTrue(phoneReadOnlyRefusal(frame: [
            "type": "rpc.error",
            "error": ["code": -32003, "message": "此设备仅可查看，无法执行操作。"] as [String: Any],
        ]))
        XCTAssertFalse(phoneReadOnlyRefusal(frame: [
            "type": "rpc.error",
            "error": ["code": -32003, "message": "other failure"] as [String: Any],
        ]))
    }
}

// MARK: - 5. Reconnect Coordinator, Heartbeat, Retention & SyncWatchGate Tests

final class ReconnectCoordinatorTests: XCTestCase {

    private final class MockPhoneClock: PhoneClock {
        var elapsed: Int64
        var wall: Int64

        init(elapsed: Int64 = 10_000, wall: Int64 = 1_767_000_000_000) {
            self.elapsed = elapsed
            self.wall = wall
        }

        func elapsedRealtime() -> Int64 { elapsed }
        func currentTimeMillis() -> Int64 { wall }

        func advance(_ ms: Int64) {
            elapsed += ms
            wall += ms
        }
    }

    func testForegroundBackgroundAndHealthySocketReconnectDeterministically() {
        let clock = MockPhoneClock()
        let coord = PhoneReconnectCoordinator(clock: clock)
        let binder = PhoneAttemptBinder(coordinator: coord)
        coord.setBackgroundActive(true)

        coord.onForegroundEntered()
        XCTAssertEqual(coord.backgroundBackoffMs, PhoneReconnectCoordinator.initialBackoffMs)

        let attempt1 = binder.captureAttempt()
        XCTAssertTrue(attempt1.onOpen())

        // Healthy socket that stays open >= probeIntervalMs retries immediately (0ms) upon close.
        coord.onBackgroundEntered()
        clock.advance(LinkHeartbeat.probeIntervalMs + 500)
        let healthyDrop = attempt1.onSocketClosed(closeReason: "closed", socketWasOpened: true)
        if case .retryAfter(let delayMs, _, _, let immediateHealthyRetry) = healthyDrop {
            XCTAssertEqual(delayMs, 0)
            XCTAssertTrue(immediateHealthyRetry)
        } else {
            XCTFail("Expected .retryAfter for healthy drop, got \(healthyDrop)")
        }
        binder.invalidate()

        // Rapid unopened transient failures back off exponentially 2s -> 4s -> 8s -> 16s -> 30s -> 30s.
        let transientError = NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost)
        let expectedDelays: [Int64] = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]
        for expected in expectedDelays {
            let decision = binder.captureAttempt().onConnectError(error: transientError)
            if case .retryAfter(let delayMs, _, _, let immediate) = decision {
                XCTAssertEqual(delayMs, expected)
                XCTAssertFalse(immediate)
            } else {
                XCTFail("Expected .retryAfter(\(expected)), got \(decision)")
            }
        }

        // Foreground return immediately resets backoff to initial 1s.
        coord.onForegroundEntered()
        XCTAssertEqual(coord.backgroundBackoffMs, PhoneReconnectCoordinator.initialBackoffMs)
    }

    func testAttemptBinderGenerationGatingDropsStaleCallbacks() {
        let clock = MockPhoneClock()
        let coord = PhoneReconnectCoordinator(clock: clock)
        let binder = PhoneAttemptBinder(coordinator: coord)
        coord.setBackgroundActive(true)
        coord.onBackgroundEntered()

        // 1. Invalidated attempt1 ignores late pin mismatch & 401 callbacks.
        let attempt1 = binder.captureAttempt()
        binder.invalidate()
        XCTAssertFalse(attempt1.isCurrent())
        XCTAssertFalse(attempt1.onOpen())
        XCTAssertEqual(attempt1.onConnectError(error: PinMismatchError()), .ignoreStale)
        XCTAssertEqual(
            attempt1.onSocketClosed(unauthorizedHttp: true, closeReason: "auth", socketWasOpened: true),
            .ignoreStale
        )
        XCTAssertNil(coord.securityBlockKind)

        // 2. Network change bumps generation -> attempt2 callbacks become stale while attempt3 succeeds.
        let attempt2 = binder.captureAttempt()
        let netDecision = coord.onNetworkChanged()
        XCTAssertEqual(
            netDecision,
            .retryAfter(delayMs: 0, markFailedRoute: false, cause: "network_changed", immediateHealthyRetry: false)
        )
        XCTAssertFalse(attempt2.isCurrent())
        XCTAssertFalse(attempt2.onOpen())
        XCTAssertEqual(attempt2.onSocketClosed(closeReason: "pin", socketWasOpened: false), .ignoreStale)
        XCTAssertNil(coord.securityBlockKind)

        let attempt3 = binder.captureAttempt()
        XCTAssertTrue(attempt3.onOpen())

        // 3. Real PIN_MISMATCH blocks retries until resetForNewPairing() clears the block & retires attempt3.
        let pinBlock = attempt3.onSocketClosed(closeReason: "pin", socketWasOpened: false)
        if case .blockSecurity(let kind, _, _) = pinBlock {
            XCTAssertEqual(kind, "LAN_PIN_MISMATCH")
        } else {
            XCTFail("Expected .blockSecurity, got \(pinBlock)")
        }
        XCTAssertEqual(coord.securityBlockKind, "LAN_PIN_MISMATCH")
        if case .blockSecurity = coord.onNetworkChanged() {
            // Expected
        } else {
            XCTFail("Expected network change to remain security-blocked")
        }

        coord.resetForNewPairing()
        XCTAssertNil(coord.securityBlockKind)
        XCTAssertFalse(attempt3.isCurrent())
        XCTAssertEqual(
            attempt3.onSocketClosed(unauthorizedHttp: true, closeReason: "auth", socketWasOpened: true),
            .ignoreStale
        )

        let attempt4 = binder.captureAttempt()
        XCTAssertTrue(attempt4.onOpen())
        if case .retryAfter = coord.onNetworkChanged() {
            // Expected
        } else {
            XCTFail("Expected .retryAfter after resetForNewPairing")
        }
    }

    func testRelayAuthUnauthorizedBacksOffExponentiallyAndNeverLocksOutRecovery() {
        let clock = MockPhoneClock()
        let coord = PhoneReconnectCoordinator(clock: clock)
        let binder = PhoneAttemptBinder(coordinator: coord)
        coord.setBackgroundActive(true)
        coord.onBackgroundEntered()

        let relayErr = RelayAuthError(code: "unauthorized")
        let expectedBackoffs: [Int64] = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]
        for expected in expectedBackoffs {
            let decision = binder.captureAttempt().onConnectError(error: relayErr)
            if case .retryAfter(let delayMs, _, let cause, _) = decision {
                XCTAssertEqual(delayMs, expected)
                XCTAssertEqual(cause, "relay_auth")
            } else {
                XCTFail("Expected .retryAfter for RELAY_AUTH_UNAUTHORIZED, got \(decision)")
            }
            XCTAssertTrue(coord.relayAuthRecovering)
            XCTAssertNil(coord.securityBlockKind, "RELAY_AUTH_UNAUTHORIZED must never become a permanent security block")
        }

        // Authorization restored on desktop -> immediate retry & backoff reset.
        let restored = coord.onAuthorizationRestored()
        XCTAssertEqual(
            restored,
            .retryAfter(delayMs: 0, markFailedRoute: false, cause: "auth_restored", immediateHealthyRetry: false)
        )
        XCTAssertFalse(coord.relayAuthRecovering)
        XCTAssertEqual(coord.backgroundBackoffMs, PhoneReconnectCoordinator.initialBackoffMs)

        // Foreground return also clears relay-auth throttle.
        _ = binder.captureAttempt().onConnectError(error: relayErr)
        XCTAssertTrue(coord.relayAuthRecovering)
        coord.onForegroundEntered()
        XCTAssertFalse(coord.relayAuthRecovering)
        XCTAssertEqual(coord.backgroundBackoffMs, PhoneReconnectCoordinator.initialBackoffMs)
    }

    func testPinMismatchNoAvailableRouteAndSessionUnauthorizedDecisions() {
        let clock = MockPhoneClock()
        let coord = PhoneReconnectCoordinator(clock: clock)
        let binder = PhoneAttemptBinder(coordinator: coord)
        coord.setBackgroundActive(true)
        coord.onBackgroundEntered()

        // 1. NO_AVAILABLE_ROUTE -> HoldNoAvailableRoute (preserves pairing!)
        let noRoute = binder.captureAttempt().onConnectError(
            error: GatewayError("NO_AVAILABLE_ROUTE", "已配对，暂无可用线路")
        )
        if case .holdNoAvailableRoute = noRoute {
            XCTAssertTrue(coord.holdingNoAvailableRoute)
            XCTAssertNil(coord.securityBlockKind)
        } else {
            XCTFail("Expected .holdNoAvailableRoute, got \(noRoute)")
        }

        // 2. PIN_MISMATCH -> BlockSecurity, persists across foreground & network changes until resetForNewPairing()
        let pinBlock = binder.captureAttempt().onConnectError(error: PinMismatchError())
        if case .blockSecurity(let kind, _, let blockBg) = pinBlock {
            XCTAssertEqual(kind, "LAN_PIN_MISMATCH")
            XCTAssertTrue(blockBg)
        } else {
            XCTFail("Expected .blockSecurity, got \(pinBlock)")
        }
        coord.onForegroundEntered()
        XCTAssertEqual(coord.securityBlockKind, "LAN_PIN_MISMATCH")
        if case .blockSecurity = coord.onNetworkChanged() {
            // Expected
        } else {
            XCTFail("Expected security block to persist across network change")
        }
        coord.resetForNewPairing()
        XCTAssertNil(coord.securityBlockKind)

        // 3. PairingUpgradeRequiredError -> BlockSecurity("PAIRING_UPGRADE_REQUIRED")
        let upgradeBlock = binder.captureAttempt().onConnectError(error: PairingUpgradeRequiredError())
        if case .blockSecurity(let kind, _, _) = upgradeBlock {
            XCTAssertEqual(kind, "PAIRING_UPGRADE_REQUIRED")
        } else {
            XCTFail("Expected .blockSecurity for upgrade required, got \(upgradeBlock)")
        }
        coord.resetForNewPairing()

        // 4. Explicit HTTP 401 / WS 1008 -> ClearUnauthorizedSession
        let unauth = binder.captureAttempt().onSocketClosed(
            unauthorizedHttp: true,
            closeCode: 1008,
            closeReason: "auth",
            socketWasOpened: true
        )
        XCTAssertEqual(unauth, .clearUnauthorizedSession)
    }

    func testLinkHeartbeatForegroundRetentionAndSyncWatchGate() {
        // LinkHeartbeat: background handoff check + expiry + reply reset + blocked network skip
        let hb = LinkHeartbeat()
        hb.backgroundEntered(now: 1_000)
        XCTAssertEqual(hb.dueIn(now: 1_000, lastFrameAt: 1_000, background: true), 6_000)
        XCTAssertEqual(hb.check(now: 6_999, lastFrameAt: 1_000, background: true), .skip)
        XCTAssertEqual(hb.check(now: 7_000, lastFrameAt: 1_000, background: true), .ping)
        XCTAssertFalse(hb.isConfirming())
        XCTAssertEqual(hb.check(now: 13_000, lastFrameAt: 1_000, background: true), .ping)
        XCTAssertTrue(hb.isConfirming())
        XCTAssertEqual(hb.check(now: 19_000, lastFrameAt: 1_000, background: true), .expired)
        hb.reply()
        XCTAssertFalse(hb.isWaiting())
        XCTAssertEqual(hb.check(now: 50_000, lastFrameAt: 1_000, background: true, networkBlocked: true), .skip)

        // ForegroundSocketRetention: reuse vs ping vs reselect + epoch + budget
        let retention = ForegroundSocketRetention()
        let bgEpoch = retention.background(now: 10_000)
        XCTAssertTrue(retention.isCurrentBackground(expected: bgEpoch))
        XCTAssertFalse(retention.shouldRelease(bridgeAttached: true, serviceActive: false))
        XCTAssertTrue(retention.shouldRelease(bridgeAttached: false, serviceActive: false))
        XCTAssertEqual(retention.foreground(now: 15_000), 5_000)
        XCTAssertFalse(retention.isCurrentBackground(expected: bgEpoch))
        XCTAssertEqual(retention.resume(connectedSocket: true, lastFrameAt: 14_400, now: 15_001), .reuse)
        XCTAssertEqual(retention.resume(connectedSocket: true, lastFrameAt: 10_000, now: 15_000), .ping)
        XCTAssertEqual(retention.resume(connectedSocket: false, lastFrameAt: 14_900, now: 15_000), .reselect)
        XCTAssertEqual(ForegroundSocketRetention.resumeBudget(tailnet: true, pingAgeMs: nil), 5_000)
        XCTAssertEqual(ForegroundSocketRetention.resumeBudget(tailnet: true, pingAgeMs: 750), 4_250)
        XCTAssertEqual(ForegroundSocketRetention.resumeBudget(tailnet: false, pingAgeMs: nil), 4_500)
        XCTAssertEqual(ForegroundSocketRetention.resumeBudget(tailnet: true, pingAgeMs: 9_000), 1_000)

        // SyncWatchGate: ordered acks, unsolicited sync.ready, and RPC/provider receipts
        let gate = SyncWatchGate()
        XCTAssertTrue(gate.send(background: true) { true })
        XCTAssertTrue(gate.holdJournal())
        gate.expectUnsolicitedSyncReady()
        XCTAssertFalse(gate.backgroundReply()) // Consumes unsolicited sync.ready first
        XCTAssertTrue(gate.backgroundReply())  // Consumes queued background request
        XCTAssertFalse(gate.holdJournal())

        gate.sent(frame: ["type": "rpc", "id": "req-42"])
        XCTAssertTrue(gate.consumeReceipt(frame: ["type": "rpc.result", "id": "req-42"]))
        XCTAssertFalse(gate.consumeReceipt(frame: ["type": "rpc.result", "id": "req-42"]))
        XCTAssertTrue(gate.consumeReceipt(frame: [
            "type": "event",
            "method": SyncWatchGate.claudeOperationChanged,
        ]))
    }
}

// MARK: - 6. LAN Discovery Parsing Tests

final class LanDiscoveryParsingTests: XCTestCase {
    private let expectedFp = "abcdef0123456789" + String(repeating: "a", count: 48)

    func testParseDiscoveredLanUrlAcceptsMatchingTxtPrefixAndInstanceName() {
        XCTAssertEqual(AGENTRELAY_MDNS_SERVICE_TYPE, "_agentrelay._tcp")

        // Matches 16-hex trimmed/uppercase TXT fp prefix even with a custom service name.
        XCTAssertEqual(
            parseDiscoveredLanUrl(
                serviceName: "DeskDuo-Desktop",
                txtFp: "  ABCDEF0123456789 ",
                host: "10.20.65.171",
                port: 4547,
                expectedFingerprint: expectedFp
            ),
            "https://10.20.65.171:4547"
        )

        // Matches 12-hex TXT fp prefix.
        XCTAssertEqual(
            parseDiscoveredLanUrl(
                serviceName: "CustomHost",
                txtFp: "abcdef012345",
                host: "192.168.1.50",
                port: 4547,
                expectedFingerprint: expectedFp
            ),
            "https://192.168.1.50:4547"
        )

        // Matches service name agentrelay-<12hex> even without TXT fp.
        XCTAssertEqual(
            parseDiscoveredLanUrl(
                serviceName: "agentrelay-abcdef012345",
                txtFp: nil,
                host: "192.168.10.7",
                port: 4547,
                expectedFingerprint: expectedFp
            ),
            "https://192.168.10.7:4547"
        )

        // Matches Bonjour disambiguated service name "AgentRelay-<12hex> (2)".
        XCTAssertEqual(
            parseDiscoveredLanUrl(
                serviceName: "AgentRelay-ABCDEF012345 (2)",
                txtFp: nil,
                host: "172.20.4.9",
                port: 5443,
                expectedFingerprint: expectedFp
            ),
            "https://172.20.4.9:5443"
        )
    }

    func testParseDiscoveredLanUrlRejectsMismatchedFingerprintsNonPrivateIpsAndBadPorts() {
        // Mismatched TXT fp and mismatched service name.
        XCTAssertNil(
            parseDiscoveredLanUrl(
                serviceName: "agentrelay-000000000000",
                txtFp: "0000000000000000",
                host: "10.20.65.171",
                port: 4547,
                expectedFingerprint: expectedFp
            )
        )

        // Too-short TXT fp (< 12 hex) without matching instance name.
        XCTAssertNil(
            parseDiscoveredLanUrl(
                serviceName: "custom-instance",
                txtFp: "abcdef01234",
                host: "10.20.65.171",
                port: 4547,
                expectedFingerprint: expectedFp
            )
        )

        // Non-space suffix on service name must not match.
        XCTAssertNil(
            parseDiscoveredLanUrl(
                serviceName: "agentrelay-abcdef012345-evil",
                txtFp: nil,
                host: "10.20.65.171",
                port: 4547,
                expectedFingerprint: expectedFp
            )
        )

        // Invalid expectedFingerprint formats.
        XCTAssertNil(parseDiscoveredLanUrl(serviceName: "agentrelay-abcdef012345", txtFp: nil, host: "10.20.65.171", port: 4547, expectedFingerprint: nil))
        XCTAssertNil(parseDiscoveredLanUrl(serviceName: "agentrelay-abcdef012345", txtFp: nil, host: "10.20.65.171", port: 4547, expectedFingerprint: "short"))
        XCTAssertNil(parseDiscoveredLanUrl(serviceName: "agentrelay-abcdef012345", txtFp: nil, host: "10.20.65.171", port: 4547, expectedFingerprint: String(repeating: "A", count: 64)))

        // Rejects public, Tailnet CGNAT, loopback, link-local, IPv6, hostname, and nil hosts.
        let badHosts: [String?] = [nil, "", "8.8.8.8", "100.64.0.83", "127.0.0.1", "169.254.10.20", "fe80::1", "pc.local"]
        for badHost in badHosts {
            XCTAssertNil(
                parseDiscoveredLanUrl(
                    serviceName: "agentrelay-abcdef012345",
                    txtFp: "abcdef0123456789",
                    host: badHost,
                    port: 4547,
                    expectedFingerprint: expectedFp
                ),
                "Expected non-private host '\(badHost ?? "nil")' to be rejected"
            )
        }

        // Rejects out-of-range ports.
        for badPort in [-1, 0, 65536, 100_000] {
            XCTAssertNil(
                parseDiscoveredLanUrl(
                    serviceName: "agentrelay-abcdef012345",
                    txtFp: "abcdef0123456789",
                    host: "10.20.65.171",
                    port: badPort,
                    expectedFingerprint: expectedFp
                ),
                "Expected port \(badPort) to be rejected"
            )
        }
    }

    func testDecideLanReturnActionRespectsLocalLinkAndCooldown() {
        XCTAssertEqual(
            decideLanReturnAction(hasLocalLink: false, hasSameSubnetSavedLan: false, lastRouteRefreshAt: nil, now: 10_000),
            .skip
        )
        XCTAssertEqual(
            decideLanReturnAction(hasLocalLink: false, hasSameSubnetSavedLan: true, lastRouteRefreshAt: nil, now: 10_000),
            .skip
        )
        XCTAssertEqual(
            decideLanReturnAction(hasLocalLink: true, hasSameSubnetSavedLan: true, lastRouteRefreshAt: 95_000, now: 100_000),
            .probeLan
        )
        XCTAssertEqual(
            decideLanReturnAction(hasLocalLink: true, hasSameSubnetSavedLan: false, lastRouteRefreshAt: nil, now: 10_000),
            .refreshRoutesOnly
        )
        XCTAssertEqual(
            decideLanReturnAction(hasLocalLink: true, hasSameSubnetSavedLan: false, lastRouteRefreshAt: 10_000, now: 69_999, refreshCooldownMs: 60_000),
            .skip
        )
        XCTAssertEqual(
            decideLanReturnAction(hasLocalLink: true, hasSameSubnetSavedLan: false, lastRouteRefreshAt: 10_000, now: 70_000, refreshCooldownMs: 60_000),
            .refreshRoutesOnly
        )
    }
}
