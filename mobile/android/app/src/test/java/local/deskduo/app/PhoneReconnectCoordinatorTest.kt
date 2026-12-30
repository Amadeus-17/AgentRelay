package local.deskduo.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import javax.net.ssl.SSLHandshakeException

class PhoneReconnectCoordinatorTest {
    private class FakePhoneClock(
        var elapsed: Long = 10_000L,
        var wall: Long = 1_767_000_000_000L,
    ) : PhoneClock {
        override fun elapsedRealtime(): Long = elapsed
        override fun currentTimeMillis(): Long = wall
        fun advance(ms: Long) {
            elapsed += ms
            wall += ms
        }
    }

    @Test
    fun foregroundBackgroundAndHealthySocketReconnectDeterministically() {
        val clock = FakePhoneClock()
        val coord = PhoneReconnectCoordinator(clock)
        val binder = PhoneAttemptBinder(coord)
        coord.setBackgroundActive(true)

        coord.onForegroundEntered()
        assertEquals(PhoneReconnectCoordinator.INITIAL_BACKOFF_MS, coord.backgroundBackoffMs)

        val attempt1 = binder.captureAttempt()
        assertTrue(attempt1.onOpen())

        // Background departure keeps socket alive; if it later drops after >= PROBE_INTERVAL_MS, retry immediately (0ms).
        coord.onBackgroundEntered()
        clock.advance(LinkHeartbeat.PROBE_INTERVAL_MS + 500L)
        val healthyDrop = attempt1.onSocketClosed(socketWasOpened = true, closeReason = "closed")
        assertTrue(healthyDrop is PhoneReconnectDecision.RetryAfter)
        assertEquals(0L, (healthyDrop as PhoneReconnectDecision.RetryAfter).delayMs)
        assertTrue(healthyDrop.immediateHealthyRetry)
        binder.invalidate() // Mirrors stopSocket() retiring attempt1

        // Rapid unopened retries back off exponentially 2s -> 4s -> 8s -> 16s -> 30s -> 30s
        val expectedDelays = listOf(2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L)
        for (expected in expectedDelays) {
            val attempt = binder.captureAttempt()
            val d = attempt.onConnectError(IOException("transient"))
            assertTrue(d is PhoneReconnectDecision.RetryAfter)
            assertEquals(expected, (d as PhoneReconnectDecision.RetryAfter).delayMs)
        }

        // Foreground return immediately resets backoff to initial 1s and clears relay-auth hold.
        coord.onForegroundEntered()
        assertEquals(PhoneReconnectCoordinator.INITIAL_BACKOFF_MS, coord.backgroundBackoffMs)
    }

    @Test
    fun boundAttemptDropsLateCallbacksAfterCancelNetworkChangeOrNewPairingOnSameInstance() {
        val clock = FakePhoneClock()
        val coord = PhoneReconnectCoordinator(clock)
        val binder = PhoneAttemptBinder(coord)
        coord.setBackgroundActive(true)
        coord.onBackgroundEntered()

        // 1. Capture attempt1, then cancel in-flight -> late PIN_MISMATCH / 401 / onOpen from attempt1 MUST be ignored!
        val attempt1 = binder.captureAttempt()
        binder.invalidate()
        assertFalse(attempt1.isCurrent())
        assertFalse(attempt1.onOpen())
        assertEquals(
            PhoneReconnectDecision.IgnoreStale,
            attempt1.onConnectError(SSLHandshakeException("pin mismatch").apply { initCause(RelayPinMismatchException()) }),
        )
        assertEquals(
            PhoneReconnectDecision.IgnoreStale,
            attempt1.onSocketClosed(unauthorizedHttp = true, closeReason = "auth", socketWasOpened = true),
        )
        assertEquals(null, coord.securityBlockKind)

        // 2. Capture attempt2, then network changes -> attempt2 late callbacks MUST be ignored while attempt3 succeeds!
        val attempt2 = binder.captureAttempt()
        val netDecision = coord.onNetworkChanged()
        assertTrue(netDecision is PhoneReconnectDecision.RetryAfter)
        assertEquals("network_changed", (netDecision as PhoneReconnectDecision.RetryAfter).cause)
        assertFalse(attempt2.isCurrent())
        assertFalse(attempt2.onOpen())
        assertEquals(
            PhoneReconnectDecision.IgnoreStale,
            attempt2.onSocketClosed(closeReason = "pin", socketWasOpened = false),
        )
        assertEquals(null, coord.securityBlockKind)

        val attempt3 = binder.captureAttempt()
        assertTrue(attempt3.onOpen())

        // 3. Real PIN_MISMATCH blocks network retries until resetForNewPairing() (new QR scan) clears old security block
        val pinBlock = attempt3.onSocketClosed(closeReason = "pin", socketWasOpened = false)
        assertTrue(pinBlock is PhoneReconnectDecision.BlockSecurity)
        assertEquals("LAN_PIN_MISMATCH", coord.securityBlockKind)
        assertTrue(coord.onNetworkChanged() is PhoneReconnectDecision.BlockSecurity)

        // New pairing resets security block & bumps generation so attempt3 is now stale and attempt4 works cleanly
        coord.resetForNewPairing()
        assertEquals(null, coord.securityBlockKind)
        assertFalse(attempt3.isCurrent())
        assertEquals(
            PhoneReconnectDecision.IgnoreStale,
            attempt3.onSocketClosed(unauthorizedHttp = true, closeReason = "auth", socketWasOpened = true),
        )

        val attempt4 = binder.captureAttempt()
        assertTrue(attempt4.onOpen())
        assertTrue(coord.onNetworkChanged() is PhoneReconnectDecision.RetryAfter)
    }

    @Test
    fun relayAuthFailureBacksOffWithoutLockingOutForegroundOrAuthRecovery() {
        val clock = FakePhoneClock()
        val coord = PhoneReconnectCoordinator(clock)
        val binder = PhoneAttemptBinder(coord)
        coord.setBackgroundActive(true)
        coord.onBackgroundEntered()

        val relayErr = RelayAuthException("unauthorized")
        val seq = listOf(5_000L, 10_000L, 20_000L, 40_000L, 60_000L, 60_000L)
        for (expected in seq) {
            val d = binder.captureAttempt().onConnectError(relayErr)
            assertTrue(d is PhoneReconnectDecision.RetryAfter)
            assertEquals(expected, (d as PhoneReconnectDecision.RetryAfter).delayMs)
            assertEquals("relay_auth", d.cause)
            assertTrue(coord.relayAuthRecovering)
            assertEquals(null, coord.securityBlockKind)
        }

        // Authorization restored on PC -> immediate recovery & backoff reset
        val restored = coord.onAuthorizationRestored()
        assertTrue(restored is PhoneReconnectDecision.RetryAfter)
        assertEquals(0L, (restored as PhoneReconnectDecision.RetryAfter).delayMs)
        assertFalse(coord.relayAuthRecovering)
        assertEquals(PhoneReconnectCoordinator.INITIAL_BACKOFF_MS, coord.backgroundBackoffMs)

        // Even while in relay auth backoff, returning to foreground clears throttle & resets backoff
        binder.captureAttempt().onConnectError(relayErr)
        assertTrue(coord.relayAuthRecovering)
        coord.onForegroundEntered()
        assertFalse(coord.relayAuthRecovering)
        assertEquals(PhoneReconnectCoordinator.INITIAL_BACKOFF_MS, coord.backgroundBackoffMs)
    }

    @Test
    fun pinMismatchBlocksAutoRetryWithoutTrustingChangedIdentityAndNoRouteHoldsPairing() {
        val clock = FakePhoneClock()
        val coord = PhoneReconnectCoordinator(clock)
        val binder = PhoneAttemptBinder(coord)
        coord.setBackgroundActive(true)
        coord.onBackgroundEntered()

        // 1. All routes quarantined -> HoldNoAvailableRoute (never ClearUnauthorizedSession!)
        val noRoute = binder.captureAttempt().onConnectError(
            GatewayError("NO_AVAILABLE_ROUTE", "已配对，暂无可用线路"),
        )
        assertTrue(noRoute is PhoneReconnectDecision.HoldNoAvailableRoute)
        assertTrue(coord.holdingNoAvailableRoute)
        assertEquals(null, coord.securityBlockKind)

        // 2. Real certificate pin mismatch -> BlockSecurity even across foreground & network changes
        val pinErr = SSLHandshakeException("pin mismatch").apply { initCause(RelayPinMismatchException()) }
        val blocked = binder.captureAttempt().onConnectError(pinErr)
        assertTrue(blocked is PhoneReconnectDecision.BlockSecurity)
        assertEquals("LAN_PIN_MISMATCH", (blocked as PhoneReconnectDecision.BlockSecurity).kind)
        assertTrue(blocked.blockBackgroundUntilForeground)

        coord.onForegroundEntered()
        assertEquals("LAN_PIN_MISMATCH", coord.securityBlockKind)
        assertTrue(coord.onNetworkChanged() is PhoneReconnectDecision.BlockSecurity)

        // Only explicit re-pair resets security block
        coord.resetForNewPairing()
        assertEquals(null, coord.securityBlockKind)

        // 3. Explicit 401 / 1008 -> ClearUnauthorizedSession
        val unauth = binder.captureAttempt().onSocketClosed(
            unauthorizedHttp = true,
            closeCode = 1008,
            closeReason = "auth",
            socketWasOpened = true,
        )
        assertEquals(PhoneReconnectDecision.ClearUnauthorizedSession, unauth)
    }

    @Test
    fun sharedRelayConformanceVectorsMatchAndroidValidationAndErrorClassification() {
        val fixture = listOf(
            File("../../../../gateway/src/shared/__fixtures__/relay-conformance-vectors.json"),
            File("../../../gateway/src/shared/__fixtures__/relay-conformance-vectors.json"),
            File("../../gateway/src/shared/__fixtures__/relay-conformance-vectors.json"),
            File("../gateway/src/shared/__fixtures__/relay-conformance-vectors.json"),
            File("gateway/src/shared/__fixtures__/relay-conformance-vectors.json"),
        ).firstOrNull { it.exists() } ?: error("Missing shared relay-conformance-vectors.json fixture")

        val root = JSONObject(fixture.readText(Charsets.UTF_8))
        val hosts = root.getJSONArray("hostValidation")
        assertTrue(hosts.length() >= 20)
        for (i in 0 until hosts.length()) {
            val row = hosts.getJSONObject(i)
            val host = row.getString("host")
            val expectedProd = row.getBoolean("expectedProd")
            val expectedLoopback = row.getBoolean("expectedAllowLoopback")

            val prodAccepted = isValidRelayHost(host, allowLoopback = false)
            val loopbackAccepted = isValidRelayHost(host, allowLoopback = true)

            assertEquals("Android prod host validation mismatch for '$host'", expectedProd, prodAccepted)
            assertEquals("Android allowLoopback host validation mismatch for '$host'", expectedLoopback, loopbackAccepted)
        }

        val errors = root.getJSONArray("errorClassification")
        val coord = PhoneReconnectCoordinator(FakePhoneClock())
        val binder = PhoneAttemptBinder(coord)
        coord.setBackgroundActive(true)
        for (i in 0 until errors.length()) {
            val row = errors.getJSONObject(i)
            when (row.getString("code")) {
                "pin_mismatch" -> {
                    val d = binder.captureAttempt().onConnectError(GatewayError("LAN_PIN_MISMATCH", "pin"))
                    assertTrue(d is PhoneReconnectDecision.BlockSecurity)
                    assertFalse(row.getBoolean("autoReconnect"))
                    assertTrue(row.getBoolean("preservePairing"))
                    coord.resetForNewPairing()
                }
                "unauthorized" -> {
                    val d = binder.captureAttempt().onConnectError(RelayAuthException("unauthorized"))
                    assertTrue(d is PhoneReconnectDecision.RetryAfter)
                    assertTrue(row.getBoolean("autoReconnect"))
                    assertTrue(row.getBoolean("preservePairing"))
                }
                "gateway_offline" -> {
                    val d = binder.captureAttempt().onConnectError(IOException("gateway_offline"))
                    assertTrue(d is PhoneReconnectDecision.RetryAfter)
                    assertTrue(row.getBoolean("autoReconnect"))
                    assertTrue(row.getBoolean("preservePairing"))
                }
            }
        }
    }
}
