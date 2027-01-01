package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepAliveNetworkPolicyTest {
    private var now = 0L
    private val pending = mutableMapOf<Runnable, Long>()
    private val events = mutableListOf<String>()
    private val policy = KeepAliveNetworkPolicy(
        post = { task, delay -> pending[task] = now + delay },
        remove = { pending.remove(it) },
        blockedClose = Runnable { events.add("close") },
        open = { events.add("open") },
        probe = { events.add("probe:$it") },
    )

    private fun advance(ms: Long) {
        now += ms
        pending.filterValues { it <= now }.keys.forEach { pending.remove(it); it.run() }
    }

    @Test fun shortBlockKeepsSyncedSocketAndProbesOnce() {
        policy.changed(true, true, true)
        advance(2_999)
        assertTrue(events.isEmpty())
        policy.changed(false, true, true)
        advance(3_000)
        assertEquals(listOf("probe:4000"), events)
    }

    @Test fun longBlockClosesThenWaitsForFirewall() {
        policy.changed(true, true, true)
        advance(2_999)
        assertTrue(events.isEmpty())
        advance(1)
        assertEquals(listOf("close"), events)
        policy.changed(false, false, false)
        assertTrue(policy.waitingToOpen)
        advance(599)
        assertEquals(listOf("close"), events)
        advance(1)
        assertEquals(listOf("close", "open"), events)
        assertFalse(policy.waitingToOpen)
    }

    @Test fun reblockAndTeardownCancelDelayedWork() {
        policy.changed(false, false, false)
        policy.changed(true, false, false)
        advance(600)
        assertFalse(policy.waitingToOpen)
        policy.cancel()
        advance(3_000)
        policy.changed(false, true, false)
        assertTrue(events.isEmpty())
    }

    @Test fun firstConnectFailureRetriesFastWithoutChangingLaterBackoff() {
        assertEquals(1_000L, keepAliveRetryDelay(false, 0))
        assertEquals(2_000L, keepAliveRetryDelay(true, 0))
        assertEquals(listOf(4_000L, 8_000L, 16_000L, 30_000L), (1..4).map { keepAliveRetryDelay(false, it) })
    }
}
