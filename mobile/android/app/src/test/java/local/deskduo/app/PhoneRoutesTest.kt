package local.deskduo.app

import okhttp3.Dns
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.Request
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLHandshakeException

class PhoneRoutesTest {
    @Test fun magicDnsFailureDoesNotStrandHttpWhileTheWebSocketIsAlive() {
        val host = "qa.example.ts.net"
        val missing = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> = throw java.net.UnknownHostException(hostname)
        }
        val dns = TailnetDns(host, "100.64.0.42", false, missing)
        assertEquals("100.64.0.42", dns.lookup(host).single().hostAddress)
        assertThrows(java.net.UnknownHostException::class.java) { dns.lookup("other.ts.net") }
        assertThrows(java.net.UnknownHostException::class.java) { dns.copy(fallback = null).lookup(host) }
        assertThrows(java.net.UnknownHostException::class.java) { dns.copy(fallback = "192.168.1.1").lookup(host) }
        val changed = object : Dns {
            override fun lookup(hostname: String) = listOf(InetAddress.getByName("100.65.1.7"), InetAddress.getByName("127.0.0.1"))
        }
        assertEquals("100.65.1.7", dns.copy(resolver = changed).lookup(host).single().hostAddress)
    }

    private val pin = "a".repeat(64)

    @Test fun secureRepairKeepsOnlyTheProofMatchedLegacyNamespace() {
        val original = GatewaySession("Same visible name", "http://100.64.0.9:4546/", "synthetic", 0,
            identityOrigin = "http://fixture.ts.net:4546/", fingerprint = pin)
        val known = mapOf(requireNotNull(pairingAssociation(original)))
        assertEquals(displayedGateway(original), pairingNamespace(pin, known))
        assertNotEquals(displayedGateway(original), pairingNamespace("b".repeat(64), known))
        assertNull(pairingAssociation(original.copy(fingerprint = null)))
    }

    @Test fun sameTailnetRouteKeepsEqualDnsAndTheSameConnectionPool() {
        val route = phoneCandidates(readPhoneRoutes(JSONObject("""{"urls":["https://fixture.ts.net:4546","https://100.64.0.9:4546"],"fingerprint":"$pin"}"""))).first()
        val network = PhoneNetwork(newGatewayReadClient(newGatewayHttpClient()))
        val first = network.forRoute(route, probe = true)
        val second = network.forRoute(route)
        assertEquals(first.dns, second.dns)
        assertSame(first.connectionPool, second.connectionPool)
        assertNotEquals(first.dns, network.forRoute(route.copy(useFallback = false)).dns)
        network.close()
    }
    @Test fun onlyReadsCanRetryConnectionFailuresAndShareTheRootPool() {
        val writes = newGatewayHttpClient()
        val reads = newGatewayReadClient(writes)
        assertFalse(writes.retryOnConnectionFailure)
        assertTrue(reads.retryOnConnectionFailure)
        assertEquals(0, writes.pingIntervalMillis)
        assertSame(writes.connectionPool, reads.connectionPool)
        assertSame(writes.dispatcher, reads.dispatcher)
        assertEquals(64, reads.dispatcher.maxRequests)
        assertEquals(12, reads.dispatcher.maxRequestsPerHost)
        assertEquals(20_000, reads.readTimeoutMillis)
        writes.dispatcher.executorService.shutdownNow()
    }

    @Test fun readsReuseIdleConnectionsAcrossNormalPollingIntervals() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("first"))
            server.enqueue(MockResponse().setBody("second"))
            val reads = newGatewayReadClient(newGatewayHttpClient())
            val request = Request.Builder().url(server.url("/history")).build()
            assertEquals("first", reads.newCall(request).execute().use { it.body?.string() })
            assertEquals(0, server.takeRequest(1, TimeUnit.SECONDS)?.sequenceNumber)
            assertEquals("second", reads.newCall(request).execute().use { it.body?.string() })
            assertEquals(1, server.takeRequest(1, TimeUnit.SECONDS)?.sequenceNumber)
            reads.connectionPool.evictAll()
        }
    }

    @Test fun tailscaleProbesUsePairedNumericAddressWithTheScannedPin() {
        val paired = readPhoneRoutes(JSONObject(
            """{"urls":["https://never-resolve.example.ts.net:4546","https://100.64.0.9:4546"],"fingerprint":"$pin"}""",
        ))
        val candidates = phoneCandidates(paired)
        assertEquals(listOf(true, false), candidates.map { it.useFallback })
        val probe = PhoneNetwork(newGatewayHttpClient()).forRoute(candidates.first(), probe = true)
        assertEquals(40_000, probe.callTimeoutMillis)
        assertEquals(18_000, probe.connectTimeoutMillis)
        assertEquals(35_000, probe.readTimeoutMillis)
        val lan = PhoneNetwork(newGatewayHttpClient()).forRoute(
            paired.copy(lanRoute = "https://192.168.1.8:4547/"), probe = true,
        )
        assertEquals(1500, lan.callTimeoutMillis)
        assertEquals(1500, lan.connectTimeoutMillis)
        assertEquals(listOf("100.64.0.9"), probe.dns.lookup("never-resolve.example.ts.net").map { it.hostAddress })
        assertEquals("https", gatewayEndpoint(candidates.first()).scheme)
    }

    @Test fun legacyHttpPairingCannotAcquireTrustFromNetworkDiscovery() {
        val previous = GatewaySession("Test", "http://example.ts.net:4546/", "id=fixture", 1, "100.64.0.9", true)
        val routes = JSONObject("""{"urls":["https://example.ts.net:4546"],"fingerprint":"$pin"}""")
        assertThrows(PairingUpgradeRequired::class.java) { readPhoneRoutes(routes, previous) }
        assertThrows(PairingUpgradeRequired::class.java) { phoneCandidates(previous) }
        assertThrows(PairingUpgradeRequired::class.java) { gatewayRequest(previous, "api/auth/status") }
    }

    @Test fun discoveryKeepsTheScannedIdentityAndRejectsPinReplacement() {
        val routes = JSONObject("""{"urls":["https://example.ts.net:4546","https://100.64.0.9:4546"],
            "lanUrls":["https://192.168.1.9:4547"],"fingerprint":"$pin"}""")
        val previous = readPhoneRoutes(routes).copy(cookie = "id=fixture")
        val discovered = readPhoneRoutes(routes, previous)
        val candidates = phoneCandidates(discovered)
        assertEquals(displayedGateway(previous), displayedGateway(candidates.first()))
        assertEquals("id=fixture", candidates.first().cookie)
        assertEquals("https://192.168.1.9:4547/", gatewayEndpoint(candidates.first()).toString())
        assertThrows(IllegalArgumentException::class.java) { readPhoneRoutes(routes.put("fingerprint", "b".repeat(64)), discovered) }
    }

    @Test fun qrRejectsPlaintextMissingPinAndPublicLanAddresses() {
        for (address in listOf("http://192.168.1.9:4547", "https://100.64.0.9:4547", "https://8.8.8.8:4547")) {
            val payload = JSONObject("""{"urls":[],"lanUrls":["$address"],"fingerprint":"$pin"}""")
            assertThrows(IllegalArgumentException::class.java) { readPhoneRoutes(payload) }
        }
        assertThrows(PairingUpgradeRequired::class.java) {
            readPhoneRoutes(JSONObject("""{"urls":["http://example.ts.net:4546"],"fingerprint":"$pin"}"""))
        }
        assertThrows(PairingUpgradeRequired::class.java) { readPhoneRoutes(JSONObject("""{"urls":["https://example.ts.net:4546"]}""")) }
    }

    @Test fun numericTailnetDoesNotInventADnsName() {
        val routes = readPhoneRoutes(JSONObject("""{"urls":["https://100.64.0.9:4546"],"fingerprint":"$pin"}"""))
        assertEquals("https://100.64.0.9:4546/", gatewayEndpoint(phoneCandidates(routes).single()).toString())
    }

    @Test fun incorrectTailnetFingerprintStopsBeforeCredentialIsSent() {
        val leaf = HeldCertificate.Builder().commonName("AgentRelay test").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(leaf).build()
        MockWebServer().use { server ->
            server.useHttps(tls.sslSocketFactory(), false)
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setBody("{}"))
            val url = "https://fixture.ts.net:${server.port}/"
            val fingerprint = MessageDigest.getInstance("SHA-256").digest(leaf.certificate.encoded)
                .joinToString("") { "%02x".format(it.toInt() and 255) }
            val session = GatewaySession("Fixture", url, "id=fixture", 1, fingerprint = fingerprint)
            val client = PhoneNetwork(newGatewayHttpClient())
            val fixtureDns = object : Dns { override fun lookup(hostname: String) = listOf(InetAddress.getByName("127.0.0.1")) }
            val bad = session.copy(fingerprint = "0".repeat(64))
            val observed = AtomicReference<Throwable>()
            val probe = PhoneRouteProbe { observed.set(it) }
            val error = assertThrows(SSLHandshakeException::class.java) {
                val route = client.forRoute(bad).newBuilder().dns(fixtureDns).build()
                probe.newCall(route, gatewayRequest(bad, "health").build()).execute().close()
            }
            assertTrue(generateSequence<Throwable>(error) { it.cause }.any { it is LanCertificateMismatch })
            assertTrue(phonePinMismatch(requireNotNull(observed.get())))
            assertEquals(0, server.requestCount)
            client.forRoute(session).newBuilder().dns(fixtureDns).build()
                .newCall(gatewayRequest(session, "health").build()).execute().use { assertTrue(it.isSuccessful) }
            assertEquals("id=fixture", server.takeRequest(2, TimeUnit.SECONDS)?.getHeader("Cookie"))
            client.close()
        }
    }

    @Test fun aSlowPinnedTailnetProbeCanFinishWithoutASecondRequest() {
        val leaf = HeldCertificate.Builder().commonName("AgentRelay network test").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(leaf).build()
        MockWebServer().use { server ->
            server.useHttps(tls.sslSocketFactory(), false)
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setHeadersDelay(8, TimeUnit.SECONDS).setBody("""{"authenticated":true}"""))
            val fingerprint = MessageDigest.getInstance("SHA-256").digest(leaf.certificate.encoded)
                .joinToString("") { "%02x".format(it.toInt() and 255) }
            val session = GatewaySession("Test", "https://fixture.ts.net:${server.port}/", "id=test", 0, fingerprint = fingerprint)
            val network = PhoneNetwork(newGatewayHttpClient())
            try {
                val route = network.forRoute(session, probe = true).newBuilder()
                    .dns(object : Dns {
                        override fun lookup(hostname: String) = listOf(InetAddress.getByName("127.0.0.1"))
                    }).build()
                route.newCall(gatewayRequest(session, "api/auth/status").build()).execute().use {
                    assertTrue(JSONObject(it.body!!.string()).getBoolean("authenticated"))
                }
                assertEquals(1, server.requestCount)
            } finally {
                network.close()
            }
        }
    }
}
