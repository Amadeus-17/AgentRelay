package local.deskduo.app

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.net.InetAddress

class LanDiscoveryTest {
    private val expectedFp = "abcdef0123456789" + "a".repeat(48)

    @Test
    fun parseDiscoveredLanUrlAcceptsMatchingTxtPrefixAndInstanceName() {
        assertEquals("_agentrelay._tcp.", AGENTRELAY_MDNS_SERVICE_TYPE)

        // Matches 16-hex TXT fp prefix even with a custom service name.
        assertEquals(
            "https://10.181.65.171:4547",
            parseDiscoveredLanUrl(
                serviceName = "DeskDuo-Desktop",
                txtFp = "  ABCDEF0123456789 ",
                host = "10.181.65.171",
                port = 4547,
                expectedFingerprint = expectedFp,
            ),
        )

        // Matches instance name agentrelay-<fp12> even without TXT fp.
        assertEquals(
            "https://192.168.3.7:4547",
            parseDiscoveredLanUrl(
                serviceName = "agentrelay-abcdef012345",
                txtFp = null,
                host = "192.168.3.7",
                port = 4547,
                expectedFingerprint = expectedFp,
            ),
        )

        // Matches NSD disambiguated instance name "agentrelay-<fp12> (2)".
        assertEquals(
            "https://172.20.4.9:5443",
            parseDiscoveredLanUrl(
                serviceName = "AgentRelay-ABCDEF012345 (2)",
                txtFp = null,
                host = "172.20.4.9",
                port = 5443,
                expectedFingerprint = expectedFp,
            ),
        )
    }

    @Test
    fun parseDiscoveredLanUrlRejectsMismatchedFingerprintsPublicIpsAndInvalidPorts() {
        // Mismatched TXT fp and mismatched service name.
        assertNull(
            parseDiscoveredLanUrl(
                serviceName = "agentrelay-000000000000",
                txtFp = "0000000000000000",
                host = "10.181.65.171",
                port = 4547,
                expectedFingerprint = expectedFp,
            ),
        )

        // Too-short TXT fp (< 12 hex) without matching instance name.
        assertNull(
            parseDiscoveredLanUrl(
                serviceName = "custom-instance",
                txtFp = "abcdef01234",
                host = "10.181.65.171",
                port = 4547,
                expectedFingerprint = expectedFp,
            ),
        )

        // Service name suffix must not match arbitrary extra non-space characters.
        assertNull(
            parseDiscoveredLanUrl(
                serviceName = "agentrelay-abcdef012345-evil",
                txtFp = null,
                host = "10.181.65.171",
                port = 4547,
                expectedFingerprint = expectedFp,
            ),
        )

        // Invalid expectedFingerprint formats.
        assertNull(parseDiscoveredLanUrl("agentrelay-abcdef012345", null, "10.181.65.171", 4547, null))
        assertNull(parseDiscoveredLanUrl("agentrelay-abcdef012345", null, "10.181.65.171", 4547, "short"))
        assertNull(parseDiscoveredLanUrl("agentrelay-abcdef012345", null, "10.181.65.171", 4547, "A".repeat(64)))

        // Rejects public, Tailnet, loopback, link-local, IPv6, and null hosts.
        for (badHost in listOf(null, "", "8.8.8.8", "100.64.0.83", "127.0.0.1", "169.254.10.20", "fe80::1", "pc.local")) {
            assertNull(
                "Expected host $badHost to be rejected",
                parseDiscoveredLanUrl(
                    serviceName = "agentrelay-abcdef012345",
                    txtFp = "abcdef0123456789",
                    host = badHost,
                    port = 4547,
                    expectedFingerprint = expectedFp,
                ),
            )
        }

        // Rejects invalid ports.
        for (badPort in listOf(-1, 0, 65536, 100_000)) {
            assertNull(
                "Expected port $badPort to be rejected",
                parseDiscoveredLanUrl(
                    serviceName = "agentrelay-abcdef012345",
                    txtFp = "abcdef0123456789",
                    host = "10.181.65.171",
                    port = badPort,
                    expectedFingerprint = expectedFp,
                ),
            )
        }
    }

    @Test
    fun decideLanReturnActionFixesChickenAndEggAndRespectsCooldown() {
        // Without local Wi-Fi/Ethernet link -> always SKIP.
        assertEquals(
            LanReturnAction.SKIP,
            decideLanReturnAction(
                hasLocalLink = false,
                hasSameSubnetSavedLan = false,
                lastRouteRefreshAt = null,
                now = 10_000L,
            ),
        )
        assertEquals(
            LanReturnAction.SKIP,
            decideLanReturnAction(
                hasLocalLink = false,
                hasSameSubnetSavedLan = true,
                lastRouteRefreshAt = null,
                now = 10_000L,
            ),
        )

        // Same-subnet LAN URL already saved -> PROBE_LAN immediately (even within 60s refresh window).
        assertEquals(
            LanReturnAction.PROBE_LAN,
            decideLanReturnAction(
                hasLocalLink = true,
                hasSameSubnetSavedLan = true,
                lastRouteRefreshAt = 95_000L,
                now = 100_000L,
            ),
        )

        // Local link present, saved lanUrls stale (no matching subnet), never refreshed on this network -> REFRESH_ROUTES_ONLY!
        assertEquals(
            LanReturnAction.REFRESH_ROUTES_ONLY,
            decideLanReturnAction(
                hasLocalLink = true,
                hasSameSubnetSavedLan = false,
                lastRouteRefreshAt = null,
                now = 10_000L,
            ),
        )

        // Respects 60s cooldown when saved lanUrls still do not match current subnet.
        assertEquals(
            LanReturnAction.SKIP,
            decideLanReturnAction(
                hasLocalLink = true,
                hasSameSubnetSavedLan = false,
                lastRouteRefreshAt = 10_000L,
                now = 69_999L,
                refreshCooldownMs = 60_000L,
            ),
        )

        // Once 60s cooldown elapses -> REFRESH_ROUTES_ONLY again.
        assertEquals(
            LanReturnAction.REFRESH_ROUTES_ONLY,
            decideLanReturnAction(
                hasLocalLink = true,
                hasSameSubnetSavedLan = false,
                lastRouteRefreshAt = 10_000L,
                now = 70_000L,
                refreshCooldownMs = 60_000L,
            ),
        )
    }

    @Test
    fun normalizeManualLanOriginValidatesPrivateIpv4AndPortBounds() {
        assertEquals("https://10.181.65.171:4547", normalizeManualLanOrigin("10.181.65.171"))
        assertEquals("https://10.181.65.171:4547", normalizeManualLanOrigin("  10.181.65.171:4547  "))
        assertEquals("https://192.168.3.7:4547", normalizeManualLanOrigin("https://192.168.3.7:4547"))
        assertEquals("https://192.168.3.7:4547", normalizeManualLanOrigin("https://192.168.3.7:4547/"))
        assertEquals("https://192.168.3.7:5001", normalizeManualLanOrigin("192.168.3.7", port = 5001))
        assertEquals("https://172.16.0.9:8443", normalizeManualLanOrigin("172.16.0.9:8443"))
        assertEquals("https://172.31.255.254:65535", normalizeManualLanOrigin("https://172.31.255.254:65535"))

        // Rejects public IPs, Tailnet CGNAT IPs, loopback, link-local, hostnames, plaintext HTTP, and paths.
        val invalidInputs = listOf(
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
            "http://10.181.65.171:4547",
            "https://10.181.65.171:4547/api",
            "https://user:pass@10.181.65.171:4547",
            "10.181.65.171:0",
            "10.181.65.171:65536",
            "10.181.65.171:-1",
            "10.181.65.171:abc",
            "10.01.0.1",
        )
        for (bad in invalidInputs) {
            assertNull("Expected '$bad' to be rejected", normalizeManualLanOrigin(bad))
        }

        // Rejects out-of-range fallback port parameter.
        assertNull(normalizeManualLanOrigin("10.181.65.171", port = 0))
        assertNull(normalizeManualLanOrigin("10.181.65.171", port = -4547))
        assertNull(normalizeManualLanOrigin("10.181.65.171", port = 65536))
    }

    @Test
    fun discoveredAndManualOriginsCanonicalizeCleanlyIntoPhoneRouteMemory() {
        val discovered = requireNotNull(
            parseDiscoveredLanUrl(
                serviceName = "agentrelay-abcdef012345",
                txtFp = "abcdef0123456789",
                host = "10.181.65.171",
                port = 4547,
                expectedFingerprint = expectedFp,
            ),
        ).toHttpUrl().toString()
        val manual = requireNotNull(normalizeManualLanOrigin("10.181.65.171")).toHttpUrl().toString()
        assertEquals("https://10.181.65.171:4547/", discovered)
        assertEquals(discovered, manual)

        var stored: String? = null
        val memory = PhoneRouteMemory({ stored }, { stored = it })
        val netKey = phoneRouteNetworkKey(listOf(InetAddress.getByName("10.181.70.12") to 16))
        memory.remember(netKey, discovered)
        assertEquals(discovered, memory.remembered(netKey))
    }
}
