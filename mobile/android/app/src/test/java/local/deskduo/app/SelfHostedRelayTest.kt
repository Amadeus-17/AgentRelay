package local.deskduo.app

import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.net.SocketFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

class SelfHostedRelayTest {
    private val samplePin = "a".repeat(64)
    private val sampleRelayPin = "b".repeat(64)
    private val sampleGatewayId = "c".repeat(32)
    private val sampleDeviceId = "d".repeat(32)
    private val samplePairId = "e".repeat(32)
    private val sampleDeviceSecret = "D".repeat(43)
    private val samplePairSecret = "P".repeat(43)

    private fun validRelayJson(
        id: String = "hk-1",
        name: String = "HK Relay",
        host: String = "relay.example.com",
        port: Int = 443,
        fingerprint: String = sampleRelayPin,
        gatewayId: String = sampleGatewayId,
        deviceId: String? = sampleDeviceId,
        deviceSecret: String? = sampleDeviceSecret,
        pairId: String? = null,
        pairSecret: String? = null,
    ): JSONObject = JSONObject()
        .put("id", id)
        .put("name", name)
        .put("host", host)
        .put("port", port)
        .put("fingerprint", fingerprint)
        .put("gatewayId", gatewayId)
        .apply {
            if (deviceId != null) put("deviceId", deviceId)
            if (deviceSecret != null) put("deviceSecret", deviceSecret)
            if (pairId != null) put("pairId", pairId)
            if (pairSecret != null) put("pairSecret", pairSecret)
        }

    // --- 1. Unit tests for RelayEndpoint, PhoneRoutePolicy, PhoneRoutes, PhoneRouteMemory ---

    @Test fun relayEndpointValidatesHostsPortsFingerprintsAndRedactsSecrets() {
        val dnsEndpoint = RelayEndpoint.fromJson(validRelayJson(host = "Relay.Example.COM", port = 8443))
        assertEquals("relay.example.com", dnsEndpoint.host)
        assertEquals(8443, dnsEndpoint.port)
        assertEquals(dnsEndpoint, RelayEndpoint.fromJson(dnsEndpoint.toJson()))
        assertFalse(dnsEndpoint.toString().contains(sampleDeviceSecret))

        // Public IPv4 and IPv6 literals are accepted by default; loopback requires explicit opt-in.
        assertEquals("203.0.113.10", RelayEndpoint.fromJson(validRelayJson(host = "203.0.113.10")).host)
        assertEquals("2001:db8::1", RelayEndpoint.fromJson(validRelayJson(host = "2001:db8::1")).host)
        assertEquals("127.0.0.1", RelayEndpoint.fromJson(validRelayJson(host = "127.0.0.1"), allowLoopback = true).host)
        assertEquals("::1", RelayEndpoint.fromJson(validRelayJson(host = "::1"), allowLoopback = true).host)

        // Reject port 22 and invalid ports.
        assertThrows(IllegalArgumentException::class.java) { RelayEndpoint.fromJson(validRelayJson(port = 22)) }
        assertThrows(IllegalArgumentException::class.java) { RelayEndpoint.fromJson(validRelayJson(port = 0)) }
        assertThrows(IllegalArgumentException::class.java) { RelayEndpoint.fromJson(validRelayJson(port = 70000)) }
        assertThrows(IllegalArgumentException::class.java) {
            RelayEndpoint.fromJson(validRelayJson().put("port", "443"))
        }

        // Reject invalid hosts, schemes, whitespace, ports inside host, single-label, link-local,
        // IPv4-mapped IPv6, and loopback under production default (allowLoopback = false).
        for (badHost in listOf(
            "https://relay.example.com",
            "relay.example.com:443",
            "relay.example.com/path",
            " relay.example.com",
            "user@relay.example.com",
            "localhost",
            "singlelabel",
            "0.0.0.0",
            "127.0.0.1",
            "127.0.0.2",
            "169.254.4.3",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::1",
            "febf::1",
            "ff02::1",
            "::ffff:192.0.2.1",
            "::ffff:127.0.0.1",
            "::ffff:c000:201",
            "0:0:0:0:0:ffff:7f00:1",
            "1.2.3",
        )) {
            assertFalse("Expected isValidRelayHost($badHost) == false", isValidRelayHost(badHost))
            assertThrows("Expected rejection for host=$badHost", IllegalArgumentException::class.java) {
                RelayEndpoint.fromJson(validRelayJson(host = badHost))
            }
        }
        // Even with allowLoopback = true, non-loopback invalid hosts remain rejected.
        for (alwaysBad in listOf("localhost", "169.254.4.3", "fe80::1", "::ffff:192.0.2.1", "::ffff:c000:201", "0.0.0.0", "224.0.0.1")) {
            assertFalse("Expected rejection even with allowLoopback=true for $alwaysBad", isValidRelayHost(alwaysBad, allowLoopback = true))
        }

        // Reject bad 64-hex pin, bad 32-hex gatewayId, and half-present credentials.
        assertThrows(IllegalArgumentException::class.java) {
            RelayEndpoint.fromJson(validRelayJson(fingerprint = "A".repeat(64)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            RelayEndpoint.fromJson(validRelayJson(fingerprint = "a".repeat(63)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            RelayEndpoint.fromJson(validRelayJson(gatewayId = "c".repeat(31)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            RelayEndpoint.fromJson(validRelayJson(deviceId = sampleDeviceId, deviceSecret = null))
        }
        assertThrows(IllegalArgumentException::class.java) {
            RelayEndpoint.fromJson(validRelayJson(deviceId = null, deviceSecret = null, pairId = samplePairId, pairSecret = null))
        }
    }

    @Test fun acceptedRelayCountIsSharedByRedemptionAndRouteRefresh() {
        val items = JSONArray()
        val payload = JSONObject().put("urls", JSONArray()).put("fingerprint", samplePin).put("relays", items)
        repeat(16) { items.put(validRelayJson(id = "node-$it")) }
        val saved = readPhoneRoutes(payload)
        assertEquals(16, saved.relays.size)
        assertEquals(16, applyRedeemedRelays(saved, payload.toString()).relays.size)
        items.put(validRelayJson(id = "extra"))
        assertThrows(IllegalArgumentException::class.java) { readPhoneRoutes(payload) }
        assertThrows(IllegalArgumentException::class.java) { applyRedeemedRelays(saved, payload.toString()) }
    }

    @Test fun relayOnlySessionParsingPolicyAndMemoryWorkWithoutTailscaleOrLan() {
        val qr = JSONObject()
            .put("urls", JSONArray())
            .put("lanUrls", JSONArray())
            .put("fingerprint", samplePin)
            .put("relays", JSONArray().put(validRelayJson(deviceId = null, deviceSecret = null, pairId = samplePairId, pairSecret = samplePairSecret)))
            .put(
                "routePolicy",
                JSONObject()
                    .put("revision", 3)
                    .put("lanEnabled", false)
                    .put("tailscaleEnabled", false)
                    .put("relayEnabled", true)
                    .put("preferred", "auto")
                    .put("preferredV2", "relay"),
            )

        val parsed = readPhoneRoutes(qr, name = "Work PC")
        assertEquals(RELAY_SYNTHETIC_ORIGIN, parsed.origin)
        assertEquals("relay", parsed.preferredRoute)
        assertTrue(parsed.allowsRoute(RouteKind.RELAY))
        assertFalse(parsed.allowsRoute(RouteKind.LAN))
        assertFalse(parsed.allowsRoute(RouteKind.TAILSCALE))
        assertEquals(1, phoneCandidates(parsed).size)
        val relayCandidate = phoneCandidates(parsed).single()
        assertEquals(RouteKind.RELAY, relayCandidate.routeKind)
        assertEquals(RELAY_SYNTHETIC_ORIGIN, gatewayEndpoint(relayCandidate).toString())
        assertEquals("自建中继", phoneRouteDisplayName(relayCandidate))
        assertEquals("relay", phoneRouteKindWire(relayCandidate))
        assertEquals("relay:hk-1", phoneRouteKey(relayCandidate))

        // Upgrade via redeem response JSON replaces pair credentials with permanent device credentials.
        val redeemBody = JSONObject()
            .put("ok", true)
            .put("relays", JSONArray().put(validRelayJson(deviceId = sampleDeviceId, deviceSecret = sampleDeviceSecret)))
            .toString()
        val upgraded = applyRedeemedRelays(relayCandidate, redeemBody).copy(cookie = "codex_remote_session=abc")
        assertEquals(sampleDeviceId, upgraded.relayRoute?.deviceId)
        assertEquals(sampleDeviceSecret, upgraded.relayRoute?.deviceSecret)
        assertNull(upgraded.relayRoute?.pairId)
        assertNull(upgraded.relayRoute?.pairSecret)

        // Routes refresh omitting deviceSecret preserves saved per-device credentials when fingerprint & gatewayId match.
        val refreshPayload = JSONObject()
            .put("urls", JSONArray())
            .put("lanUrls", JSONArray())
            .put("fingerprint", samplePin)
            .put(
                "relays",
                JSONArray().put(
                    validRelayJson(
                        host = "relay2.example.com",
                        port = 8443,
                        deviceId = null,
                        deviceSecret = null,
                    ),
                ),
            )
            .put("routePolicy", parsed.routePolicy!!.json())
        val refreshed = readPhoneRoutes(refreshPayload, upgraded)
        assertEquals("relay2.example.com", refreshed.relays.single().host)
        assertEquals(8443, refreshed.relays.single().port)
        assertEquals(sampleDeviceId, refreshed.relays.single().deviceId)
        assertEquals(sampleDeviceSecret, refreshed.relays.single().deviceSecret)

        // PhoneRouteMemory persists and reloads "relay:<id>" safely on cellular.
        var disk: String? = null
        val memory = PhoneRouteMemory({ disk }, { disk = it })
        memory.remember(CELLULAR_NETWORK_KEY, phoneRouteKey(upgraded))
        assertEquals("relay:hk-1", PhoneRouteMemory({ disk }, { disk = it }).remembered(CELLULAR_NETWORK_KEY))

        // RELAY_ONLY strictly allows only RouteKind.RELAY on both Wi-Fi and cellular.
        assertTrue(PhoneRouteMode.RELAY_ONLY.allows(RouteKind.RELAY))
        assertFalse(PhoneRouteMode.RELAY_ONLY.allows(RouteKind.LAN))
        assertFalse(PhoneRouteMode.RELAY_ONLY.allows(RouteKind.TAILSCALE))
        assertFalse(PhoneRouteMode.RELAY_ONLY.allows(true))
        assertFalse(PhoneRouteMode.RELAY_ONLY.allows(false))

        val combined = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray().put("https://pc.example.ts.net:4546/").put("https://100.64.1.2:4546/"))
                .put("lanUrls", JSONArray().put("https://192.168.1.20:4547/"))
                .put("relays", JSONArray().put(validRelayJson()))
                .put("fingerprint", samplePin)
                .put(
                    "routePolicy",
                    JSONObject()
                        .put("revision", 4)
                        .put("lanEnabled", true)
                        .put("tailscaleEnabled", true)
                        .put("relayEnabled", true)
                        .put("preferred", "auto"),
                ),
            name = "Combined PC",
        ).copy(cookie = "codex_remote_session=abc")

        val relayOnlySession = combined.copy(routeMode = PhoneRouteMode.RELAY_ONLY)
        assertEquals(listOf("relay:hk-1"), phoneCandidates(relayOnlySession).map(::phoneRouteKey))
        val cellularRelayOnly = orderPhoneRoutes(
            phoneCandidates(relayOnlySession),
            remembered = null,
            preferredLan = null,
            avoid = null,
            onCellular = true,
        ) { true }
        assertEquals(listOf("relay:hk-1"), cellularRelayOnly.map(::phoneRouteKey))
        assertEquals("relay:hk-1", directRemoteRoute(cellularRelayOnly)?.let(::phoneRouteKey))

        val relayFirstOrder = orderPhoneRoutes(
            phoneCandidates(combined.copy(routeMode = PhoneRouteMode.RELAY_FIRST)),
            remembered = null,
            preferredLan = null,
            avoid = null,
            onCellular = false,
        ) { true }
        assertEquals("relay:hk-1", phoneRouteKey(relayFirstOrder.first()))
    }

    // --- 2. Full End-to-End Integration Tests against real `work/relay/server.py` ---

    @Test fun endToEndPairingHttpsWebSocketReconnectRevocationZeroFallbackAndPinEnforcement() {
        val relayServerScript = locateRelayServerScript()
        val tempDir = Files.createTempDirectory("ar-android-relay-test-").toFile()
        val gatewayCert = HeldCertificate.Builder()
            .commonName("AgentRelay Test Gateway")
            .addSubjectAlternativeName(RELAY_SYNTHETIC_HOST)
            .addSubjectAlternativeName("192.168.50.10")
            .build()
        val gatewayTls = HandshakeCertificates.Builder().heldCertificate(gatewayCert).build()
        val gatewayFingerprint = sha256Hex(gatewayCert.certificate.encoded)

        val pairCode = "A".repeat(32)
        val deviceId = "11223344556677889900aabbccddeeff"
        val deviceSecret = "DevSecret_0123456789abcdef0123456789abcdef0"
        val pairId = "ffeeddccbbaa00998877665544332211"
        val pairSecret = "PairSecret0123456789abcdef0123456789abcdef0"
        val sessionCookie = "codex_remote_session=relay_test_session_cookie_value"

        var relayProc: RelayServerProcess? = null
        var controlBridge: TestGatewayControlBridge? = null
        val lanHits = AtomicInteger(0)
        val rootClient = newGatewayHttpClient()
        val wsServerReceived = CopyOnWriteArrayList<String>()
        val wsServerOpened = AtomicReference(CountDownLatch(1))

        val innerGateway = MockWebServer()
        val liveLanServer = MockWebServer()

        try {
            // Start real Python `work/relay/server.py` on loopback port 0.
            relayProc = RelayServerProcess.start(relayServerScript, tempDir)

            // Start inner HTTPS/WebSocket mock gateway behind the relay.
            innerGateway.useHttps(gatewayTls.sslSocketFactory(), false)
            innerGateway.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    return when (request.path) {
                        "/health" -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                        "/api/app/pair" -> {
                            val reqJson = JSONObject(request.body.readUtf8())
                            if (reqJson.optString("code") != pairCode) {
                                return MockResponse().setResponseCode(410).setBody("""{"error":"invalid_code"}""")
                            }
                            // Provision permanent device grant and clear one-time pair ticket on the real relay server!
                            controlBridge!!.allowDevice(deviceId, deviceSecret)
                            controlBridge!!.clearPair(pairId)
                            val relayObj = JSONObject()
                                .put("id", "hk-test")
                                .put("name", "HK Test Relay")
                                .put("host", "127.0.0.1")
                                .put("port", relayProc!!.port)
                                .put("fingerprint", relayProc!!.fingerprint)
                                .put("gatewayId", relayProc!!.gatewayId)
                                .put("deviceId", deviceId)
                                .put("deviceSecret", deviceSecret)
                            val body = JSONObject().put("ok", true).put("relays", JSONArray().put(relayObj))
                            MockResponse()
                                .setResponseCode(200)
                                .addHeader("Content-Type", "application/json")
                                .addHeader(
                                    "Set-Cookie",
                                    "$sessionCookie; Path=/; HttpOnly; Secure; Max-Age=86400",
                                )
                                .setBody(body.toString())
                        }
                        "/api/auth/status" -> {
                            if (request.getHeader("Cookie") != sessionCookie) {
                                MockResponse().setResponseCode(401).setBody("""{"authenticated":false}""")
                            } else {
                                MockResponse().setResponseCode(200).setBody("""{"authenticated":true}""")
                            }
                        }
                        "/api/echo" -> {
                            if (request.getHeader("Cookie") != sessionCookie) {
                                MockResponse().setResponseCode(401)
                            } else {
                                MockResponse()
                                    .setResponseCode(200)
                                    .setBody("""{"echo":${JSONObject.quote(request.body.readUtf8())}}""")
                            }
                        }
                        "/ws" -> {
                            if (request.getHeader("Cookie") != sessionCookie) {
                                return MockResponse().setResponseCode(401)
                            }
                            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                                override fun onOpen(webSocket: WebSocket, response: Response) {
                                    wsServerOpened.get().countDown()
                                    webSocket.send("""{"type":"welcome","via":"relay"}""")
                                }

                                override fun onMessage(webSocket: WebSocket, text: String) {
                                    wsServerReceived.add(text)
                                    webSocket.send("""{"type":"ack","payload":${JSONObject.quote(text)}}""")
                                }

                                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                                    webSocket.close(code, reason)
                                }
                            })
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            innerGateway.start(InetAddress.getByName("127.0.0.1"), 0)

            // Start a SEPARATE live reachable LAN HTTPS server with the same gateway certificate.
            liveLanServer.useHttps(gatewayTls.sslSocketFactory(), false)
            liveLanServer.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    lanHits.incrementAndGet()
                    return MockResponse().setResponseCode(200).setBody("""{"authenticated":true,"via":"lan"}""")
                }
            }
            liveLanServer.start(InetAddress.getByName("127.0.0.1"), 0)

            // Connect the real gateway CONTROL + ACCEPT bridge to `work/relay/server.py`.
            controlBridge = TestGatewayControlBridge(
                relayHost = "127.0.0.1",
                relayPort = relayProc.port,
                relayFingerprint = relayProc.fingerprint,
                gatewayId = relayProc.gatewayId,
                gatewaySecret = relayProc.gatewaySecret,
                innerGatewayPort = innerGateway.port,
            )
            controlBridge.connectControl()
            controlBridge.setPair(pairId, pairSecret, 300)

            // Build a root client whose SocketFactory redirects the test LAN IP 192.168.50.10 -> 127.0.0.1
            // so liveLanServer is genuinely live and reachable over HTTPS for the zero-fallback test!
            val lanTestClient = rootClient.newBuilder().socketFactory(object : SocketFactory() {
                private val delegate = getDefault()
                private fun remap(host: String) = if (host == "192.168.50.10") "127.0.0.1" else host
                override fun createSocket(): Socket = object : Socket() {
                    override fun connect(endpoint: java.net.SocketAddress?, timeout: Int) {
                        val isa = endpoint as? InetSocketAddress
                        val target = if (isa != null && isa.hostString == "192.168.50.10") {
                            InetSocketAddress(InetAddress.getByName("127.0.0.1"), isa.port)
                        } else endpoint
                        super.connect(target, timeout)
                    }
                }
                override fun createSocket(host: String, port: Int): Socket = delegate.createSocket(remap(host), port)
                override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
                    delegate.createSocket(remap(host), port, localHost, localPort)
                override fun createSocket(host: InetAddress, port: Int): Socket =
                    delegate.createSocket(remap(host.hostAddress.orEmpty()), port)
                override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
                    delegate.createSocket(remap(address.hostAddress.orEmpty()), port, localAddress, localPort)
            }).build()
            val phoneNetwork = PhoneNetwork(lanTestClient)

            try {
                // =========================================================================
                // (a) Relay-only QR pairing -> upgrades to permanent device credential
                // =========================================================================
                val qrPayload = JSONObject()
                    .put("v", 1)
                    .put("name", "E2E Relay PC")
                    .put("code", pairCode)
                    .put("urls", JSONArray())
                    .put("lanUrls", JSONArray())
                    .put("fingerprint", gatewayFingerprint)
                    .put(
                        "relays",
                        JSONArray().put(
                            JSONObject()
                                .put("id", "hk-test")
                                .put("name", "HK Test Relay")
                                .put("host", "127.0.0.1")
                                .put("port", relayProc.port)
                                .put("fingerprint", relayProc.fingerprint)
                                .put("gatewayId", relayProc.gatewayId)
                                .put("pairId", pairId)
                                .put("pairSecret", pairSecret),
                        ),
                    )
                    .put(
                        "routePolicy",
                        JSONObject()
                            .put("revision", 1)
                            .put("lanEnabled", false)
                            .put("tailscaleEnabled", false)
                            .put("relayEnabled", true)
                            .put("preferred", "auto")
                            .put("preferredV2", "relay"),
                    )

                val parsedQr = readPhoneRoutes(qrPayload, name = "E2E Relay PC", allowLoopback = true)
                assertEquals(RELAY_SYNTHETIC_ORIGIN, parsedQr.origin)
                val pairCandidate = phoneCandidates(parsedQr).single()
                assertEquals(RouteKind.RELAY, pairCandidate.routeKind)

                // Health check over PAIR tunnel.
                val healthReq = Request.Builder()
                    .url(gatewayEndpoint(pairCandidate).newBuilder().addPathSegment("health").build())
                    .build()
                phoneNetwork.forRoute(pairCandidate, probe = true, pairing = true).newCall(healthReq).execute().use { resp ->
                    assertTrue(resp.isSuccessful)
                    assertTrue(JSONObject(resp.body!!.string()).getBoolean("ok"))
                }

                // Redeem one-time code over PAIR tunnel -> upgrades to permanent DEVICE credentials.
                val pairReq = Request.Builder()
                    .url(gatewayEndpoint(pairCandidate).newBuilder().addPathSegments("api/app/pair").build())
                    .post(JSONObject().put("code", pairCode).toString().toRequestBody("application/json".toMediaType()))
                    .build()
                val upgradedSession = phoneNetwork.forRoute(pairCandidate, pairing = true).newCall(pairReq).execute().use { resp ->
                    assertTrue(resp.isSuccessful)
                    val bodyText = resp.body!!.string()
                    val upgraded = applyRedeemedRelays(pairCandidate, bodyText, allowLoopback = true)
                    upgraded.copy(cookie = sessionCookie, issuedAt = System.currentTimeMillis())
                }
                assertEquals(deviceId, upgradedSession.relayRoute?.deviceId)
                assertEquals(deviceSecret, upgradedSession.relayRoute?.deviceSecret)
                assertNull(upgradedSession.relayRoute?.pairId)
                assertNull(upgradedSession.relayRoute?.pairSecret)

                // Verify dedicated relay ConnectionPool is attached and separate from root client's pool.
                val relayClient = phoneNetwork.forRoute(upgradedSession)
                assertSame(phoneNetwork.relayConnectionPool, relayClient.connectionPool)
                assertNotSame(lanTestClient.connectionPool, relayClient.connectionPool)

                // Reusing the cleared pair ticket MUST fail with RelayAuthException("unauthorized").
                phoneNetwork.evictPools()
                val pairReplayErr = assertThrows(RelayAuthException::class.java) {
                    phoneNetwork.forRoute(pairCandidate, pairing = true).newCall(healthReq).execute().close()
                }
                assertEquals("unauthorized", pairReplayErr.code)
                assertTrue(relayAuthUnauthorized(pairReplayErr))

                // =========================================================================
                // (b) Real HTTPS GET/POST + WebSocket bidirectional frames through PhoneNetwork
                // =========================================================================
                phoneNetwork.forRoute(upgradedSession).newCall(gatewayRequest(upgradedSession, "api/auth/status").build())
                    .execute().use { resp ->
                        assertEquals(200, resp.code)
                        assertTrue(JSONObject(resp.body!!.string()).getBoolean("authenticated"))
                    }
                assertTrue(
                    "Relay connection pool should keep idle connection warm",
                    phoneNetwork.relayConnectionPool.idleConnectionCount() >= 1,
                )

                val postBody = """{"hello":"double-tls-relay"}"""
                phoneNetwork.forRoute(upgradedSession).newCall(
                    gatewayRequest(upgradedSession, "api/echo")
                        .post(postBody.toRequestBody("application/json".toMediaType()))
                        .build(),
                ).execute().use { resp ->
                    assertEquals(200, resp.code)
                    assertEquals(postBody, JSONObject(resp.body!!.string()).getString("echo"))
                }

                // Bidirectional WebSocket frames over double TLS.
                val wsClientMessages = CopyOnWriteArrayList<String>()
                val wsOpenLatch = CountDownLatch(1)
                val wsAckLatch = CountDownLatch(2)
                val wsClosedLatch = CountDownLatch(1)
                val wsClient = phoneNetwork.forRoute(upgradedSession).newWebSocket(
                    gatewayRequest(upgradedSession, "ws").build(),
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            wsOpenLatch.countDown()
                            webSocket.send("ping-from-android-1")
                            webSocket.send("ping-from-android-2")
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            wsClientMessages.add(text)
                            if (text.contains(""""type":"ack"""")) wsAckLatch.countDown()
                        }

                        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                            wsClosedLatch.countDown()
                        }

                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                            wsClosedLatch.countDown()
                        }
                    },
                )
                assertTrue("WebSocket did not open over relay", wsOpenLatch.await(10, TimeUnit.SECONDS))
                assertTrue("WebSocket did not receive server acks", wsAckLatch.await(10, TimeUnit.SECONDS))
                assertTrue(wsClientMessages.any { it.contains("welcome") })
                assertTrue(wsServerReceived.contains("ping-from-android-1"))
                assertTrue(wsServerReceived.contains("ping-from-android-2"))
                wsClient.close(1000, "done")
                assertTrue(wsClosedLatch.await(5, TimeUnit.SECONDS))

                // =========================================================================
                // (d) Dynamic reconnect after socket drop & CONTROL takeover without re-pairing
                // =========================================================================
                controlBridge.dropActiveTunnels()
                controlBridge.reconnectControlAndSync(mapOf(deviceId to deviceSecret))
                phoneNetwork.evictPools()
                assertEquals(0, phoneNetwork.relayConnectionPool.idleConnectionCount())

                phoneNetwork.forRoute(upgradedSession).newCall(gatewayRequest(upgradedSession, "api/auth/status").build())
                    .execute().use { resp ->
                        assertEquals(200, resp.code)
                        assertTrue(JSONObject(resp.body!!.string()).getBoolean("authenticated"))
                    }

                // =========================================================================
                // (e) Immediate rejection on REVOKE_DEVICE and wrong outer/inner fingerprints
                // =========================================================================
                // 1) Wrong OUTER relay certificate fingerprint -> RelayPinMismatchException, 0 inner hits.
                val beforeBadOuter = innerGateway.requestCount
                val badOuterRelay = upgradedSession.relayRoute!!.copy(fingerprint = "0".repeat(64))
                val badOuterSession = upgradedSession.copy(relays = listOf(badOuterRelay), relayRoute = badOuterRelay)
                val outerPinErr = assertThrows(SSLHandshakeException::class.java) {
                    phoneNetwork.forRoute(badOuterSession).newCall(gatewayRequest(badOuterSession, "api/auth/status").build())
                        .execute().close()
                }
                assertTrue(generateSequence<Throwable>(outerPinErr) { it.cause }.any { it is RelayPinMismatchException })
                assertTrue(phonePinMismatch(outerPinErr))
                assertEquals(beforeBadOuter, innerGateway.requestCount)

                // 2) Wrong INNER gateway certificate fingerprint -> LanCertificateMismatch, 0 inner hits.
                val beforeBadInner = innerGateway.requestCount
                val badInnerSession = upgradedSession.copy(fingerprint = "0".repeat(64))
                val innerPinErr = assertThrows(SSLHandshakeException::class.java) {
                    phoneNetwork.forRoute(badInnerSession).newCall(gatewayRequest(badInnerSession, "api/auth/status").build())
                        .execute().close()
                }
                assertTrue(generateSequence<Throwable>(innerPinErr) { it.cause }.any { it is LanCertificateMismatch })
                assertTrue(phonePinMismatch(innerPinErr))
                assertEquals(beforeBadInner, innerGateway.requestCount)

                // 3) Active WebSocket dropped immediately upon REVOKE_DEVICE, and subsequent dial returns unauthorized.
                wsServerOpened.set(CountDownLatch(1))
                val revokeOpenLatch = CountDownLatch(1)
                val revokeDropLatch = CountDownLatch(1)
                val revokedWs = phoneNetwork.forRoute(upgradedSession).newWebSocket(
                    gatewayRequest(upgradedSession, "ws").build(),
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            revokeOpenLatch.countDown()
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            revokeDropLatch.countDown()
                        }

                        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                            revokeDropLatch.countDown()
                        }

                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                            revokeDropLatch.countDown()
                        }
                    },
                )
                assertTrue(revokeOpenLatch.await(10, TimeUnit.SECONDS))
                controlBridge.revokeDevice(deviceId)
                assertTrue("Active WebSocket was not terminated immediately on REVOKE_DEVICE", revokeDropLatch.await(5, TimeUnit.SECONDS))
                revokedWs.cancel()

                phoneNetwork.evictPools()
                val revokedErr = assertThrows(RelayAuthException::class.java) {
                    phoneNetwork.forRoute(upgradedSession).newCall(gatewayRequest(upgradedSession, "api/auth/status").build())
                        .execute().close()
                }
                assertEquals("unauthorized", revokedErr.code)
                assertTrue(relayAuthUnauthorized(revokedErr))

                // =========================================================================
                // (c) Strict ZERO silent fallback: live reachable LAN + RELAY_ONLY + relay stopped
                // =========================================================================
                val lanOrigin = "https://192.168.50.10:${liveLanServer.port}/"
                val dualSession = upgradedSession.copy(
                    lanUrls = listOf(lanOrigin),
                    routePolicy = ComputerRoutePolicy(
                        revision = 5,
                        lanEnabled = true,
                        tailscaleEnabled = false,
                        preferred = "auto",
                        relayEnabled = true,
                        preferredV2 = "relay",
                    ),
                )

                // First confirm liveLanServer IS genuinely reachable when LAN_ONLY is explicitly enabled!
                val lanCheckSession = dualSession.copy(
                    routeMode = PhoneRouteMode.LAN_ONLY,
                    lanRoute = lanOrigin,
                    relayRoute = null,
                )
                phoneNetwork.forRoute(lanCheckSession).newCall(gatewayRequest(lanCheckSession, "api/auth/status").build())
                    .execute().use { resp ->
                        assertEquals(200, resp.code)
                    }
                assertEquals(1, lanHits.get())

                // Now switch to RELAY_ONLY and STOP the relay server!
                controlBridge.close()
                controlBridge = null
                relayProc.close()
                relayProc = null
                phoneNetwork.evictPools()

                val strictRelayOnly = dualSession.copy(routeMode = PhoneRouteMode.RELAY_ONLY)
                val lanCandidateUnderRelayOnly = strictRelayOnly.copy(lanRoute = lanOrigin, relayRoute = null)
                assertThrows(IOException::class.java) { phoneNetwork.forRoute(lanCandidateUnderRelayOnly) }

                val discoverCalls = AtomicInteger(0)
                val pool = Executors.newFixedThreadPool(2)
                try {
                    val candidates = orderPhoneRoutes(
                        phoneCandidates(strictRelayOnly),
                        remembered = lanOrigin,
                        preferredLan = lanOrigin,
                        avoid = null,
                        onCellular = false,
                    ) { true }
                    assertTrue(candidates.all { it.routeKind == RouteKind.RELAY })
                    assertThrows(IOException::class.java) {
                        selectPairedRoute(
                            ordered = candidates + lanCandidateUnderRelayOnly,
                            executor = pool,
                            nearby = { true },
                            discover = {
                                discoverCalls.incrementAndGet()
                                listOf(lanCandidateUnderRelayOnly)
                            },
                            check = { candidate, probe ->
                                val req = gatewayRequest(candidate, "api/auth/status").build()
                                probe.newCall(phoneNetwork.forRoute(candidate, probe = true), req).execute().use { it.isSuccessful }
                            },
                        )
                    }
                } finally {
                    pool.shutdownNow()
                }
                assertEquals("Discovery must never run in RELAY_ONLY", 0, discoverCalls.get())
                assertEquals("Live reachable LAN server must receive 0 requests after relay stopped", 1, lanHits.get())
            } finally {
                phoneNetwork.close()
            }
        } finally {
            runCatching { controlBridge?.close() }
            runCatching { relayProc?.close() }
            runCatching { innerGateway.shutdown() }
            runCatching { liveLanServer.shutdown() }
            rootClient.dispatcher.executorService.shutdownNow()
            rootClient.connectionPool.evictAll()
            tempDir.deleteRecursively()
        }
    }

    // --- 3. 0.8.2 Regressions: Route Race, Identity/KnownRelays, Dual-Stack, Host Guard, SSLContext Cache, ALPN ---

    @Test fun multiRelayRaceFallsBackOnUnauthorizedAndPreservesPendingCommitWinner() {
        val pool = Executors.newFixedThreadPool(4)
        try {
            // 1) node0 unauthorized -> falls back to node1 and succeeds.
            val node0 = "relay:node0"
            val node1 = "relay:node1"
            val winner = racePhoneRoutes(
                candidates = listOf(node0, node1),
                executor = pool,
                isLan = { false },
                probe = { route, _ ->
                    if (route == node0) throw RelayAuthException("unauthorized")
                    true
                },
                staggerMs = 20L,
            )
            assertEquals(node1, winner)

            // 2) Accepted-before-commit winner (waiting in stagger window for preferred candidate)
            // survives a competing candidate throwing RelayAuthException("unauthorized").
            val preferredDone = CountDownLatch(1)
            val secondaryAccepted = CountDownLatch(1)
            val pendingWinner = racePhoneRoutes(
                candidates = listOf("preferred-relay", "backup-relay"),
                executor = pool,
                isLan = { it == "preferred-relay" },
                probe = { route, _ ->
                    if (route == "preferred-relay") {
                        assertTrue(secondaryAccepted.await(3, TimeUnit.SECONDS))
                        preferredDone.countDown()
                        throw RelayAuthException("unauthorized")
                    }
                    true
                },
                onProbeFinished = { route, ok, _, _ ->
                    if (route == "backup-relay" && ok == true) {
                        secondaryAccepted.countDown()
                        assertTrue(preferredDone.await(3, TimeUnit.SECONDS))
                    }
                },
                staggerMs = 250L,
                startFirstPairTogether = true,
            )
            assertEquals("backup-relay", pendingWinner)

            // 3) When ALL candidates finish without success and none returned false (HTTP 401),
            // relayAuthUnauthorized is surfaced ahead of generic IO errors.
            val allFailedErr = assertThrows(RelayAuthException::class.java) {
                racePhoneRoutes(
                    candidates = listOf(node0, node1),
                    executor = pool,
                    isLan = { false },
                    probe = { route, _ ->
                        if (route == node0) throw RelayAuthException("unauthorized")
                        throw SocketTimeoutException("node1 timeout")
                    },
                    staggerMs = 0L,
                )
            }
            assertEquals("unauthorized", allFailedErr.code)

            // 4) pinGate STILL immediately aborts the whole race on certificate mismatch!
            val pinErr = assertThrows(IOException::class.java) {
                racePhoneRoutes(
                    candidates = listOf(node0, node1),
                    executor = pool,
                    isLan = { it == node0 },
                    probe = { route, attempt ->
                        if (route == node0) {
                            val mismatch = IOException(RelayPinMismatchException())
                            attempt.reportPinFailure(mismatch)
                            throw mismatch
                        }
                        Thread.sleep(60)
                        true
                    },
                    staggerMs = 0L,
                )
            }
            assertTrue(phonePinMismatch(pinErr))
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun relayOnlyNeverFallsBackToLanOrTailscaleEvenOnRelayUnauthorized() {
        val relay0 = RelayEndpoint.fromJson(validRelayJson(id = "r0", host = "r0.example.com"))
        val session = GatewaySession(
            name = "Multi-Route PC",
            origin = "https://pc.example.ts.net:4546/",
            cookie = "codex_remote_session=keep",
            issuedAt = 1L,
            tailnetOrigin = "https://pc.example.ts.net:4546/",
            lanUrls = listOf("https://192.168.1.25:4547/"),
            fingerprint = samplePin,
            routeMode = PhoneRouteMode.RELAY_ONLY,
            routePolicy = ComputerRoutePolicy(
                revision = 5,
                lanEnabled = true,
                tailscaleEnabled = true,
                relayEnabled = true,
                preferred = "auto",
                preferredV2 = "relay",
            ),
            relays = listOf(relay0),
            relayRoute = relay0,
        )
        val lanCandidate = session.copy(lanRoute = "https://192.168.1.25:4547/", relayRoute = null)
        val tailCandidate = session.copy(lanRoute = null, relayRoute = null)
        val probedKinds = CopyOnWriteArrayList<RouteKind>()
        val discoverCalls = AtomicInteger(0)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val err = assertThrows(RelayAuthException::class.java) {
                selectPairedRoute(
                    ordered = listOf(session, lanCandidate, tailCandidate),
                    executor = pool,
                    nearby = { true },
                    discover = {
                        discoverCalls.incrementAndGet()
                        listOf(lanCandidate)
                    },
                    check = { candidate, _ ->
                        probedKinds.add(candidate.routeKind)
                        if (candidate.routeKind == RouteKind.RELAY) {
                            throw RelayAuthException("unauthorized")
                        }
                        true
                    },
                )
            }
            assertEquals("unauthorized", err.code)
            assertEquals(listOf(RouteKind.RELAY), probedKinds.toList())
            assertEquals(0, discoverCalls.get())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun emptyRelaysRefreshKeepsHttpsPairingAndSeparatesDisabledFromDeletedNodes() {
        val nodeA = validRelayJson(id = "node-a", host = "a.example.com", deviceId = sampleDeviceId, deviceSecret = sampleDeviceSecret)
        val nodeB = validRelayJson(
            id = "node-b",
            host = "b.example.com",
            deviceId = "2".repeat(32),
            deviceSecret = "B".repeat(43),
        )
        val policyOn = JSONObject()
            .put("revision", 10)
            .put("lanEnabled", false)
            .put("tailscaleEnabled", false)
            .put("relayEnabled", true)
            .put("preferred", "auto")
            .put("preferredV2", "relay")

        val initial = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("fingerprint", samplePin)
                .put("relays", JSONArray().put(nodeA).put(nodeB))
                .put("routePolicy", policyOn),
            name = "Relay-Only PC",
        ).copy(cookie = "codex_remote_session=keep-me")
        assertEquals(RELAY_SYNTHETIC_ORIGIN, initial.origin)
        assertEquals(listOf("node-a", "node-b"), initial.relays.map { it.id })

        // 1) PC disables node-a and DELETES node-b -> relays=[], disabledRelayIds=["node-a"].
        // Must NOT throw PairingUpgradeRequired; cookie & fingerprint stay intact; node-b is purged!
        val afterDisableAndDelete = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("fingerprint", samplePin)
                .put("relays", JSONArray())
                .put("disabledRelayIds", JSONArray().put("node-a"))
                .put("routePolicy", policyOn),
            saved = initial,
        )
        requireSecurePhoneSession(afterDisableAndDelete)
        assertEquals("codex_remote_session=keep-me", afterDisableAndDelete.cookie)
        assertEquals(samplePin, afterDisableAndDelete.fingerprint)
        assertTrue(afterDisableAndDelete.relays.isEmpty())
        assertTrue(phoneCandidates(afterDisableAndDelete).isEmpty())
        assertEquals(listOf("node-a"), afterDisableAndDelete.knownRelays.map { it.id })
        assertEquals(sampleDeviceSecret, afterDisableAndDelete.knownRelays.single().deviceSecret)

        // policyRefreshCandidates includes temporarily disabled node-a (and respects routeMode).
        val refreshCandidates = policyRefreshCandidates(afterDisableAndDelete)
        assertEquals(listOf("relay:node-a"), refreshCandidates.map(::phoneRouteKey))
        assertTrue(policyRefreshCandidates(afterDisableAndDelete.copy(routeMode = PhoneRouteMode.LAN_ONLY)).isEmpty())
        assertTrue(policyRefreshCandidates(afterDisableAndDelete.copy(routeMode = PhoneRouteMode.TAILSCALE_ONLY)).isEmpty())

        // 2) PC re-enables node-a (omitting deviceSecret in /api/app/routes) -> credentials merge back from knownRelays!
        val reenabled = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("fingerprint", samplePin)
                .put("relays", JSONArray().put(validRelayJson(id = "node-a", host = "a.example.com", deviceId = null, deviceSecret = null)))
                .put("disabledRelayIds", JSONArray())
                .put("routePolicy", policyOn),
            saved = afterDisableAndDelete,
        )
        assertEquals(listOf("node-a"), reenabled.relays.map { it.id })
        assertEquals(sampleDeviceId, reenabled.relays.single().deviceId)
        assertEquals(sampleDeviceSecret, reenabled.relays.single().deviceSecret)
        assertTrue(reenabled.knownRelays.isEmpty())
        // Active relays are never duplicated in policyRefreshCandidates.
        assertTrue(policyRefreshCandidates(reenabled.copy(knownRelays = reenabled.relays)).isEmpty())

        // 3) Deleting the last node (disabledRelayIds=[]) yields empty relays & empty knownRelays, still valid HTTPS pairing!
        val allDeleted = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("fingerprint", samplePin)
                .put("relays", JSONArray())
                .put("disabledRelayIds", JSONArray())
                .put("routePolicy", policyOn),
            saved = reenabled,
        )
        requireSecurePhoneSession(allDeleted)
        assertTrue(allDeleted.relays.isEmpty())
        assertTrue(allDeleted.knownRelays.isEmpty())
        assertTrue(phoneCandidates(allDeleted).isEmpty())

        // 4) Legacy 0.8.1 gateway (disabledRelayIds absent) returning relays=[] keeps prior relays in knownRelays only.
        val legacyEmpty = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("fingerprint", samplePin)
                .put("relays", JSONArray())
                .put("routePolicy", policyOn),
            saved = reenabled,
        )
        requireSecurePhoneSession(legacyEmpty)
        assertTrue(legacyEmpty.relays.isEmpty())
        assertTrue(phoneCandidates(legacyEmpty).isEmpty())
        assertEquals(listOf("node-a"), legacyEmpty.knownRelays.map { it.id })

        // 5) Global relayEnabled=false with relays=[] retains saved.relays and saved.knownRelays (unselectable in phoneCandidates).
        val globalOff = readPhoneRoutes(
            JSONObject()
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("fingerprint", samplePin)
                .put("relays", JSONArray())
                .put("disabledRelayIds", JSONArray())
                .put("routePolicy", JSONObject(policyOn.toString()).put("relayEnabled", false)),
            saved = reenabled.copy(knownRelays = listOf(RelayEndpoint.fromJson(nodeB))),
        )
        assertEquals(listOf("node-a"), globalOff.relays.map { it.id })
        assertEquals(listOf("node-b"), globalOff.knownRelays.map { it.id })
        assertTrue(phoneCandidates(globalOff).isEmpty())
        assertEquals(listOf("relay:node-a", "relay:node-b"), policyRefreshCandidates(globalOff).map(::phoneRouteKey))

        // Invalid fingerprint or non-HTTPS origin still throws PairingUpgradeRequired.
        assertThrows(PairingUpgradeRequired::class.java) {
            requireSecurePhoneSession(allDeleted.copy(fingerprint = "not-a-pin"))
        }
        assertThrows(PairingUpgradeRequired::class.java) {
            requireSecurePhoneSession(allDeleted.copy(origin = "http://agentrelay.local/"))
        }
    }

    @Test fun postDnsRejectsLoopbackAndDisallowedAddressesUnderProductionDefault() {
        val relay = RelayEndpoint.fromJson(validRelayJson(host = "relay.example.com", port = 443))
        for (rebound in listOf("127.0.0.1", "::1", "169.254.4.3", "fe80::1", "0.0.0.0", "224.0.0.1")) {
            val dns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = listOf(InetAddress.getByName(rebound))
            }
            val socket = RelayTunnelSocket(relay, dns = dns) // default allowLoopback = false
            val err = assertThrows("Expected post-DNS rejection for $rebound", IOException::class.java) {
                socket.connect(null, 2_000)
            }
            assertTrue(err.message.orEmpty().contains("disallowed", ignoreCase = true))
            socket.close()
        }
        // IPv4-mapped IPv6 bytes: JDK normalizes ::ffff:x.x.x.x to Inet4Address; loopback & link-local remain blocked.
        val mappedLoopbackV6Bytes = byteArrayOf(
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0xff.toByte(), 0xff.toByte(),
            127, 0, 0, 1,
        )
        val mappedLinkLocalV6Bytes = byteArrayOf(
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0xff.toByte(), 0xff.toByte(),
            169.toByte(), 254.toByte(), 4, 3,
        )
        assertFalse(isAllowedResolvedRelayAddress(InetAddress.getByAddress("mapped-lo", mappedLoopbackV6Bytes), allowLoopback = false))
        assertFalse(isAllowedResolvedRelayAddress(InetAddress.getByAddress("mapped-ll", mappedLinkLocalV6Bytes), allowLoopback = true))
        assertFalse(isAllowedResolvedRelayAddress(InetAddress.getByName("127.0.0.1"), allowLoopback = false))
        assertTrue(isAllowedResolvedRelayAddress(InetAddress.getByName("127.0.0.1"), allowLoopback = true))
        assertFalse(isAllowedResolvedRelayAddress(InetAddress.getByName("::1"), allowLoopback = false))
        assertTrue(isAllowedResolvedRelayAddress(InetAddress.getByName("::1"), allowLoopback = true))
    }

    @Test fun dualStackBlackholeTimesOutWithinCapAndFallsBackInsideEighteenSecondBudget() {
        // Verify IPv6/IPv4 interleaving.
        val v6a = InetAddress.getByName("2001:db8::1")
        val v6b = InetAddress.getByName("2001:db8::2")
        val v4a = InetAddress.getByName("203.0.113.1")
        assertEquals(listOf(v6a, v4a, v6b), interleaveRelayAddresses(listOf(v6a, v6b, v4a)))
        assertEquals(listOf(v4a, v6a, v6b), interleaveRelayAddresses(listOf(v4a, v6a, v6b)))

        val cert = HeldCertificate.Builder().commonName("Relay Mock").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val fp = sha256Hex(cert.certificate.encoded)
        val server = startMinimalAr1RelayServer(tls, fp, negotiatedAlpn = RELAY_ALPN)
        try {
            val relay = RelayEndpoint(
                id = "dual-1",
                name = "Dual Stack Relay",
                host = "dual.example.com",
                port = server.port,
                fingerprint = fp,
                gatewayId = sampleGatewayId,
                deviceId = sampleDeviceId,
                deviceSecret = sampleDeviceSecret,
                allowLoopback = true,
            )
            val attemptedTargets = CopyOnWriteArrayList<Pair<String, Int>>()
            val firstAddressElapsedMs = AtomicLong(0L)
            val dns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = listOf(
                    InetAddress.getByName("2001:db8::dead"),
                    InetAddress.getByName("127.0.0.1"),
                )
            }
            val blackholeAwareFactory: () -> Socket = {
                object : Socket() {
                    override fun connect(endpoint: SocketAddress?, timeout: Int) {
                        val isa = endpoint as InetSocketAddress
                        val hostAddr = isa.address.hostAddress.orEmpty()
                        attemptedTargets.add(hostAddr to timeout)
                        if (isa.address.address.size == 16) {
                            val start = System.nanoTime()
                            Thread.sleep(timeout.toLong())
                            firstAddressElapsedMs.set(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start))
                            throw SocketTimeoutException("Simulated IPv6 blackhole")
                        }
                        super.connect(endpoint, timeout)
                    }
                }
            }

            val totalStart = System.nanoTime()
            val tunnel = RelayTunnelSocket(
                relay = relay,
                pairing = false,
                dns = dns,
                allowLoopback = true,
                tcpSocketFactory = blackholeAwareFactory,
            )
            try {
                tunnel.connect(null, 18_000)
                val totalElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - totalStart)
                assertEquals(2, attemptedTargets.size)
                assertEquals(5_000, attemptedTargets[0].second)
                assertTrue(
                    "First blackhole attempt took ${firstAddressElapsedMs.get()}ms (expected <= 5500ms)",
                    firstAddressElapsedMs.get() <= 5_500L,
                )
                assertEquals("127.0.0.1", attemptedTargets[1].first)
                assertTrue("Total fallback took ${totalElapsedMs}ms (expected < 18000ms)", totalElapsedMs < 18_000L)
                // Stream is usable after AR1 OK STREAM.
                tunnel.outputStream.write("ping\n".toByteArray(Charsets.US_ASCII))
                tunnel.outputStream.flush()
                val pong = ByteArray(5)
                assertEquals(5, tunnel.inputStream.read(pong))
                assertEquals("pong\n", pong.toString(Charsets.US_ASCII))
                // Wait for peer's close_notify (EOF) before exercising half-close methods safely.
                assertEquals(-1, tunnel.inputStream.read())
                tunnel.shutdownOutput()
                tunnel.shutdownInput()
            } finally {
                tunnel.close()
            }
        } finally {
            server.close()
        }
    }

    @Test fun outerSslContextIsCachedByFingerprintWithBoundedLru() {
        RelayTunnelSocket.clearOuterSslContextCacheForTest()
        val fp1 = "1".repeat(64)
        val fp2 = "2".repeat(64)
        val ctx1a = RelayTunnelSocket.pinnedOuterSslContext(fp1)
        val ctx1b = RelayTunnelSocket.pinnedOuterSslContext(fp1)
        val ctx2 = RelayTunnelSocket.pinnedOuterSslContext(fp2)
        assertSame(ctx1a, ctx1b)
        assertNotSame(ctx1a, ctx2)

        // Fill cache beyond 16 entries so fp1 is evicted while most recent stays cached.
        var lastFp = ""
        var lastCtx: SSLContext? = null
        for (i in 3..18) {
            lastFp = "%064x".format(i)
            lastCtx = RelayTunnelSocket.pinnedOuterSslContext(lastFp)
        }
        assertSame(lastCtx, RelayTunnelSocket.pinnedOuterSslContext(lastFp))
        assertNotSame(ctx1a, RelayTunnelSocket.pinnedOuterSslContext(fp1))
    }

    @Test fun alpnThreeStateAllowsEmptyAcceptsRelayAndRejectsMismatch() {
        // Pure 3-state check.
        verifyRelayNegotiatedAlpn(null)
        verifyRelayNegotiatedAlpn("")
        verifyRelayNegotiatedAlpn(RELAY_ALPN)
        val unitH2 = assertThrows(IOException::class.java) { verifyRelayNegotiatedAlpn("h2") }
        assertTrue(unitH2.message.orEmpty().contains("Unexpected relay ALPN: h2"))
        val unitHttp1 = assertThrows(IOException::class.java) { verifyRelayNegotiatedAlpn("http/1.1") }
        assertTrue(unitHttp1.message.orEmpty().contains("Unexpected relay ALPN: http/1.1"))

        val cert = HeldCertificate.Builder().commonName("ALPN Relay Test").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val fp = sha256Hex(cert.certificate.encoded)

        fun dialWithServerAlpn(serverAlpn: String?) {
            val server = startMinimalAr1RelayServer(tls, fp, negotiatedAlpn = serverAlpn)
            try {
                val relay = RelayEndpoint(
                    id = "alpn-1",
                    name = "ALPN Relay",
                    host = "127.0.0.1",
                    port = server.port,
                    fingerprint = fp,
                    gatewayId = sampleGatewayId,
                    deviceId = sampleDeviceId,
                    deviceSecret = sampleDeviceSecret,
                    allowLoopback = true,
                )
                val socket = RelayTunnelSocket(relay, allowLoopback = true)
                try {
                    socket.connect(null, 5_000)
                } finally {
                    socket.close()
                }
            } finally {
                server.close()
            }
        }

        // 1) Matching ALPN succeeds.
        dialWithServerAlpn(RELAY_ALPN)
        // 2) No ALPN (empty) succeeds when pin + HMAC match.
        dialWithServerAlpn("")
        // 3) Unexpected ALPN ("h2") is rejected (either during TLS handshake or by verifyRelayNegotiatedAlpn).
        val mismatchErr = assertThrows(IOException::class.java) { dialWithServerAlpn("h2") }
        assertTrue(
            "Expected ALPN rejection, got ${mismatchErr.javaClass.simpleName}: ${mismatchErr.message}",
            mismatchErr is SSLHandshakeException || mismatchErr.message.orEmpty().contains("Unexpected relay ALPN"),
        )
    }

    @Test fun relayStaleWritePoolThresholdAndAuthBackgroundBackoffAreBounded() {
        assertEquals(45_000L, writeStalePoolMs(RouteKind.RELAY))
        assertEquals(12_000L, writeStalePoolMs(RouteKind.LAN))
        assertEquals(12_000L, writeStalePoolMs(RouteKind.TAILSCALE))
        assertFalse(shouldEvictStaleWritePool(readOnly = false, lastHttpSuccessAt = 1_000L, now = 46_000L, stalePoolMs = RELAY_WRITE_STALE_POOL_MS))
        assertTrue(shouldEvictStaleWritePool(readOnly = false, lastHttpSuccessAt = 1_000L, now = 46_001L, stalePoolMs = RELAY_WRITE_STALE_POOL_MS))

        var backoff = 1_000L
        val progression = mutableListOf<Long>()
        repeat(6) {
            backoff = nextRelayAuthBackgroundBackoff(backoff)
            progression.add(backoff)
        }
        assertEquals(listOf(5_000L, 10_000L, 20_000L, 40_000L, 60_000L, 60_000L), progression)
    }

    @Test fun closingRelayTunnelDuringStalledHandshakeCancelsRawTcpImmediately() {
        java.net.ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { silentServer ->
            val accepted = CountDownLatch(1)
            val peerRef = AtomicReference<Socket?>()
            val acceptor = Thread({
                runCatching {
                    val peer = silentServer.accept()
                    peerRef.set(peer)
                    accepted.countDown()
                    // Intentionally never send TLS ServerHello so startHandshake blocks.
                    Thread.sleep(5_000)
                }
            }, "SilentRelayAcceptor").apply { isDaemon = true; start() }

            val relay = RelayEndpoint(
                id = "cancel-1",
                name = "Stalled Relay",
                host = "127.0.0.1",
                port = silentServer.localPort,
                fingerprint = sampleRelayPin,
                gatewayId = sampleGatewayId,
                deviceId = sampleDeviceId,
                deviceSecret = sampleDeviceSecret,
                allowLoopback = true,
            )
            val tunnel = RelayTunnelSocket(relay, allowLoopback = true)
            val closer = Thread({
                if (accepted.await(3, TimeUnit.SECONDS)) {
                    Thread.sleep(150)
                    tunnel.close()
                }
            }, "TunnelCloser").apply { isDaemon = true; start() }

            val startNs = System.nanoTime()
            try {
                assertThrows(IOException::class.java) { tunnel.connect(null, 5_000) }
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs)
                assertTrue(
                    "Handshake cancellation via rawTcp.close() took ${elapsedMs}ms (expected < 2000ms)",
                    elapsedMs < 2_000L,
                )
                assertTrue(tunnel.isClosed)
            } finally {
                tunnel.close()
                runCatching { peerRef.get()?.close() }
                closer.join(1_000)
                acceptor.interrupt()
                acceptor.join(1_000)
            }
        }
    }

    private class MinimalAr1RelayServer(
        private val serverSocket: SSLServerSocket,
        private val worker: Thread,
    ) : AutoCloseable {
        val port: Int = serverSocket.localPort
        override fun close() {
            runCatching { serverSocket.close() }
            worker.interrupt()
            worker.join(2_000)
        }
    }

    private fun startMinimalAr1RelayServer(
        tls: HandshakeCertificates,
        fingerprint: String,
        negotiatedAlpn: String?,
    ): MinimalAr1RelayServer {
        val serverSocket = tls.sslContext().serverSocketFactory
            .createServerSocket(0, 16, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        val worker = Thread({
            while (!serverSocket.isClosed) {
                val client = try {
                    serverSocket.accept() as SSLSocket
                } catch (_: IOException) {
                    break
                }
                Thread({
                    runCatching {
                        client.soTimeout = 5_000
                        if (negotiatedAlpn != null) {
                            client.setHandshakeApplicationProtocolSelector { _, _ -> negotiatedAlpn }
                        }
                        client.startHandshake()
                        val out = client.outputStream
                        val input = client.inputStream
                        val nonce = "9".repeat(64)
                        out.write("AR1 NONCE $nonce\n".toByteArray(Charsets.US_ASCII))
                        out.flush()
                        val lineOut = ByteArrayOutputStream()
                        while (true) {
                            val b = input.read()
                            if (b < 0 || b == '\n'.code) break
                            lineOut.write(b)
                        }
                        val parts = lineOut.toByteArray().toString(Charsets.US_ASCII).split(' ')
                        val expectedMac = computeRelayMacHex(
                            derivedKey = deriveRelayKey(sampleDeviceSecret),
                            role = "DEVICE",
                            gatewayId = sampleGatewayId,
                            subjectId = sampleDeviceId,
                            nonce64hex = nonce,
                            relayFingerprint = fingerprint,
                        )
                        if (parts.size == 5 && parts[0] == "AR1" && parts[1] == "DEVICE" && parts[4] == expectedMac) {
                            out.write("AR1 OK STREAM\n".toByteArray(Charsets.US_ASCII))
                            out.flush()
                            val payload = ByteArray(5)
                            if (input.read(payload) == 5 && payload.toString(Charsets.US_ASCII) == "ping\n") {
                                out.write("pong\n".toByteArray(Charsets.US_ASCII))
                                out.flush()
                            }
                        } else {
                            out.write("AR1 ERR unauthorized\n".toByteArray(Charsets.US_ASCII))
                            out.flush()
                        }
                    }
                    runCatching { client.close() }
                }, "MinimalAr1Client").apply { isDaemon = true; start() }
            }
        }, "MinimalAr1Server").apply { isDaemon = true; start() }
        return MinimalAr1RelayServer(serverSocket, worker)
    }

    // --- Test Harness Helpers ---

    private fun locateRelayServerScript(): File {
        System.getProperty("agentrelay.relay.server")?.takeIf { it.isNotBlank() }?.let { prop ->
            val f = File(prop)
            if (f.isFile) return f
        }
        System.getenv("AGENTRELAY_RELAY_SERVER")?.takeIf { it.isNotBlank() }?.let { env ->
            val f = File(env)
            if (f.isFile) return f
        }
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (dir != null) {
            val direct = File(dir, "relay/server.py")
            if (direct.isFile) return direct
            val underWork = File(dir, "work/relay/server.py")
            if (underWork.isFile) return underWork
            dir = dir.parentFile
        }
        throw IllegalStateException("Could not locate work/relay/server.py from ${System.getProperty("user.dir")}")
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private class RelayServerProcess(
        private val process: Process,
        val port: Int,
        val fingerprint: String,
        val gatewayId: String,
        val gatewaySecret: String,
    ) : AutoCloseable {
        override fun close() {
            process.destroy()
            if (!process.waitFor(3, TimeUnit.SECONDS)) {
                process.destroyForcibly()
                process.waitFor(3, TimeUnit.SECONDS)
            }
        }

        companion object {
            fun start(script: File, workDir: File): RelayServerProcess {
                val configDir = File(workDir, "relay-cfg")
                val enrollFile = File(workDir, "enrollment.json")
                val python = System.getenv("AGENTRELAY_PYTHON")?.takeIf { it.isNotBlank() } ?: "python"

                val initProc = ProcessBuilder(
                    python,
                    script.absolutePath,
                    "--init-config",
                    configDir.absolutePath,
                    "--bind",
                    "127.0.0.1",
                    "--port",
                    "0",
                    "--out-enrollment",
                    enrollFile.absolutePath,
                ).redirectErrorStream(true).start()
                val initOutput = initProc.inputStream.bufferedReader().readText()
                assertTrue("server.py --init-config timed out", initProc.waitFor(15, TimeUnit.SECONDS))
                assertEquals("server.py --init-config failed: $initOutput", 0, initProc.exitValue())

                val enrollment = JSONObject(enrollFile.readText(Charsets.UTF_8))
                val gatewayId = enrollment.getString("gatewayId")
                val gatewaySecret = enrollment.getString("gatewaySecret")

                val runProc = ProcessBuilder(
                    python,
                    "-u",
                    script.absolutePath,
                    "--config",
                    File(configDir, "config.json").absolutePath,
                    "--bind",
                    "127.0.0.1",
                    "--port",
                    "0",
                ).redirectErrorStream(true).start()

                val reader = BufferedReader(InputStreamReader(runProc.inputStream, Charsets.UTF_8))
                var listenLine: String? = null
                val deadline = System.currentTimeMillis() + 15_000L
                val logs = StringBuilder()
                while (System.currentTimeMillis() < deadline) {
                    val line = reader.readLine() ?: break
                    logs.appendLine(line)
                    if (line.startsWith("LISTEN ")) {
                        listenLine = line
                        break
                    }
                }
                if (listenLine == null) {
                    runProc.destroyForcibly()
                    throw IllegalStateException("server.py did not print LISTEN line. Output:\n$logs")
                }
                // Drain remaining stdout asynchronously so the process never blocks on stdout pipe.
                Thread({
                    runCatching {
                        while (reader.readLine() != null) {
                            // discard
                        }
                    }
                }, "RelayServer-StdoutDrain").apply { isDaemon = true; start() }

                val parts = listenLine.trim().split(' ')
                assertEquals("Unexpected LISTEN line: $listenLine", 4, parts.size)
                return RelayServerProcess(
                    process = runProc,
                    port = parts[2].toInt(),
                    fingerprint = parts[3],
                    gatewayId = gatewayId,
                    gatewaySecret = gatewaySecret,
                )
            }
        }
    }

    private class TestGatewayControlBridge(
        private val relayHost: String,
        private val relayPort: Int,
        private val relayFingerprint: String,
        private val gatewayId: String,
        private val gatewaySecret: String,
        private val innerGatewayPort: Int,
    ) : AutoCloseable {
        private val executor = Executors.newCachedThreadPool { r ->
            Thread(r, "TestGatewayBridge").apply { isDaemon = true }
        }
        private val derivedGatewayKey = deriveRelayKey(gatewaySecret)
        private val activeSockets = CopyOnWriteArrayList<Socket>()
        private val cmdLock = Any()
        @Volatile private var closed = false
        @Volatile private var controlSocket: SSLSocket? = null
        @Volatile private var ackLatch: CountDownLatch? = null

        fun connectControl() {
            val ssl = dialOuterTls()
            val input = ssl.inputStream
            val output = ssl.outputStream
            val banner = readLineUnbuffered(input)
            val nonce = banner.removePrefix("AR1 NONCE ").trim()
            val mac = computeRelayMacHex(derivedGatewayKey, "CONTROL", gatewayId, "control", nonce, relayFingerprint)
            output.write("AR1 CONTROL $gatewayId control $mac\n".toByteArray(Charsets.US_ASCII))
            output.flush()
            val ok = readLineUnbuffered(input)
            assertEquals("AR1 OK CONTROL", ok)
            ssl.soTimeout = 0

            val previous = controlSocket
            controlSocket = ssl
            runCatching { previous?.close() }

            executor.execute {
                try {
                    while (!closed && controlSocket === ssl) {
                        val line = readLineUnbuffered(input)
                        when {
                            line == "ACK" -> ackLatch?.countDown()
                            line.startsWith("OPEN ") -> {
                                val parts = line.split(' ')
                                if (parts.size >= 4) {
                                    val streamId = parts[1]
                                    executor.execute { acceptAndPipe(streamId) }
                                }
                            }
                        }
                    }
                } catch (_: IOException) {
                    // Closed or replaced during reconnect test.
                }
            }
        }

        fun reconnectControlAndSync(devices: Map<String, String>) {
            connectControl()
            val sb = StringBuilder("SYNC_DEVICES ${devices.size}\n")
            for ((devId, rawSecret) in devices) {
                val derivedHex = deriveRelayKey(rawSecret).joinToString("") { "%02x".format(it.toInt() and 0xff) }
                sb.append("DEV $devId $derivedHex\n")
            }
            sb.append("END_SYNC\n")
            sendControlAndAwaitAck(sb.toString())
        }

        fun setPair(pairId: String, pairSecret: String, ttlSec: Int) {
            val derivedHex = deriveRelayKey(pairSecret).joinToString("") { "%02x".format(it.toInt() and 0xff) }
            sendControlAndAwaitAck("SET_PAIR $pairId $derivedHex $ttlSec\n")
        }

        fun clearPair(pairId: String) {
            sendControlAndAwaitAck("CLEAR_PAIR $pairId\n")
        }

        fun allowDevice(deviceId: String, deviceSecret: String) {
            val derivedHex = deriveRelayKey(deviceSecret).joinToString("") { "%02x".format(it.toInt() and 0xff) }
            sendControlAndAwaitAck("ALLOW_DEVICE $deviceId $derivedHex\n")
        }

        fun revokeDevice(deviceId: String) {
            sendControlAndAwaitAck("REVOKE_DEVICE $deviceId\n")
        }

        fun dropActiveTunnels() {
            for (s in activeSockets) runCatching { s.close() }
            activeSockets.clear()
        }

        private fun sendControlAndAwaitAck(command: String) {
            synchronized(cmdLock) {
                val latch = CountDownLatch(1)
                ackLatch = latch
                val out = checkNotNull(controlSocket).outputStream
                out.write(command.toByteArray(Charsets.US_ASCII))
                out.flush()
                assertTrue("Timed out awaiting ACK for control command", latch.await(5, TimeUnit.SECONDS))
            }
        }

        private fun acceptAndPipe(streamId: String) {
            var acceptSsl: SSLSocket? = null
            var innerTcp: Socket? = null
            try {
                acceptSsl = dialOuterTls()
                val input = acceptSsl.inputStream
                val output = acceptSsl.outputStream
                val banner = readLineUnbuffered(input)
                val nonce = banner.removePrefix("AR1 NONCE ").trim()
                val mac = computeRelayMacHex(derivedGatewayKey, "ACCEPT", gatewayId, streamId, nonce, relayFingerprint)
                output.write("AR1 ACCEPT $gatewayId $streamId $mac\n".toByteArray(Charsets.US_ASCII))
                output.flush()
                val reply = readLineUnbuffered(input)
                if (reply != "AR1 OK STREAM") {
                    acceptSsl.close()
                    return
                }
                acceptSsl.soTimeout = 0

                innerTcp = Socket()
                innerTcp.tcpNoDelay = true
                innerTcp.connect(InetSocketAddress("127.0.0.1", innerGatewayPort), 5_000)

                activeSockets.add(acceptSsl)
                activeSockets.add(innerTcp)

                val s1 = acceptSsl
                val s2 = innerTcp
                val f1 = executor.submit { pumpBytes(s1.inputStream, s2.outputStream, s1, s2) }
                val f2 = executor.submit { pumpBytes(s2.inputStream, s1.outputStream, s2, s1) }
                runCatching { f1.get() }
                runCatching { f2.get() }
            } catch (_: Throwable) {
                // Stream closed.
            } finally {
                acceptSsl?.let { activeSockets.remove(it); runCatching { it.close() } }
                innerTcp?.let { activeSockets.remove(it); runCatching { it.close() } }
            }
        }

        private fun pumpBytes(input: InputStream, output: java.io.OutputStream, src: Socket, dst: Socket) {
            val buf = ByteArray(16384)
            try {
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    output.write(buf, 0, n)
                    output.flush()
                }
            } catch (_: IOException) {
                // Closed.
            } finally {
                runCatching { src.close() }
                runCatching { dst.close() }
            }
        }

        private fun dialOuterTls(): SSLSocket {
            val expected = relayFingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            val trust = object : X509TrustManager {
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                    throw CertificateException("Client certs unused")
                }

                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    val leaf = chain.firstOrNull() ?: throw CertificateException("Missing cert")
                    val actual = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
                    if (!MessageDigest.isEqual(expected, actual)) throw RelayPinMismatchException()
                }
            }
            val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
            val tcp = Socket()
            tcp.tcpNoDelay = true
            tcp.soTimeout = 5_000
            tcp.connect(InetSocketAddress(relayHost, relayPort), 5_000)
            val ssl = ctx.socketFactory.createSocket(tcp, relayHost, relayPort, true) as SSLSocket
            val params: SSLParameters = ssl.sslParameters
            params.applicationProtocols = arrayOf(RELAY_ALPN)
            ssl.sslParameters = params
            ssl.soTimeout = 5_000
            ssl.startHandshake()
            return ssl
        }

        private fun readLineUnbuffered(input: InputStream): String {
            val out = ByteArrayOutputStream(96)
            while (true) {
                val b = input.read()
                if (b < 0) throw IOException("EOF")
                if (b == '\n'.code) return out.toByteArray().toString(Charsets.US_ASCII)
                out.write(b)
            }
        }

        override fun close() {
            closed = true
            runCatching { controlSocket?.close() }
            dropActiveTunnels()
            executor.shutdownNow()
        }
    }
}
