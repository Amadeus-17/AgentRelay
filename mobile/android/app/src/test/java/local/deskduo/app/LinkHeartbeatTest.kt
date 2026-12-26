package local.deskduo.app

import local.deskduo.app.LinkHeartbeat.Action
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkHeartbeatTest {
    @Test fun firstCheckAfterHomeDoesNotWaitForTheOld55SecondWindow() {
        val h = LinkHeartbeat()
        h.backgroundEntered(1_000)
        assertEquals(6_000L, h.dueIn(1_000, 1_000, true))
        assertEquals(Action.SKIP, h.check(6_999, 1_000, true))
        assertEquals(Action.PING, h.check(7_000, 1_000, true))
        assertFalse(h.isConfirming())
        assertEquals(Action.PING, h.check(13_000, 1_000, true))
        assertTrue(h.isConfirming())
        assertEquals(Action.EXPIRED, h.check(19_000, 1_000, true))
    }

    @Test fun inboundDataSuppressesHandoffProbeAndAdvancesIdleDeadline() {
        val h = LinkHeartbeat()
        h.backgroundEntered(0)
        h.reply()
        assertEquals(Action.SKIP, h.check(6_000, 5_900, true))
        assertEquals(11_900L, h.dueIn(6_000, 5_900, true))
        assertEquals(Action.PING, h.check(17_900, 5_900, true))
        h.reply()
        assertFalse(h.isWaiting())
        assertEquals(Action.SKIP, h.check(23_900, 17_990, true))
    }

    @Test fun silentTailnetSocketExpiresWithin24SecondsOfLastReply() {
        val h = LinkHeartbeat()
        assertEquals(Action.SKIP, h.check(11_999, 0, true))
        assertEquals(Action.PING, h.check(12_000, 0, true))
        assertEquals(6_000L, h.dueIn(12_000, 0, true))
        assertEquals(Action.SKIP, h.check(17_999, 0, true))
        assertEquals(Action.PING, h.check(18_000, 0, true))
        assertEquals(Action.SKIP, h.check(23_999, 0, true))
        assertEquals(Action.EXPIRED, h.check(24_000, 0, true))
    }

    @Test fun routeAndOptOutHaveSeparateCadences() {
        val h = LinkHeartbeat()
        assertEquals(20_000L, h.dueIn(0, 0, false))
        assertEquals(20_000L, h.dueIn(0, 0, true, tailnet = false))
        h.backgroundEntered(0)
        assertEquals(55_000L, h.dueIn(0, 0, true, maintained = false))
        assertEquals(Action.SKIP, h.check(54_999, 0, true, maintained = false))
        assertEquals(Action.PING, h.check(55_000, 0, true, maintained = false))
    }

    @Test fun oneLateReplyKeepsConnectionAndCancelsBothMisses() {
        val h = LinkHeartbeat()
        assertEquals(Action.PING, h.check(20_000, 0, false))
        assertEquals(Action.PING, h.check(26_000, 0, false))
        h.reply()
        assertFalse(h.isConfirming())
        assertEquals(Action.SKIP, h.check(32_000, 26_800, false))
        assertEquals(Action.PING, h.check(46_800, 26_800, false))
        assertFalse(h.isConfirming())
    }

    @Test fun blockedNetworkNeverSendsOrExpiresAndUnblockRequiresTwoFreshMisses() {
        val h = LinkHeartbeat()
        h.probed(500)
        repeat(5) { i -> assertEquals(Action.SKIP, h.check(6_500L + i * 6_000L, 0, true, true)) }
        h.probed(40_000)
        assertEquals(Action.SKIP, h.check(40_001, 0, true))
        assertEquals(Action.PING, h.check(46_000, 0, true))
        assertEquals(Action.EXPIRED, h.check(52_000, 0, true))
    }

    @Test fun timerBacklogAfterSleepCannotExpireAHealthySocket() {
        val h = LinkHeartbeat()
        assertEquals(Action.PING, h.check(12_000, 0, true))
        assertEquals(Action.PING, h.check(18_000, 0, true))
        assertEquals(Action.PING, h.check(600_000, 0, true))
        assertFalse(h.isConfirming())
        repeat(12) { assertEquals(Action.SKIP, h.check(600_001L + it, 0, true)) }
        h.reply()
        assertEquals(Action.SKIP, h.check(600_300, 600_250, false))
    }

    @Test fun foregroundReuseAndTimeoutDoNotChargeForAPreviousSocket() {
        val h = LinkHeartbeat()
        h.backgroundEntered(1)
        h.probed(3)
        h.reset()
        assertEquals(20_000L, h.dueIn(80_000, 80_000, false))
        assertEquals(5_000L, ForegroundSocketRetention.resumeBudget(true, null))
        assertEquals(4_250L, ForegroundSocketRetention.resumeBudget(true, 750))
        assertEquals(4_500L, ForegroundSocketRetention.resumeBudget(false, null))
        assertEquals(1_000L, ForegroundSocketRetention.resumeBudget(true, 9_000))
    }
}
