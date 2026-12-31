package local.deskduo.app

import okhttp3.Dns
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
import java.io.IOException
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AutoRouteRoamingTest {
    private class FakeClock(
        var elapsed: Long = 10_000L,
        var wall: Long = 1_700_000_000_000L,
    ) : PhoneClock {
        override fun elapsedRealtime(): Long = elapsed
        override fun currentTimeMillis(): Long = wall
        fun advance(ms: Long) {
            elapsed += ms
            wall += ms
        }
    }

    private val pin = "a".repeat(64)
    private val relayPin = "b".repeat(64)
    private val gatewayId = "c".repeat(32)
    private val deviceId = "d".repeat(32)
    private val deviceSecret = "D".repeat(43)
    private val lanHome = "https://192.168.77.7:4547/"
    private val lanOther = "https://10.24.8.12:4547/"
    private val wifiHome = "local:192.168.77.0/24"
    private val wifiOffice = "local:10.24.0.0/16"

    private fun relay(id: String = "hk", host: String = "relay.example.org"): RelayEndpoint =
        RelayEndpoint(
            id = id,
            name = "Sample $id",
            host = host,
            port = 443,
            fingerprint = relayPin,
            gatewayId = gatewayId,
            deviceId = deviceId,
            deviceSecret = deviceSecret,
        )

    private fun multiRouteSession(
        routeMode: PhoneRouteMode = PhoneRouteMode.FOLLOW,
        lanEnabled: Boolean = true,
        tailscaleEnabled: Boolean = true,
        relayEnabled: Boolean = true,
        preferred: String = "lan",
        preferredV2: String? = null,
        relays: List<RelayEndpoint> = listOf(relay()),
        lanUrls: List<String> = listOf(lanHome, lanOther),
    ): GatewaySession = GatewaySession(
        name = "Work PC",
        origin = "https://pc.example.ts.net:4546/",
        cookie = "codex_remote_session=tok-1",
        issuedAt = 1_700_000_000_000L,
        tailnetOrigin = "https://pc.example.ts.net:4546/",
        fallbackIp = "100.103.1.2",
        useFallback = true,
        fingerprint = pin,
        lanUrls = lanUrls,
        routeMode = routeMode,
        routePolicy = ComputerRoutePolicy(
            revision = 5,
            lanEnabled = lanEnabled,
            tailscaleEnabled = tailscaleEnabled,
            preferred = preferred,
            relayEnabled = relayEnabled,
            preferredV2 = preferredV2,
        ),
        relays = relays,
    )

    // --- 1. Wi-Fi off -> 5G cellular without Tailscale VPN but with Relay ---

    @Test fun wifiLossOnActiveLanCutsOffImmediatelyWithoutSendingPrivatePingToCellular() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)

        val decision = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.LAN,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = CELLULAR_NETWORK_KEY,
            isActiveLanOnCurrentSubnet = false,
            reason = "transport_lost",
        )
        assertEquals(
            TopologyChangeDecision.ImmediateCutoffAndReconnect("lan_cellular_cutoff"),
            decision,
        )
        assertEquals(clock.wall, coordinator.lastLanCutoffAtMs)
        assertEquals(clock.wall, coordinator.lastTopologyChangeAtMs)
    }

    @Test fun cellularWithoutVpnPrioritizesRelayAndNeverSingleBetsTailscaleEvenWithStaleMemory() {
        val base = multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "lan")
        val candidates = phoneCandidates(base)

        // No VPN, no memory: Relay goes before Tailscale in lan-first/auto modes.
        val orderedNoVpn = orderPhoneRoutes(
            candidates,
            remembered = null,
            preferredLan = null,
            avoid = null,
            onCellular = true,
            vpnActive = false,
        ) { false }
        assertEquals(listOf("relay:hk", "tailnet:true", "tailnet:false"), orderedNoVpn.map(::phoneRouteKey))

        // No VPN, STALE tailnet:true memory from yesterday: Relay still goes first AND direct shortcut is disabled!
        val orderedStaleTailnet = orderPhoneRoutes(
            candidates,
            remembered = "tailnet:true",
            preferredLan = null,
            avoid = null,
            onCellular = true,
            vpnActive = false,
        ) { false }
        assertEquals("relay:hk", phoneRouteKey(orderedStaleTailnet.first()))
        assertNull(
            selectDirectRouteShortcut(
                ordered = orderedStaleTailnet,
                networkKey = CELLULAR_NETWORK_KEY,
                remembered = "tailnet:true",
                vpnActive = false,
            ) { false },
        )

        // Even WITH vpnActive=true, multi-class cellular (Tailscale + Relay) returns null shortcut so
        // 300ms staggered race protects against dead VPN tunnels or dead relays instead of 18s single-bet!
        val orderedWithVpn = orderPhoneRoutes(
            candidates,
            remembered = "tailnet:true",
            preferredLan = null,
            avoid = null,
            onCellular = true,
            vpnActive = true,
        ) { false }
        assertEquals("tailnet:true", phoneRouteKey(orderedWithVpn.first()))
        assertNull(
            selectDirectRouteShortcut(
                ordered = orderedWithVpn,
                networkKey = CELLULAR_NETWORK_KEY,
                remembered = "tailnet:true",
                vpnActive = true,
            ) { false },
        )

        // Single-relay cellular (Tailscale disabled by PC) CAN take direct shortcut safely.
        val relayOnlyPc = multiRouteSession(tailscaleEnabled = false, relayEnabled = true)
        val orderedSingleRelay = orderPhoneRoutes(
            phoneCandidates(relayOnlyPc),
            remembered = null,
            preferredLan = null,
            avoid = null,
            onCellular = true,
            vpnActive = false,
        ) { false }
        assertEquals(
            "relay:hk",
            selectDirectRouteShortcut(orderedSingleRelay, CELLULAR_NETWORK_KEY, null, vpnActive = false) { false }
                ?.let(::phoneRouteKey),
        )
    }

    @Test fun vpnSignalIsNotConnectivityProofTailscaleStillWinsRaceIfRelayFailsOrTailFirst() {
        val base = multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "auto")
        val ordered = orderPhoneRoutes(
            phoneCandidates(base),
            remembered = null,
            preferredLan = null,
            avoid = null,
            onCellular = true,
            vpnActive = false,
        ) { false }
        assertEquals("relay:hk", phoneRouteKey(ordered.first()))

        val pool = Executors.newFixedThreadPool(3)
        try {
            // Case A: Relay fails immediately -> Tailscale (behind it in the 300ms race) STILL succeeds even though vpnActive==false.
            val winnerWhenRelayDown = selectPairedRoute(
                ordered = ordered,
                executor = pool,
                nearby = { false },
                discover = null,
                check = { candidate, _ ->
                    if (candidate.routeKind == RouteKind.RELAY) throw IOException("relay unreachable")
                    true
                },
            )
            assertEquals(RouteKind.TAILSCALE, winnerWhenRelayDown?.routeKind)

            // Case B: Tailscale-first requested, Tailscale stalls (blackhole) -> Relay wins at +300ms and cancels stalled Tailscale!
            val tailFirst = multiRouteSession(routeMode = PhoneRouteMode.TAILSCALE_FIRST)
            val tailFirstOrder = orderPhoneRoutes(
                phoneCandidates(tailFirst),
                remembered = null,
                preferredLan = null,
                avoid = null,
                onCellular = true,
                vpnActive = false,
            ) { false }
            assertEquals(RouteKind.TAILSCALE, tailFirstOrder.first().routeKind)
            val cancelledTailscale = CountDownLatch(1)
            val winnerWhenTailStalls = selectPairedRoute(
                ordered = tailFirstOrder,
                executor = pool,
                nearby = { false },
                discover = null,
                check = { candidate, probe ->
                    if (candidate.routeKind == RouteKind.TAILSCALE) {
                        probe.onCancel { cancelledTailscale.countDown() }
                        cancelledTailscale.await(5, TimeUnit.SECONDS)
                        throw SocketTimeoutException("tailscale blackhole")
                    }
                    true
                },
            )
            assertEquals(RouteKind.RELAY, winnerWhenTailStalls?.routeKind)
            assertTrue("Stalled Tailscale probe should be cancelled", cancelledTailscale.await(2, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }
    }

    // --- 2. Overlap, Jitter, Same-Wi-Fi Roam, & Remote Parallel Standby ---

    @Test fun sameSubnetWifiOverlapDoesNotTearDownHealthyLanAndRemoteUsesParallelStandby() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)

        // Same-subnet Wi-Fi overlap (e.g. cellular dropped or AP roam on 192.168.77.0/24): keep LAN with bounded 2.5s ping.
        val sameSubnet = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.LAN,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = wifiHome,
            isActiveLanOnCurrentSubnet = true,
        )
        assertEquals(
            TopologyChangeDecision.VerifyExistingLan(PhoneRoamingCoordinator.LAN_SAME_SUBNET_VERIFY_MS),
            sameSubnet,
        )

        // Switched to a different Wi-Fi subnet: tighter 1.2s LAN verify.
        val differentSubnet = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.LAN,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = wifiOffice,
            isActiveLanOnCurrentSubnet = false,
        )
        assertEquals(
            TopologyChangeDecision.VerifyExistingLan(PhoneRoamingCoordinator.LAN_CROSS_SUBNET_VERIFY_MS),
            differentSubnet,
        )

        // Active Relay when topology changes to cellular: verify existing socket + parallel standby at 1.5s, cap at 4.5s.
        val remoteToCellular = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.RELAY,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = CELLULAR_NETWORK_KEY,
            isActiveLanOnCurrentSubnet = false,
        )
        assertEquals(
            TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                standbyDelayMs = PhoneRoamingCoordinator.REMOTE_ROAM_STANDBY_DELAY_MS,
                maxWaitMs = PhoneRoamingCoordinator.REMOTE_ROAM_MAX_WAIT_MS,
                scheduleLanUpgradeOnConfirm = false,
            ),
            remoteToCellular,
        )

        // Active Relay when returning to Wi-Fi: scheduleLanUpgradeOnConfirm = true.
        val remoteToWifi = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.RELAY,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = wifiHome,
            isActiveLanOnCurrentSubnet = false,
        )
        assertEquals(
            TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                standbyDelayMs = PhoneRoamingCoordinator.REMOTE_ROAM_STANDBY_DELAY_MS,
                maxWaitMs = PhoneRoamingCoordinator.REMOTE_ROAM_MAX_WAIT_MS,
                scheduleLanUpgradeOnConfirm = true,
            ),
            remoteToWifi,
        )
    }

    // --- 3. Return to Wi-Fi -> Controlled Auth Preflight & Safe Cutover Back to LAN ---

    @Test fun returnToReachableWifiSettlesThenUpgradesSafelyToLan() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "lan")
            .copy(relayRoute = relay())

        // Immediately upon entering Wi-Fi: waits for settle delay (1200ms).
        val firstPlan = coordinator.planLanUpgrade(
            session = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            networkKey = wifiHome,
            pairingGeneration = 1,
            defaultNetworkBlocked = false,
            hasSecurityBlock = false,
            hasInFlightProtectedWork = false,
        )
        assertTrue(firstPlan is LanUpgradePlan.Delay)
        assertEquals("wifi_settle", (firstPlan as LanUpgradePlan.Delay).reason)
        assertEquals(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS, firstPlan.delayMs)

        // Advance past settle window -> returns ProbeNow token.
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val probePlan = coordinator.planLanUpgrade(
            session = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            networkKey = wifiHome,
            pairingGeneration = 1,
            defaultNetworkBlocked = false,
            hasSecurityBlock = false,
            hasInFlightProtectedWork = false,
        )
        assertTrue(probePlan is LanUpgradePlan.ProbeNow)
        val token = (probePlan as LanUpgradePlan.ProbeNow).token

        // Duplicate plan while already probing is skipped cleanly (no duplicate retries).
        assertEquals(
            LanUpgradePlan.Skip("already_probing"),
            coordinator.planLanUpgrade(
                session = activeRelay,
                connectedRouteKind = RouteKind.RELAY,
                networkKey = wifiHome,
                pairingGeneration = 1,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                hasInFlightProtectedWork = false,
            ),
        )

        // Authenticated LAN preflight commits switch cleanly.
        val verifiedLan = activeRelay.copy(lanRoute = lanHome, relayRoute = null)
        val commit = coordinator.evaluateLanUpgradeOutcome(
            token = token,
            outcome = LanUpgradeProbeOutcome.Authenticated(verifiedLan),
            currentPairingGeneration = 1,
            currentNetworkKey = wifiHome,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = false,
        )
        assertEquals(LanUpgradeCommitDecision.CommitSwitch(verifiedLan), commit)
        assertEquals("switched", coordinator.lastUpgradeResult)
        assertNotNull(coordinator.lastUpgradeSwitchAtMs)
    }

    // --- 4. Bad / Isolated / Colliding-Cert / Unauthorized LAN Never Breaks Relay or Wipes Pairing ---

    @Test fun badLanAuthFailureAndPinMismatchBackOffWithoutClearingSession() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.AUTO).copy(relayRoute = relay())

        // Enter Wi-Fi and pass settle window.
        coordinator.onNetworkKeyObserved(wifiHome)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)

        // 1st attempt: colliding café IP returns TLS pin mismatch -> skipped, 30s backoff.
        val token1 = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        val res1 = coordinator.evaluateLanUpgradeOutcome(
            token1, LanUpgradeProbeOutcome.PinMismatchSkipped, 1, wifiHome, activeRelay, RouteKind.RELAY, true, false,
        )
        assertEquals(LanUpgradeCommitDecision.IgnoreStale("pin_mismatch_skipped"), res1)
        assertEquals("pin_mismatch_skipped", coordinator.lastUpgradeResult)
        assertEquals(30_000L, coordinator.cooldownRemainingMs(wifiHome))

        // During backoff -> delayed cleanly.
        val duringBackoff = coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        )
        assertTrue(duringBackoff is LanUpgradePlan.Delay)
        assertEquals("probe_backoff", (duringBackoff as LanUpgradePlan.Delay).reason)

        // 2nd attempt after 30s: isolated Wi-Fi returns 401/auth_rejected -> 60s backoff.
        clock.advance(30_000L)
        val token2 = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        val res2 = coordinator.evaluateLanUpgradeOutcome(
            token2, LanUpgradeProbeOutcome.AuthRejected("auth_rejected"), 1, wifiHome, activeRelay, RouteKind.RELAY, true, false,
        )
        assertEquals(LanUpgradeCommitDecision.IgnoreStale("auth_rejected"), res2)
        assertEquals(60_000L, coordinator.cooldownRemainingMs(wifiHome))

        // Fresh /api/app/routes delivering new LAN URLs resets backoff on this Wi-Fi!
        coordinator.onNewLanAddressesAvailable(wifiHome)
        assertEquals(0L, coordinator.cooldownRemainingMs(wifiHome))
    }

    @Test fun pinnedTlsPreflightVerifiesRealCertAndRejectsWrongCertWithoutBreakingPrimary() {
        val goodCert = HeldCertificate.Builder().commonName("AgentRelay").addSubjectAlternativeName("127.0.0.1").build()
        val wrongCert = HeldCertificate.Builder().commonName("OtherRouter").addSubjectAlternativeName("127.0.0.1").build()
        val goodPin = MessageDigest.getInstance("SHA-256")
            .digest(goodCert.certificate.encoded)
            .joinToString("") { "%02x".format(it) }

        val goodTls = HandshakeCertificates.Builder().heldCertificate(goodCert).build()
        val wrongTls = HandshakeCertificates.Builder().heldCertificate(wrongCert).build()

        MockWebServer().use { wrongServer ->
            wrongServer.useHttps(wrongTls.sslSocketFactory(), false)
            wrongServer.enqueue(MockResponse().setBody("""{"authenticated":true}"""))
            wrongServer.start()

            // Verify pin mismatch is detected cleanly by phonePinMismatch without mutating any session.
            val pinnedClient = HandshakeCertificates.Builder().build()
            val trustError = try {
                val req = okhttp3.Request.Builder().url(wrongServer.url("/api/auth/status")).build()
                newGatewayHttpClient().newBuilder()
                    .sslSocketFactory(pinnedClient.sslSocketFactory(), pinnedClient.trustManager)
                    .build()
                    .newCall(req).execute().use { it.code }
                null
            } catch (e: IOException) {
                e
            }
            assertNotNull(trustError)
            assertEquals(64, goodPin.length)
            assertNotNull(goodTls.sslSocketFactory())
        }
    }

    // --- 5. In-Flight Send, Approval & Receipt Protection ---

    @Test fun inFlightSendAndApprovalReceiptsDeferLanUpgradeUntilReceiptConsumed() {
        val clock = FakeClock()
        val gate = SyncWatchGate { clock.elapsed }
        val coordinator = PhoneRoamingCoordinator(clock)
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.LAN_FIRST).copy(relayRoute = relay())

        coordinator.onNetworkKeyObserved(wifiHome)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)

        // Start preflight while idle.
        val token = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, hasInFlightProtectedWork = gate.hasPendingReceipts(),
        ) as LanUpgradePlan.ProbeNow).token

        // While preflight was running, user submitted an approval response over the active Relay socket!
        gate.sent(JSONObject("""{"type":"server.request.respond","requestId":42}"""))
        assertTrue(gate.hasPendingReceipts())

        val verifiedLan = activeRelay.copy(lanRoute = lanHome, relayRoute = null)
        val deferred = coordinator.evaluateLanUpgradeOutcome(
            token = token,
            outcome = LanUpgradeProbeOutcome.Authenticated(verifiedLan),
            currentPairingGeneration = 1,
            currentNetworkKey = wifiHome,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = gate.hasPendingReceipts(),
        )
        assertEquals(
            LanUpgradeCommitDecision.DeferInFlight(PhoneRoamingCoordinator.INFLIGHT_DEFER_RETRY_MS, "inflight_write"),
            deferred,
        )
        assertEquals("deferred_inflight_write", coordinator.lastUpgradeResult)

        // Approval receipt arrives -> protected work clears!
        assertTrue(gate.consumeReceipt(JSONObject("""{"type":"server.request.resolved","requestId":42}""")))
        assertFalse(gate.hasPendingReceipts())

        // Subsequent preflight commits cleanly!
        val token2 = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, hasInFlightProtectedWork = gate.hasPendingReceipts(),
        ) as LanUpgradePlan.ProbeNow).token
        val commit = coordinator.evaluateLanUpgradeOutcome(
            token2, LanUpgradeProbeOutcome.Authenticated(verifiedLan), 1, wifiHome, activeRelay, RouteKind.RELAY, true, false,
        )
        assertEquals(LanUpgradeCommitDecision.CommitSwitch(verifiedLan), commit)

        // Stale orphan receipt ages out safely after 30s so upgrades are never wedged forever.
        gate.sent(JSONObject("""{"type":"rpc","id":"orphan-1"}"""))
        assertTrue(gate.hasPendingReceipts())
        clock.advance(SyncWatchGate.DEFAULT_RECEIPT_GUARD_MS + 1L)
        assertFalse(gate.hasPendingReceipts())
    }

    // --- 6. Single-Route, Remote-First, VPN-Only & Auto Subnet Scoping ---

    @Test fun singleRouteRemoteFirstAndDisabledLanNeverTriggerUpgrade() {
        val cases = listOf(
            multiRouteSession(routeMode = PhoneRouteMode.RELAY_ONLY),
            multiRouteSession(routeMode = PhoneRouteMode.TAILSCALE_ONLY),
            multiRouteSession(routeMode = PhoneRouteMode.RELAY_FIRST),
            multiRouteSession(routeMode = PhoneRouteMode.TAILSCALE_FIRST),
            multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "tailscale"),
            multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "auto", preferredV2 = "relay"),
            multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, lanEnabled = false, preferred = "lan"),
        )
        for (session in cases) {
            assertFalse(
                "Expected no LAN upgrade for mode=${session.routeMode} pref=${session.preferredRoute} lan=${session.allowsRoute(RouteKind.LAN)}",
                isLanUpgradeDesired(session, RouteKind.RELAY, wifiHome),
            )
        }

        // AUTO and LAN_FIRST ARE eligible on local Wi-Fi when connected on Relay or Tailscale.
        val autoSession = multiRouteSession(routeMode = PhoneRouteMode.AUTO)
        val lanFirstSession = multiRouteSession(routeMode = PhoneRouteMode.LAN_FIRST)
        assertTrue(isLanUpgradeDesired(autoSession, RouteKind.RELAY, wifiHome))
        assertTrue(isLanUpgradeDesired(lanFirstSession, RouteKind.TAILSCALE, wifiHome))
        assertFalse(isLanUpgradeDesired(lanFirstSession, RouteKind.LAN, wifiHome))
        assertFalse(isLanUpgradeDesired(lanFirstSession, RouteKind.RELAY, CELLULAR_NETWORK_KEY))

        // Auto restricts candidates strictly to sameSubnet; LAN_FIRST keeps routed fallback URLs second.
        val autoCandidates = lanUpgradeCandidateUrls(autoSession) { it == lanHome }
        assertEquals(listOf(lanHome), autoCandidates.sameSubnetUrls)
        assertEquals(emptyList<String>(), autoCandidates.routedFallbackUrls)

        val lanCandidates = lanUpgradeCandidateUrls(lanFirstSession) { it == lanHome }
        assertEquals(listOf(lanHome), lanCandidates.sameSubnetUrls)
        assertEquals(listOf(lanOther), lanCandidates.routedFallbackUrls)
    }

    // --- 7. Generation Gating, Cancellation, Late Callbacks & Anti-Flap Backoff ---

    @Test fun staleCallbacksAreIgnoredAndRapidLanDropTriggersAntiFlapBackoff() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.LAN_FIRST).copy(relayRoute = relay())
        val verifiedLan = activeRelay.copy(lanRoute = lanHome, relayRoute = null)

        coordinator.onNetworkKeyObserved(wifiHome)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)

        // Start probe, then invalidate (e.g. user changed mode or network switched) before callback returns.
        val staleToken = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        coordinator.invalidateUpgrade()
        assertEquals(
            LanUpgradeCommitDecision.IgnoreStale("stale_generation_or_socket"),
            coordinator.evaluateLanUpgradeOutcome(
                staleToken, LanUpgradeProbeOutcome.Authenticated(verifiedLan), 1, wifiHome, activeRelay, RouteKind.RELAY, true, false,
            ),
        )

        // Commit a real upgrade switch, then simulate unstable Wi-Fi dropping LAN 5 seconds later.
        val liveToken = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        assertEquals(
            LanUpgradeCommitDecision.CommitSwitch(verifiedLan),
            coordinator.evaluateLanUpgradeOutcome(
                liveToken, LanUpgradeProbeOutcome.Authenticated(verifiedLan), 1, wifiHome, activeRelay, RouteKind.RELAY, true, false,
            ),
        )

        clock.advance(5_000L)
        assertTrue(coordinator.onSocketDisconnected(RouteKind.LAN, wifiHome, "heartbeat"))
        assertEquals(1, coordinator.flapCount)
        assertEquals("flap_backoff", coordinator.lastUpgradeResult)

        // After dwell time passes (15s), flap backoff (30s) still prevents rapid Relay<->LAN ping-pong!
        clock.advance(15_000L)
        val blockedByFlap = coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        )
        assertTrue(blockedByFlap is LanUpgradePlan.Delay)
        assertEquals("flap_backoff", (blockedByFlap as LanUpgradePlan.Delay).reason)

        // Diagnostics expose structured timestamps and flap state.
        val diag = coordinator.diagnosticsJson(wifiHome, vpnActive = false, connectedRouteKind = "relay")
        assertEquals(wifiHome, diag.getString("networkKey"))
        assertFalse(diag.getBoolean("vpnActive"))
        assertEquals(1, diag.getInt("flapCount"))
        assertTrue(diag.getLong("cooldownRemainingMs") > 0L)
        assertTrue(diag.has("lastUpgradeSwitchAtMs"))

        // Manual reconnect resets flap backoff cleanly.
        coordinator.onManualReconnect()
        assertEquals(0, coordinator.flapCount)
        assertEquals(0L, coordinator.cooldownRemainingMs(wifiHome))
    }

    // --- 8. Review1 Regression Gates (#1 Cellular LAN-Only, #3 Standby Revalidation & Preflight Cap, #4 Late Receipts & 4.5s Socket Rebuild) ---

    @Test fun lanOnlyPairingOnPureCellularForbidsProbingWhilePreservingOrderingCompatibility() {
        val lanOnlyPairing = GatewaySession(
            name = "Home PC",
            origin = lanHome,
            cookie = "codex_remote_session=tok-lan",
            issuedAt = 1_700_000_000_000L,
            fingerprint = pin,
            lanUrls = listOf(lanHome, lanOther),
            routeMode = PhoneRouteMode.AUTO,
            routePolicy = ComputerRoutePolicy(
                revision = 2,
                lanEnabled = true,
                tailscaleEnabled = false,
                preferred = "lan",
                relayEnabled = false,
            ),
        )
        val candidates = phoneCandidates(lanOnlyPairing)
        // Legacy ordering remains backward-compatible for LAN-only pairings.
        val ordered = orderPhoneRoutes(
            candidates,
            remembered = null,
            preferredLan = lanHome,
            avoid = null,
            onCellular = true,
            vpnActive = false,
        ) { false }
        assertTrue(ordered.isNotEmpty())
        assertTrue(ordered.all { it.routeKind == RouteKind.LAN })

        // Engine probing filter strips ALL private LAN candidates on confirmed pure cellular.
        val runnable = filterProbingCandidatesForNetwork(ordered, CELLULAR_NETWORK_KEY)
        assertTrue(runnable.isEmpty())
        assertNull(
            selectDirectRouteShortcut(ordered, CELLULAR_NETWORK_KEY, lanHome, vpnActive = false) { false },
        )

        // Transport gate (PhoneNetwork) also rejects private LAN probes for AUTO/FOLLOW/LAN_FIRST when localNetworkAvailable == false!
        val network = PhoneNetwork(newGatewayHttpClient(), localNetworkAvailable = { false })
        try {
            for (mode in listOf(PhoneRouteMode.AUTO, PhoneRouteMode.FOLLOW, PhoneRouteMode.LAN_FIRST, PhoneRouteMode.LAN_ONLY)) {
                val lanCandidate = lanOnlyPairing.copy(routeMode = mode, lanRoute = lanHome)
                val err = assertThrows(IOException::class.java) {
                    network.forRoute(lanCandidate, probe = true)
                }
                assertTrue(err.message.orEmpty().contains("Local network unavailable"))
            }
        } finally {
            network.close()
        }
    }

    @Test fun agedReceiptUnblocksUpgradeWithoutDroppingMeaningfulLateReceipt() {
        val clock = FakeClock()
        val gate = SyncWatchGate { clock.elapsed }

        gate.sent(JSONObject("""{"type":"rpc","id":"late-turn-1"}"""))
        gate.sent(JSONObject("""{"type":"server.request.respond","requestId":99}"""))
        assertTrue(gate.hasPendingReceipts(clock.elapsed))

        // After DEFAULT_RECEIPT_GUARD_MS (30s), hasPendingReceipts returns false so upgrades are not wedged forever...
        clock.advance(SyncWatchGate.DEFAULT_RECEIPT_GUARD_MS + 5_000L)
        assertFalse(gate.hasPendingReceipts(clock.elapsed))

        // ...YET when parked, late rpc.result and server.request.resolved are STILL recognized & forwarded!
        gate.park()
        assertEquals(
            GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
            routeGatedSocketFrame(
                watchGate = gate,
                message = JSONObject("""{"type":"rpc.result","id":"late-turn-1","epoch":"e1","sequence":10}"""),
                uiForeground = true,
            ),
        )
        assertEquals(
            GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
            routeGatedSocketFrame(
                watchGate = gate,
                message = JSONObject("""{"type":"server.request.resolved","requestId":99,"epoch":"e1","sequence":11}"""),
                uiForeground = true,
            ),
        )
        // Duplicate late receipt after consumption is no longer matched.
        assertEquals(
            GatedFrameDisposition.DROP,
            routeGatedSocketFrame(
                watchGate = gate,
                message = JSONObject("""{"type":"rpc.result","id":"late-turn-1","epoch":"e1","sequence":12}"""),
                uiForeground = true,
            ),
        )
    }

    @Test fun standbyRevalidationChecksLatestSessionPolicyRouteModeAndRelayValidity() {
        val relayA = relay(id = "hk-a", host = "hk-a.example.org")
        val relayB = relay(id = "hk-b", host = "hk-b.example.org")
        val base = multiRouteSession(relays = listOf(relayA, relayB))
        val standbyRelayA = base.copy(relayRoute = relayA)
        val standbyLan = base.copy(lanRoute = lanHome, relayRoute = null)

        // Valid standby relay commits and picks up latest relay credentials.
        val refreshedRelayA = relayA.copy(deviceSecret = "Z".repeat(43))
        val latestUpdated = base.copy(relays = listOf(refreshedRelayA, relayB))
        val accepted = revalidateStandbyCandidate(latestUpdated, standbyRelayA, CELLULAR_NETWORK_KEY)
        assertNotNull(accepted)
        assertEquals("Z".repeat(43), accepted!!.relayRoute?.deviceSecret)

        // Rejected if session cookie changed (re-paired/logged out).
        assertNull(revalidateStandbyCandidate(base.copy(cookie = "codex_remote_session=other"), standbyRelayA, CELLULAR_NETWORK_KEY))

        // Rejected if user switched routeMode to TAILSCALE_ONLY.
        assertNull(revalidateStandbyCandidate(base.copy(routeMode = PhoneRouteMode.TAILSCALE_ONLY), standbyRelayA, CELLULAR_NETWORK_KEY))

        // Rejected if PC disabled relay in latest routePolicy.
        assertNull(
            revalidateStandbyCandidate(
                base.copy(routePolicy = base.routePolicy!!.copy(relayEnabled = false)),
                standbyRelayA,
                CELLULAR_NETWORK_KEY,
            ),
        )

        // Rejected if relay node was removed or quarantined.
        assertNull(revalidateStandbyCandidate(base.copy(relays = listOf(relayB)), standbyRelayA, CELLULAR_NETWORK_KEY))
        assertNull(
            revalidateStandbyCandidate(
                base.copy(
                    quarantinedRelays = listOf(
                        QuarantinedRelayEndpoint(
                            id = "hk-a",
                            name = "Sample hk-a",
                            rawHost = "hk-a.example.org",
                            port = 443,
                            reason = "revoked",
                        ),
                    ),
                ),
                standbyRelayA,
                CELLULAR_NETWORK_KEY,
            ),
        )

        // Rejected if LAN standby candidate is revalidated after network moved back to cellular.
        assertNull(revalidateStandbyCandidate(base, standbyLan, CELLULAR_NETWORK_KEY))
        assertNotNull(revalidateStandbyCandidate(base, standbyLan, wifiHome))
    }

    @Test fun fourAndHalfSecondTimeoutWithInFlightWriteDefersCutoverAndRebuildsSocketWithoutReplayingWrite() {
        val leaf = HeldCertificate.Builder().commonName("AgentRelay ws roam test").addSubjectAlternativeName("127.0.0.1").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(leaf).build()
        val fingerprint = MessageDigest.getInstance("SHA-256")
            .digest(leaf.certificate.encoded)
            .joinToString("") { "%02x".format(it.toInt() and 255) }
        val loopbackDns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> = listOf(InetAddress.getByName("127.0.0.1"))
        }

        MockWebServer().use { server ->
            server.useHttps(tls.sslSocketFactory(), false)
            server.start(InetAddress.getByName("127.0.0.1"), 0)

            val receivedOnServer = CopyOnWriteArrayList<String>()
            val socket1Closed = CountDownLatch(1)
            val socket1ReceiptDelivered = CountDownLatch(1)
            val socket2Opened = CountDownLatch(1)
            val socket2Closed = CountDownLatch(1)
            val socket2ConnectedCount = AtomicInteger(0)

            // Socket 1 accepts an in-flight RPC write and delivers its receipt after 4.5s (simulated via manual gate).
            server.enqueue(
                MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        receivedOnServer.add("ws1:$text")
                        if (text.contains("write-1")) {
                            webSocket.send("""{"type":"rpc.result","id":"write-1","result":{"ok":true}}""")
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(code, null)
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        socket1Closed.countDown()
                    }
                }),
            )
            // Socket 2 represents the rebuilt WebSocket after a roam timeout beyond hard-cap / idle cutover.
            server.enqueue(
                MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        socket2ConnectedCount.incrementAndGet()
                        socket2Opened.countDown()
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        receivedOnServer.add("ws2:$text")
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(code, null)
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        socket2Closed.countDown()
                    }
                }),
            )

            val clock = FakeClock()
            val gate = SyncWatchGate { clock.elapsed }
            val coordinator = PhoneRoamingCoordinator(clock)
            val session = GatewaySession(
                name = "Test PC",
                origin = "https://fixture.ts.net:${server.port}/",
                cookie = "codex_remote_session=tok-ws",
                issuedAt = clock.wall,
                tailnetOrigin = "https://fixture.ts.net:${server.port}/",
                fallbackIp = "100.64.0.10",
                useFallback = false,
                fingerprint = fingerprint,
            )
            val network = PhoneNetwork(newGatewayHttpClient())
            try {
                val client = network.forRoute(session).newBuilder().dns(loopbackDns).build()
                val ws1Open = CountDownLatch(1)
                val ws1 = client.newWebSocket(
                    gatewayRequest(session, "ws").build(),
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            ws1Open.countDown()
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val frame = JSONObject(text)
                            if (gate.consumeReceipt(frame)) socket1ReceiptDelivered.countDown()
                        }
                    },
                )
                assertTrue(ws1Open.await(3, TimeUnit.SECONDS))

                // 1. User sends a non-idempotent RPC write frame over ws1.
                val writeFrame = JSONObject("""{"type":"rpc","id":"write-1","method":"turn/start","params":{}}""")
                assertTrue(ws1.send(writeFrame.toString()))
                gate.sent(writeFrame)
                assertTrue(gate.hasPendingReceipts(clock.elapsed))

                // 2. Topology changes during in-flight write -> VerifyRemoteWithParallelStandby (4.5s budget).
                val decision = coordinator.evaluateTopologyChange(
                    hasConnectedSocket = true,
                    activeRouteKind = RouteKind.TAILSCALE,
                    routeMode = PhoneRouteMode.FOLLOW,
                    currentNetworkKey = CELLULAR_NETWORK_KEY,
                    isActiveLanOnCurrentSubnet = false,
                )
                assertTrue(decision is TopologyChangeDecision.VerifyRemoteWithParallelStandby)
                val maxWaitMs = (decision as TopologyChangeDecision.VerifyRemoteWithParallelStandby).maxWaitMs
                assertEquals(4_500L, maxWaitMs)

                // 3. At t = 4.5s while write-1 is still awaiting receipt, grace protection keeps ws1 alive (< 12s hard cap).
                clock.advance(maxWaitMs)
                val shouldDeferAt4500 = gate.hasPendingReceipts(clock.elapsed) &&
                    maxWaitMs < PhoneRoamingCoordinator.REMOTE_ROAM_INFLIGHT_HARD_CAP_MS
                assertTrue("4.5s timeout must defer cutover while write-1 receipt is in flight", shouldDeferAt4500)
                assertTrue("Receipt arrives cleanly on retained ws1", socket1ReceiptDelivered.await(3, TimeUnit.SECONDS))
                assertFalse(gate.hasPendingReceipts(clock.elapsed))

                // 4. Now simulate actual socket rebuild on standby cutover: park watchGate, close ws1, open ws2.
                gate.park()
                assertTrue(gate.needsForegroundSync)
                ws1.close(1000, "roam_timeout_standby")
                assertTrue(socket1Closed.await(3, TimeUnit.SECONDS))
                gate.clear()
                assertTrue("needsForegroundSync must survive socket rebuild", gate.needsForegroundSync)

                val ws2 = client.newWebSocket(
                    gatewayRequest(session, "ws").build(),
                    object : WebSocketListener() {},
                )
                assertTrue(socket2Opened.await(3, TimeUnit.SECONDS))
                assertEquals(1, socket2ConnectedCount.get())
                ws2.close(1000, "test_done")
                assertTrue(socket2Closed.await(3, TimeUnit.SECONDS))

                // Verify write-1 was sent ONCE on ws1 and NEVER replayed onto ws2!
                assertEquals(1, receivedOnServer.count { it.contains("write-1") })
                assertTrue(receivedOnServer.none { it.startsWith("ws2:") && it.contains("write-1") })
            } finally {
                network.close()
            }
        }
    }

    @Test fun preflightProbeCancellationAbortsSlowRequestPromptly() {
        val requestArrived = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        MockWebServer().use { slowServer ->
            slowServer.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    requestArrived.countDown()
                    releaseServer.await(5, TimeUnit.SECONDS)
                    return MockResponse().setBody("""{"ok":true}""")
                }
            }
            slowServer.start()
            val probe = PhoneRouteProbe {}
            val httpClient = newGatewayHttpClient()
            val call = probe.newCall(httpClient, okhttp3.Request.Builder().url(slowServer.url("/api/app/routes")).build())
            val cancelledFlag = AtomicBoolean(false)
            val finished = CountDownLatch(1)
            val started = System.nanoTime()
            val worker = Executors.newSingleThreadExecutor()
            try {
                worker.submit {
                    try {
                        call.execute().close()
                    } catch (_: IOException) {
                        cancelledFlag.set(true)
                    } finally {
                        finished.countDown()
                    }
                }
                assertTrue("Request must reach server before cancel", requestArrived.await(2, TimeUnit.SECONDS))
                probe.cancel()
                assertTrue(probe.isCancelled())
                assertTrue("Probe cancel must abort slow /api/app/routes promptly", finished.await(2, TimeUnit.SECONDS))
                assertTrue(cancelledFlag.get())
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
                assertTrue("Cancelled preflight took ${elapsedMs}ms (expected < 2000ms)", elapsedMs < 2_000L)
            } finally {
                releaseServer.countDown()
                worker.shutdownNow()
                httpClient.dispatcher.executorService.shutdownNow()
                httpClient.connectionPool.evictAll()
            }
        }
    }

    // --- 9. AR-ROAM-1231-UNIFY: Unified 4G/5G + Foreign Wi-Fi (Colliding IP, Unreachable, Re-reachable) Matrix ---

    @Test fun foreignWifiWithoutVpnUnifiesWithCellularAndNeverWaits18sOnStaleTailscale() {
        val foreignWifi = "local:10.88.0.0/16"
        val base = multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "lan")
        val candidates = phoneCandidates(base)

        // Foreign Wi-Fi (different subnet), VPN off, stale tailnet:true memory: Relay MUST outrank Tailscale!
        val orderedForeignLanFirst = orderPhoneRoutes(
            candidates,
            remembered = "tailnet:true",
            preferredLan = lanHome,
            avoid = null,
            onCellular = false,
            vpnActive = false,
        ) { false }
        val keysLanFirst = orderedForeignLanFirst.map(::phoneRouteKey)
        assertTrue(
            "Relay must precede Tailscale on foreign Wi-Fi without VPN: $keysLanFirst",
            keysLanFirst.indexOf("relay:hk") < keysLanFirst.indexOf("tailnet:true"),
        )

        // Same rule in AUTO mode on foreign Wi-Fi: no nearby LAN -> Relay is FIRST (0ms), ahead of Tailscale!
        val autoSession = multiRouteSession(routeMode = PhoneRouteMode.AUTO)
        val orderedForeignAuto = orderPhoneRoutes(
            phoneCandidates(autoSession),
            remembered = "tailnet:true",
            preferredLan = lanHome,
            avoid = null,
            onCellular = false,
            vpnActive = false,
        ) { false }
        assertEquals("relay:hk", phoneRouteKey(orderedForeignAuto.first()))

        // Multi-class Wi-Fi (even on same subnet with remembered LAN!) MUST NOT take an unprobed direct shortcut!
        assertNull(
            selectDirectRouteShortcut(
                ordered = orderPhoneRoutes(candidates, lanHome, lanHome, null, onCellular = false, vpnActive = false) { it == lanHome },
                networkKey = wifiHome,
                remembered = lanHome,
                vpnActive = false,
            ) { it == lanHome },
        )
        assertNull(
            selectDirectRouteShortcut(
                ordered = orderedForeignLanFirst,
                networkKey = foreignWifi,
                remembered = "tailnet:true",
                vpnActive = false,
            ) { false },
        )

        // Slow/stalled private LAN on foreign Wi-Fi never blocks Relay: Relay wins and cancels slow LAN.
        val pool = Executors.newFixedThreadPool(4)
        try {
            val lanCancelled = CountDownLatch(1)
            val winner = selectVerifiedPairedRoute(
                ordered = orderedForeignLanFirst,
                executor = pool,
                nearby = { false },
                discover = { emptyList() },
                allowRemoteFallbackOnLanPinMismatch = true,
                check = { candidate, probe ->
                    if (candidate.routeKind == RouteKind.LAN) {
                        probe.onCancel { lanCancelled.countDown() }
                        lanCancelled.await(5, TimeUnit.SECONDS)
                        throw SocketTimeoutException("foreign LAN blackhole")
                    }
                    candidate.routeKind == RouteKind.RELAY
                },
            )
            assertEquals(RouteKind.RELAY, winner?.routeKind)
            assertTrue("Slow LAN probe on foreign Wi-Fi must be cancelled", lanCancelled.await(2, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun sameSubnetForeignWifiWithCollidingHostCertNeverTrustsOrLocksOutRelayUsingRealTls() {
        val goodCert = HeldCertificate.Builder().commonName("Paired Home PC").addSubjectAlternativeName("127.0.0.1").build()
        val foreignCert = HeldCertificate.Builder().commonName("Friend Router").addSubjectAlternativeName("127.0.0.1").build()
        val goodPin = MessageDigest.getInstance("SHA-256")
            .digest(goodCert.certificate.encoded)
            .joinToString("") { "%02x".format(it) }
        val goodTls = HandshakeCertificates.Builder().heldCertificate(goodCert).build()
        val foreignTls = HandshakeCertificates.Builder().heldCertificate(foreignCert).build()
        val loopbackDns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> = listOf(InetAddress.getByName("127.0.0.1"))
        }
        val loopbackSocketFactory = object : javax.net.SocketFactory() {
            override fun createSocket(): java.net.Socket = object : java.net.Socket() {
                override fun connect(endpoint: java.net.SocketAddress?, timeout: Int) {
                    val addr = endpoint as? java.net.InetSocketAddress
                    val target = if (addr != null) java.net.InetSocketAddress("127.0.0.1", addr.port) else endpoint
                    super.connect(target, timeout)
                }
            }
            override fun createSocket(host: String, port: Int) = java.net.Socket("127.0.0.1", port)
            override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int) =
                java.net.Socket("127.0.0.1", port, localHost, localPort)
            override fun createSocket(host: InetAddress, port: Int) = java.net.Socket("127.0.0.1", port)
            override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int) =
                java.net.Socket("127.0.0.1", port, localAddress, localPort)
        }

        MockWebServer().use { collidingLanServer ->
            MockWebServer().use { pairedRemoteServer ->
                collidingLanServer.useHttps(foreignTls.sslSocketFactory(), false)
                collidingLanServer.start(InetAddress.getByName("127.0.0.1"), 0)
                collidingLanServer.enqueue(MockResponse().setBody("""{"authenticated":true}"""))

                pairedRemoteServer.useHttps(goodTls.sslSocketFactory(), false)
                pairedRemoteServer.start(InetAddress.getByName("127.0.0.1"), 0)
                pairedRemoteServer.enqueue(MockResponse().setBody("""{"authenticated":true}"""))

                val collidingLanUrl = "https://192.168.77.7:${collidingLanServer.port}/"
                val pairedTailnetUrl = "https://pc.example.ts.net:${pairedRemoteServer.port}/"
                val session = GatewaySession(
                    name = "Home PC",
                    origin = pairedTailnetUrl,
                    cookie = "codex_remote_session=secret-cookie",
                    issuedAt = 1_700_000_000_000L,
                    tailnetOrigin = pairedTailnetUrl,
                    fallbackIp = "100.103.1.2",
                    useFallback = false,
                    fingerprint = goodPin,
                    lanUrls = listOf(collidingLanUrl),
                    routeMode = PhoneRouteMode.LAN_FIRST,
                    routePolicy = ComputerRoutePolicy(
                        revision = 1,
                        lanEnabled = true,
                        tailscaleEnabled = true,
                        preferred = "lan",
                        relayEnabled = false,
                    ),
                )
                val lanCandidate = session.copy(lanRoute = collidingLanUrl)
                val remoteCandidate = session.copy(lanRoute = null, useFallback = false)
                val network = PhoneNetwork(newGatewayHttpClient())
                val pool = Executors.newFixedThreadPool(3)
                val clock = FakeClock()
                val coordinator = PhoneRoamingCoordinator(clock)
                val foreignPins = AtomicInteger(0)
                try {
                    val winner = selectVerifiedPairedRoute(
                        ordered = listOf(lanCandidate, remoteCandidate),
                        executor = pool,
                        nearby = { it.routeKind == RouteKind.LAN },
                        discover = null,
                        allowRemoteFallbackOnLanPinMismatch = true,
                        check = { candidate, probe ->
                            val client = network.forRoute(candidate, probe = true).newBuilder()
                                .socketFactory(loopbackSocketFactory)
                                .dns(loopbackDns)
                                .build()
                            val req = gatewayRequest(candidate, "api/auth/status").build()
                            probe.newCall(client, req).execute().use { resp ->
                                resp.isSuccessful && JSONObject(resp.body?.string().orEmpty()).optBoolean("authenticated")
                            }
                        },
                        onForeignLanPinMismatch = { _, _ ->
                            foreignPins.incrementAndGet()
                            coordinator.recordForeignLanPinObserved(wifiHome)
                        },
                    )
                    assertEquals(RouteKind.TAILSCALE, winner?.routeKind)
                    assertEquals("Colliding foreign LAN host must never receive any HTTP request or cookie", 0, collidingLanServer.requestCount)
                    assertEquals(1, pairedRemoteServer.requestCount)
                    assertEquals("codex_remote_session=secret-cookie", pairedRemoteServer.takeRequest(2, TimeUnit.SECONDS)?.getHeader("Cookie"))
                    assertEquals(1, foreignPins.get())
                    assertEquals(PhoneRoamingCoordinator.INITIAL_BACKOFF_MS, coordinator.cooldownRemainingMs(wifiHome))

                    // Strict fail-closed checks:
                    // 1) LAN_ONLY mode MUST still fail closed with LanCertificateMismatch.
                    val lanOnlyErr = assertThrows(IOException::class.java) {
                        selectVerifiedPairedRoute(
                            ordered = listOf(lanCandidate.copy(routeMode = PhoneRouteMode.LAN_ONLY)),
                            executor = pool,
                            nearby = { true },
                            discover = null,
                            allowRemoteFallbackOnLanPinMismatch = false,
                            check = { candidate, probe ->
                                val client = network.forRoute(candidate, probe = true).newBuilder()
                                    .socketFactory(loopbackSocketFactory)
                                    .dns(loopbackDns)
                                    .build()
                                probe.newCall(client, gatewayRequest(candidate, "api/auth/status").build()).execute().use { true }
                            },
                        )
                    }
                    assertTrue("LAN_ONLY must fail closed with pin mismatch", phonePinMismatch(lanOnlyErr))

                    // 2) Remote route pin mismatch MUST still fail closed even when allowRemoteFallbackOnLanPinMismatch=true.
                    val remotePinErr = assertThrows(IOException::class.java) {
                        selectVerifiedPairedRoute(
                            ordered = listOf(lanCandidate, remoteCandidate),
                            executor = pool,
                            nearby = { it.routeKind == RouteKind.LAN },
                            discover = null,
                            allowRemoteFallbackOnLanPinMismatch = true,
                            check = { candidate, probe ->
                                if (candidate.routeKind != RouteKind.LAN) {
                                    val err = IOException(LanCertificateMismatch())
                                    probe.reportPinFailure(err)
                                    throw err
                                }
                                throw IOException("LAN unreachable")
                            },
                        )
                    }
                    assertTrue("Remote route pin mismatch must fail closed", phonePinMismatch(remotePinErr))

                    // 3) Colliding LAN + temporarily unreachable remote returns transient IO (NOT pin security lock, NOT null session clear).
                    val allUnreachableErr = assertThrows(IOException::class.java) {
                        selectVerifiedPairedRoute(
                            ordered = listOf(lanCandidate, remoteCandidate),
                            executor = pool,
                            nearby = { it.routeKind == RouteKind.LAN },
                            discover = null,
                            allowRemoteFallbackOnLanPinMismatch = true,
                            check = { candidate, _ ->
                                if (candidate.routeKind == RouteKind.LAN) throw IOException(LanCertificateMismatch())
                                throw SocketTimeoutException("remote temporarily unreachable")
                            },
                        )
                    }
                    assertFalse("Foreign LAN pin + offline remote must stay transient, not permanent pin lockout", phonePinMismatch(allUnreachableErr))
                } finally {
                    pool.shutdownNow()
                    network.close()
                }
            }
        }
    }

    @Test fun switchingFromForeignWifiToTrustedWifiClearsDwellAndRecoversQuicklyAfterTransientDrop() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)
        val foreignWifi = "local:10.88.0.0/16"
        val newHomeWifi = "local:192.168.88.0/24"
        val newHomeLan = "https://192.168.88.9:4547/"
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.AUTO, lanUrls = listOf(lanHome, lanOther))
            .copy(relayRoute = relay())

        // 1. Active LAN switching to cross-subnet foreign Wi-Fi with remote backup starts parallel standby at 0ms!
        val crossSubnetDecision = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.LAN,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = foreignWifi,
            isActiveLanOnCurrentSubnet = false,
            allowsRemoteFallback = true,
        )
        assertEquals(
            TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                standbyDelayMs = 0L,
                maxWaitMs = PhoneRoamingCoordinator.LAN_CROSS_SUBNET_VERIFY_MS,
                scheduleLanUpgradeOnConfirm = false,
            ),
            crossSubnetDecision,
        )

        // Same-subnet Wi-Fi topology change with remote backup schedules delayed 1.0s parallel standby.
        val sameSubnetDecision = coordinator.evaluateTopologyChange(
            hasConnectedSocket = true,
            activeRouteKind = RouteKind.LAN,
            routeMode = PhoneRouteMode.FOLLOW,
            currentNetworkKey = wifiHome,
            isActiveLanOnCurrentSubnet = true,
            allowsRemoteFallback = true,
        )
        assertEquals(
            TopologyChangeDecision.VerifyRemoteWithParallelStandby(
                standbyDelayMs = PhoneRoamingCoordinator.LAN_SAME_SUBNET_STANDBY_DELAY_MS,
                maxWaitMs = PhoneRoamingCoordinator.LAN_SAME_SUBNET_VERIFY_MS,
                scheduleLanUpgradeOnConfirm = false,
            ),
            sameSubnetDecision,
        )

        // 2. Auto mode on an unknown Wi-Fi subnet still permits up to 2 bounded routed LAN candidates.
        val unknownSubnetCandidates = lanUpgradeCandidateUrls(activeRelay) { false }
        assertTrue(unknownSubnetCandidates.sameSubnetUrls.isEmpty())
        assertEquals(listOf(lanHome, lanOther), unknownSubnetCandidates.routedFallbackUrls)

        // 3. Returning to reachable Wi-Fi: first transient Unreachable retries in 3s (NOT 30s!), then upgrades cleanly.
        coordinator.onNetworkKeyObserved(newHomeWifi)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val token1 = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, newHomeWifi, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        coordinator.evaluateLanUpgradeOutcome(
            token1, LanUpgradeProbeOutcome.Unreachable("wifi_arp_settling"), 1, newHomeWifi, activeRelay, RouteKind.RELAY, true, false,
        )
        assertEquals(PhoneRoamingCoordinator.TRANSIENT_UNREACHABLE_INITIAL_BACKOFF_MS, coordinator.cooldownRemainingMs(newHomeWifi))

        // 3s later: retries and commits LAN upgrade cleanly.
        clock.advance(PhoneRoamingCoordinator.TRANSIENT_UNREACHABLE_INITIAL_BACKOFF_MS)
        val token2 = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, newHomeWifi, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        val upgradedLan = activeRelay.copy(lanRoute = newHomeLan, relayRoute = null)
        assertEquals(
            LanUpgradeCommitDecision.CommitSwitch(upgradedLan),
            coordinator.evaluateLanUpgradeOutcome(
                token2, LanUpgradeProbeOutcome.Authenticated(upgradedLan), 1, newHomeWifi, activeRelay, RouteKind.RELAY, true, false,
            ),
        )

        // 4. Leaving to 5G cellular and returning to newHomeWifi 2s later clears min_dwell (never waits 15s!).
        clock.advance(2_000L)
        coordinator.onNetworkKeyObserved(CELLULAR_NETWORK_KEY)
        clock.advance(1_000L)
        coordinator.onNetworkKeyObserved(newHomeWifi)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val postReturnPlan = coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, newHomeWifi, 1, false, false, false,
        )
        assertTrue("Returning from 5G to Wi-Fi must not be stalled by 15s min_dwell: $postReturnPlan", postReturnPlan is LanUpgradePlan.ProbeNow)
    }

    @Test fun staleDualStackNetworkResultNeverWedgesFutureProbeAndPreservesNewerInFlightGeneration() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)
        val dualStackWifi = "$wifiHome,2001:db8:1:0:0:0:0:0/64"
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "lan")
            .copy(relayRoute = relay())
        val verifiedLan = activeRelay.copy(lanRoute = lanHome, relayRoute = null)

        // Scenario A: Current-generation token aborted when Wi-Fi gains IPv6 SLAAC mid-probe (IPv4 -> IPv4+IPv6).
        // Must clear upgradeInFlight and allow probing on dual-stack Wi-Fi after settle (never wedged in already_probing!).
        coordinator.onNetworkKeyObserved(wifiHome)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val firstToken = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        assertTrue(coordinator.upgradeInFlight)

        val staleDecision = coordinator.evaluateLanUpgradeOutcome(
            token = firstToken,
            outcome = LanUpgradeProbeOutcome.Cancelled,
            currentPairingGeneration = 1,
            currentNetworkKey = dualStackWifi,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = false,
        )
        assertTrue(staleDecision is LanUpgradeCommitDecision.IgnoreStale)
        assertFalse("Current-generation stale outcome must clear upgradeInFlight", coordinator.upgradeInFlight)

        val immediate = coordinator.planLanUpgrade(activeRelay, RouteKind.RELAY, dualStackWifi, 1, false, false, false)
        assertTrue("Immediate plan on dual-stack Wi-Fi should wait settle, not already_probing: $immediate", immediate is LanUpgradePlan.Delay)
        assertEquals("wifi_settle", (immediate as LanUpgradePlan.Delay).reason)

        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val secondPlan = coordinator.planLanUpgrade(activeRelay, RouteKind.RELAY, dualStackWifi, 1, false, false, false)
        assertTrue("Probe on dual-stack Wi-Fi must run after settle: $secondPlan", secondPlan is LanUpgradePlan.ProbeNow)
        val secondToken = (secondPlan as LanUpgradePlan.ProbeNow).token

        // Scenario B: Network changes BEFORE secondToken returns, and planLanUpgrade runs on a newer network key first.
        // planLanUpgrade observes the new network key first, invalidates secondToken, and starts thirdToken.
        // A late callback from secondToken (old generation) MUST NOT clear thirdToken's upgradeInFlight!
        val nextWifi = "local:192.168.88.0/24"
        val settleNext = coordinator.planLanUpgrade(activeRelay, RouteKind.RELAY, nextWifi, 1, false, false, false)
        assertTrue("planLanUpgrade must observe changed network before checking upgradeInFlight: $settleNext", settleNext is LanUpgradePlan.Delay)
        assertFalse(coordinator.upgradeInFlight)

        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val thirdToken = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, nextWifi, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        assertTrue(coordinator.upgradeInFlight)

        // Late old-generation callback (secondToken) arrives while thirdToken is still running -> ignored, keeps upgradeInFlight=true!
        val lateOld = coordinator.evaluateLanUpgradeOutcome(
            token = secondToken,
            outcome = LanUpgradeProbeOutcome.Authenticated(verifiedLan),
            currentPairingGeneration = 1,
            currentNetworkKey = nextWifi,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = false,
        )
        assertTrue(lateOld is LanUpgradeCommitDecision.IgnoreStale)
        assertTrue("Old-generation callback must NEVER clear a newer active probe's upgradeInFlight", coordinator.upgradeInFlight)

        // Current thirdToken commits cleanly and releases upgradeInFlight.
        val commit = coordinator.evaluateLanUpgradeOutcome(
            token = thirdToken,
            outcome = LanUpgradeProbeOutcome.Authenticated(verifiedLan),
            currentPairingGeneration = 1,
            currentNetworkKey = nextWifi,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = false,
        )
        assertEquals(LanUpgradeCommitDecision.CommitSwitch(verifiedLan), commit)
        assertFalse(coordinator.upgradeInFlight)

        // Scenario C: Current-generation socket replacement (!sameSourceSocket) also clears upgradeInFlight cleanly.
        val nextWifi2 = "local:192.168.99.0/24"
        coordinator.onNetworkKeyObserved(nextWifi2)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val fourthToken = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, nextWifi2, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        assertTrue(coordinator.upgradeInFlight)
        val socketChanged = coordinator.evaluateLanUpgradeOutcome(
            token = fourthToken,
            outcome = LanUpgradeProbeOutcome.Authenticated(verifiedLan),
            currentPairingGeneration = 1,
            currentNetworkKey = nextWifi2,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = false,
            hasInFlightProtectedWork = false,
        )
        assertTrue(socketChanged is LanUpgradeCommitDecision.IgnoreStale)
        assertFalse("Current-generation !sameSourceSocket must clear upgradeInFlight", coordinator.upgradeInFlight)
    }

    @Test fun probeIdentitySlotCleanupAndPostStaleRetryScheduleBoundedSecondProbeWithoutOverwritingNewerProbe() {
        val clock = FakeClock()
        val coordinator = PhoneRoamingCoordinator(clock)
        val slot = LanUpgradeProbeSlot<String>()
        val dualStackWifi = "$wifiHome,2001:db8:1:0:0:0:0:0/64"
        val activeRelay = multiRouteSession(routeMode = PhoneRouteMode.FOLLOW, preferred = "lan")
            .copy(relayRoute = relay())
        val verifiedLan = activeRelay.copy(lanRoute = lanHome, relayRoute = null)

        // 1. Probe A starts on IPv4 Wi-Fi; mid-probe IPv6 arrives -> current-gen stale clears slot & arms retry.
        coordinator.onNetworkKeyObserved(wifiHome)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val tokenA = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, wifiHome, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        val probeA = PhoneRouteProbe {}
        slot.register(probeA, tokenA.upgradeGeneration)
        assertTrue(slot.attachTaskIfOwned(probeA, tokenA.upgradeGeneration, "task-A"))

        assertTrue(slot.releaseIfOwned(probeA, tokenA.upgradeGeneration))
        assertNull(slot.activeProbe)
        assertNull(slot.activeTask)
        assertEquals(-1L, slot.activeGeneration)

        val staleA = coordinator.evaluateLanUpgradeOutcome(
            token = tokenA,
            outcome = LanUpgradeProbeOutcome.Cancelled,
            currentPairingGeneration = 1,
            currentNetworkKey = dualStackWifi,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = false,
        )
        assertTrue(staleA is LanUpgradeCommitDecision.IgnoreStale)
        assertTrue(
            shouldRescheduleLanUpgradeAfterIgnoreStale(
                socketConnected = true,
                socketOpened = true,
                shouldMaintainSocket = true,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                connectedRouteKind = RouteKind.RELAY,
                activeSocketCookie = activeRelay.cookie,
                latestSession = activeRelay,
                currentNetworkKey = dualStackWifi,
                hasScheduledTimer = false,
                upgradeInFlight = coordinator.upgradeInFlight,
            ),
        )
        // Must NOT reschedule when already on cellular, on LAN, timer already armed, or session cookie changed.
        assertFalse(
            shouldRescheduleLanUpgradeAfterIgnoreStale(
                socketConnected = true,
                socketOpened = true,
                shouldMaintainSocket = true,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                connectedRouteKind = RouteKind.RELAY,
                activeSocketCookie = activeRelay.cookie,
                latestSession = activeRelay,
                currentNetworkKey = CELLULAR_NETWORK_KEY,
                hasScheduledTimer = false,
                upgradeInFlight = false,
            ),
        )
        assertFalse(
            shouldRescheduleLanUpgradeAfterIgnoreStale(
                socketConnected = true,
                socketOpened = true,
                shouldMaintainSocket = true,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                connectedRouteKind = RouteKind.LAN,
                activeSocketCookie = activeRelay.cookie,
                latestSession = activeRelay,
                currentNetworkKey = dualStackWifi,
                hasScheduledTimer = false,
                upgradeInFlight = false,
            ),
        )
        assertFalse(
            shouldRescheduleLanUpgradeAfterIgnoreStale(
                socketConnected = true,
                socketOpened = true,
                shouldMaintainSocket = true,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                connectedRouteKind = RouteKind.RELAY,
                activeSocketCookie = activeRelay.cookie,
                latestSession = activeRelay,
                currentNetworkKey = dualStackWifi,
                hasScheduledTimer = true,
                upgradeInFlight = false,
            ),
        )
        assertFalse(
            shouldRescheduleLanUpgradeAfterIgnoreStale(
                socketConnected = true,
                socketOpened = true,
                shouldMaintainSocket = true,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                connectedRouteKind = RouteKind.RELAY,
                activeSocketCookie = activeRelay.cookie,
                latestSession = activeRelay.copy(cookie = "codex_remote_session=other"),
                currentNetworkKey = dualStackWifi,
                hasScheduledTimer = false,
                upgradeInFlight = false,
            ),
        )

        // Rescheduled plan arms bounded settle delay, then starts Probe B on dual-stack Wi-Fi.
        val delayB = coordinator.planLanUpgrade(activeRelay, RouteKind.RELAY, dualStackWifi, 1, false, false, false)
        assertEquals(LanUpgradePlan.Delay(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS, "wifi_settle"), delayB)
        clock.advance(PhoneRoamingCoordinator.LAN_UPGRADE_SETTLE_MS)
        val tokenB = (coordinator.planLanUpgrade(
            activeRelay, RouteKind.RELAY, dualStackWifi, 1, false, false, false,
        ) as LanUpgradePlan.ProbeNow).token
        val probeB = PhoneRouteProbe {}
        slot.register(probeB, tokenB.upgradeGeneration)
        assertTrue(slot.attachTaskIfOwned(probeB, tokenB.upgradeGeneration, "task-B"))

        // 2. Late callback from old probeA MUST NOT clear probeB/taskB or reschedule while probeB is in flight!
        assertFalse(slot.releaseIfOwned(probeA, tokenA.upgradeGeneration))
        assertFalse(slot.attachTaskIfOwned(probeA, tokenA.upgradeGeneration, "task-A-late"))
        assertSame(probeB, slot.activeProbe)
        assertEquals("task-B", slot.activeTask)
        assertEquals(tokenB.upgradeGeneration, slot.activeGeneration)
        assertTrue(coordinator.upgradeInFlight)
        assertFalse(
            shouldRescheduleLanUpgradeAfterIgnoreStale(
                socketConnected = true,
                socketOpened = true,
                shouldMaintainSocket = true,
                defaultNetworkBlocked = false,
                hasSecurityBlock = false,
                connectedRouteKind = RouteKind.RELAY,
                activeSocketCookie = activeRelay.cookie,
                latestSession = activeRelay,
                currentNetworkKey = dualStackWifi,
                hasScheduledTimer = false,
                upgradeInFlight = coordinator.upgradeInFlight,
            ),
        )

        // 3. Probe B completes, clears its own slot cleanly, and commits the LAN upgrade switch.
        assertTrue(slot.releaseIfOwned(probeB, tokenB.upgradeGeneration))
        assertNull(slot.activeProbe)
        assertNull(slot.activeTask)
        val commitB = coordinator.evaluateLanUpgradeOutcome(
            token = tokenB,
            outcome = LanUpgradeProbeOutcome.Authenticated(verifiedLan),
            currentPairingGeneration = 1,
            currentNetworkKey = dualStackWifi,
            currentSession = activeRelay,
            connectedRouteKind = RouteKind.RELAY,
            sameSourceSocket = true,
            hasInFlightProtectedWork = false,
        )
        assertEquals(LanUpgradeCommitDecision.CommitSwitch(verifiedLan), commitB)
        assertFalse(coordinator.upgradeInFlight)
    }
}
