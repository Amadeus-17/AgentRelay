package local.deskduo.app

import local.deskduo.app.LinkHeartbeat.Action
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkHeartbeatTest {
    @Test fun queuedChecksAfterSleepCannotExpireAHealthyConnection() {
        val heartbeat = LinkHeartbeat()
        assertEquals(Action.PING, heartbeat.check(60_000, 0, true))
        assertEquals(Action.PING, heartbeat.check(600_000, 0, true))
        repeat(12) { assertEquals(Action.SKIP, heartbeat.check(600_001L + it, 0, true)) }
        heartbeat.reply()
        assertEquals(Action.SKIP, heartbeat.check(600_300, 600_250, false))
        heartbeat.probed(700_000)
        assertEquals(Action.SKIP, heartbeat.check(700_010, 600_250, false))
        assertEquals(Action.PING, heartbeat.check(715_000, 600_250, false))
        assertEquals(Action.EXPIRED, heartbeat.check(730_000, 600_250, false))
    }

    @Test fun requiresTwoConsecutiveMissingReplies() {
        val heartbeat = LinkHeartbeat()
        assertTrue(heartbeat.shouldPing())
        assertTrue(heartbeat.shouldPing())
        heartbeat.reply()
        assertTrue(heartbeat.shouldPing())
        assertTrue(heartbeat.shouldPing())
        assertFalse(heartbeat.shouldPing())
    }

    @Test fun adaptiveCadenceSkipsPingsWhileTrafficIsRecentInForegroundAndBackground() {
        val heartbeat = LinkHeartbeat()
        assertEquals(Action.SKIP, heartbeat.check(now = 19_999, lastFrameAt = 0, background = false))
        assertEquals(Action.PING, heartbeat.check(now = 20_000, lastFrameAt = 0, background = false))
        assertTrue(heartbeat.isWaiting())
        // Any inbound frame resets heartbeat state.
        heartbeat.reply()
        assertFalse(heartbeat.isWaiting())
        assertEquals(Action.SKIP, heartbeat.check(now = 35_000, lastFrameAt = 25_000, background = false))

        assertEquals(Action.SKIP, heartbeat.check(now = 45_000, lastFrameAt = 0, background = true))
        assertEquals(Action.SKIP, heartbeat.check(now = 54_999, lastFrameAt = 0, background = true))
        assertEquals(Action.PING, heartbeat.check(now = 55_000, lastFrameAt = 0, background = true))
    }

    @Test fun blockedNetworkNeverSendsPingsOrExpiresHeartbeat() {
        val heartbeat = LinkHeartbeat()
        assertEquals(Action.PING, heartbeat.check(now = 60_000, lastFrameAt = 0, background = true, networkBlocked = false))
        assertTrue(heartbeat.isWaiting())
        // Multiple Doze ticks while blocked must neither send pings nor advance misses.
        repeat(5) { tick ->
            assertEquals(
                Action.SKIP,
                heartbeat.check(now = 75_000 + tick * 15_000L, lastFrameAt = 0, background = true, networkBlocked = true),
            )
        }
        // Unblocking resets cleanly and restores 2-miss tolerance.
        heartbeat.reset()
        assertEquals(Action.PING, heartbeat.check(now = 200_000, lastFrameAt = 0, background = true, networkBlocked = false))
        assertEquals(Action.PING, heartbeat.check(now = 215_000, lastFrameAt = 0, background = true, networkBlocked = false))
        assertEquals(Action.EXPIRED, heartbeat.check(now = 230_000, lastFrameAt = 0, background = true, networkBlocked = false))
    }

    @Test fun waitingHeartbeatAdvancesMissDetectionEvenInBackground() {
        val heartbeat = LinkHeartbeat()
        assertEquals(Action.PING, heartbeat.check(now = 55_000, lastFrameAt = 0, background = true))
        assertEquals(Action.PING, heartbeat.check(now = 70_000, lastFrameAt = 50_000, background = true))
        assertEquals(Action.EXPIRED, heartbeat.check(now = 85_000, lastFrameAt = 50_000, background = true))
    }
}
