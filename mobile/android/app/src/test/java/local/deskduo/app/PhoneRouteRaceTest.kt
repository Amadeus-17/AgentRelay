package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class PhoneRouteRaceTest {
    private enum class Route { LAN, TAILNET_IP, TAILNET_DNS }

    private val isLan: (Route) -> Boolean = { it == Route.LAN }
    private val delay = 30L

    @Test fun tailnetDoesNotWaitForStalledLanAndCancelsItsTransport() = withPool { pool ->
        val lanStarted = CountDownLatch(1)
        val cancelLan = CountDownLatch(1)
        val lanFinished = CountDownLatch(1)
        val winner = racePhoneRoutes(Route.entries, pool, isLan, probe = { route, attempt ->
            when (route) {
                Route.LAN -> {
                    attempt.onCancel { cancelLan.countDown() }
                    lanStarted.countDown()
                    try {
                        await(cancelLan)
                        throw SocketTimeoutException("LAN attempt cancelled")
                    } finally {
                        lanFinished.countDown()
                    }
                }
                Route.TAILNET_IP -> {
                    await(lanStarted)
                    assertEquals(1L, cancelLan.count)
                    assertEquals(1L, lanFinished.count)
                    true
                }
                Route.TAILNET_DNS -> error("No need to start DNS once the IP route succeeds")
            }
        }, staggerMs = delay)
        assertEquals(Route.TAILNET_IP, winner)
        await(cancelLan)
        await(lanFinished)
    }

    @Test fun aHealthyLanWinsWithoutWaitingForAnEquallyHealthyTailnet() = withPool { pool ->
        val started = mutableListOf<Route>()
        val winner = racePhoneRoutes(Route.entries, pool, isLan, probe = { route, _ ->
            synchronized(started) { started.add(route) }
            true
        }, staggerMs = 10_000L)
        assertEquals(Route.LAN, winner)
        assertEquals(listOf(Route.LAN), started)
    }

    @Test fun aRememberedDnsCandidateCanFinishBeforeLanStarts() = withPool { pool ->
        val winner = racePhoneRoutes(listOf(Route.TAILNET_DNS, Route.LAN, Route.TAILNET_IP), pool, isLan, probe = { route, _ ->
            assertEquals(Route.TAILNET_DNS, route)
            true
        }, staggerMs = 10_000L)
        assertEquals(Route.TAILNET_DNS, winner)
    }

    @Test fun aPinReportedWhileTheCompetingSuccessIsInFlightRejectsTheWholeRace() = withPool { pool ->
        val fallbackAuthenticated = CountDownLatch(1)
        val pinReported = CountDownLatch(1)
        val pin = LanCertificateMismatch()
        val failure = assertThrows(IOException::class.java) {
            racePhoneRoutes(Route.entries, pool, isLan, probe = { route, attempt ->
                if (route == Route.LAN) {
                    await(fallbackAuthenticated)
                    assertTrue(attempt.reportPinFailure(pin))
                    pinReported.countDown()
                    throw pin
                }
                true
            }, onProbeFinished = { route, success, _, _ ->
                if (route == Route.TAILNET_IP && success == true) {
                    fallbackAuthenticated.countDown()
                    await(pinReported)
                }
            }, staggerMs = delay)
        }
        assertTrue(phonePinMismatch(failure))
        assertSame(pin, failure.cause)
    }

    @Test fun aPinMismatchFromTailnetIsNeverReducedToAnAuthenticationRejection() = withPool { pool ->
        val pinFailure = IOException(LanCertificateMismatch())
        val failure = assertThrows(IOException::class.java) {
            racePhoneRoutes(Route.entries, pool, isLan, probe = { route, _ ->
                if (route == Route.TAILNET_IP) throw pinFailure
                false
            }, staggerMs = delay)
        }
        assertSame(pinFailure, failure)
    }

    @Test fun rejectedAndUnreachableProbesRetainTheirPreviousOrdering() = withPool { pool ->
        val timeout = SocketTimeoutException()
        val rejected = racePhoneRoutes(Route.entries, pool, isLan, probe = { route, _ ->
            if (route == Route.TAILNET_DNS) false else throw timeout
        }, staggerMs = 0L)
        assertNull(rejected)
        val failure = assertThrows(IOException::class.java) {
            racePhoneRoutes(Route.entries, pool, isLan, probe = { _, _ -> throw timeout }, staggerMs = 0L)
        }
        assertSame(timeout, failure)
    }

    @Test fun aTransportRegisteredAfterCancellationIsCancelledImmediately() = withPool { pool ->
        val firstEntered = CountDownLatch(1)
        val registerLate = CountDownLatch(1)
        val lateAttemptCancelled = CountDownLatch(1)
        val winner = racePhoneRoutes(Route.entries.take(2), pool, isLan, probe = { route, attempt ->
            if (route == Route.LAN) {
                firstEntered.countDown()
                try {
                    await(registerLate)
                } catch (_: InterruptedException) {
                    // Cancellation can interrupt request construction before registration.
                }
                attempt.onCancel { lateAttemptCancelled.countDown() }
                false
            } else {
                await(firstEntered)
                true
            }
        }, staggerMs = delay)
        assertEquals(Route.TAILNET_IP, winner)
        registerLate.countDown()
        await(lateAttemptCancelled)
        assertFalse(pool.isShutdown)
    }

    private fun await(latch: CountDownLatch) {
        assertTrue("The expected probe did not run", latch.await(4, TimeUnit.SECONDS))
    }

    @Test fun slowDiscoveryNeverBlocksTailnetOrTreatsAnEmptyResultAsAnExpiredLogin() = withPool { pool ->
        val ts = GatewaySession("synthetic", "https://test.example.ts.net:4546/", "test", 0)
        val entered = CountDownLatch(1)
        val blocked = CountDownLatch(1)
        val result = selectPairedRoute(listOf(ts), pool, { false }, discover = {
            entered.countDown()
            blocked.await(3, TimeUnit.SECONDS)
            emptyList()
        }, check = { _, _ -> entered.await(1, TimeUnit.SECONDS) && blocked.count == 1L })
        assertEquals(ts, result)
        assertThrows(IOException::class.java) {
            selectPairedRoute(emptyList(), pool, { false }, { emptyList() }, { _, _ -> false })
        }
    }

    @Test fun renewedDhcpLeaseCanWinWhileOldAddressIsStillOnTheSameSubnet() = withPool { pool ->
        val old = GatewaySession("fixture", "https://192.168.1.8:4547/", "test", 0, lanRoute = "https://192.168.1.8:4547/")
        val current = old.copy(lanRoute = "https://192.168.1.12:4547/")
        val result = selectPairedRoute(listOf(old), pool, { true }, { listOf(current) }, { route, _ ->
            if (route == old) throw IOException("Old DHCP lease")
            true
        })
        assertEquals(current, result)
    }

    private fun withPool(test: (ExecutorService) -> Unit) {
        val pool = Executors.newFixedThreadPool(3)
        try { test(pool) } finally { pool.shutdownNow() }
    }
}
