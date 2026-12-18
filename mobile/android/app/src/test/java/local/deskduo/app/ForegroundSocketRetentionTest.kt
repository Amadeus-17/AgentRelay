package local.deskduo.app

import local.deskduo.app.ForegroundSocketRetention.Resume
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ForegroundSocketRetentionTest {
    @Test fun shortBackgroundReusesASocketWithRecentData() {
        val retention = ForegroundSocketRetention()
        retention.background(10_000)
        retention.foreground(15_000)
        assertEquals(Resume.REUSE, retention.resume(true, 14_400, 15_001))
    }

    @Test fun shortBackgroundPingsAnOlderSocketBeforeReusingIt() {
        val retention = ForegroundSocketRetention()
        retention.background(10_000)
        retention.foreground(15_000)
        assertEquals(Resume.PING, retention.resume(true, 10_000, 15_000))
        assertEquals(Resume.REUSE, retention.resume(true, 15_120, 15_120))
    }

    @Test fun aPromotedMessagingServiceKeepsAnOlderSocketEligibleButStillRequiresFreshProof() {
        val retention = ForegroundSocketRetention()
        retention.background(10_000)
        retention.foreground(100_000)
        assertEquals(Resume.PING, retention.resume(true, 97_000, 100_000))
        assertEquals(Resume.REUSE, retention.resume(true, 99_500, 100_000))
        assertEquals(Resume.RESELECT, retention.resume(false, 99_500, 100_000))
    }

    @Test fun aDeadSocketAfterShortBackgroundRequiresRouteSelection() {
        val retention = ForegroundSocketRetention()
        retention.background(10_000)
        retention.foreground(15_000)
        assertEquals(Resume.RESELECT, retention.resume(false, 14_900, 15_000))
    }

    @Test fun longBackgroundKeepsTheSocketWhileThereIsAnOwnerAndProbesOnlyIfStale() {
        val retention = ForegroundSocketRetention()
        retention.background(10_000)
        assertFalse(retention.shouldRelease(bridgeAttached = true, serviceActive = false))
        assertFalse(retention.shouldRelease(bridgeAttached = false, serviceActive = true))
        assertTrue(retention.shouldRelease(bridgeAttached = false, serviceActive = false))
        assertEquals(600_000L, retention.foreground(610_000))
        assertEquals(Resume.REUSE, retention.resume(true, 609_999, 610_000))
        assertEquals(Resume.PING, retention.resume(true, 10_000, 610_000))
        assertEquals(Resume.RESELECT, retention.resume(false, 609_999, 610_000))
        assertFalse(retention.shouldRelease(bridgeAttached = false, serviceActive = false))
    }

    @Test fun freshWindowAndPingTimeoutAreSeparatedForCellularWakeups() {
        assertEquals(3_000L, ForegroundSocketRetention.FRESH_MS)
        assertEquals(4_500L, ForegroundSocketRetention.PING_TIMEOUT_MS)
        val retention = ForegroundSocketRetention()
        retention.background(10_000)
        assertEquals(5_000L, retention.foreground(15_000))
        assertEquals(Resume.REUSE, retention.resume(true, 12_001, 15_000))
        assertEquals(Resume.PING, retention.resume(true, 12_000, 15_000))
    }

    @Test fun foregroundDurationIsZeroWhenNotBackgroundedAndBackgroundEpochTracksOwnership() {
        val retention = ForegroundSocketRetention()
        assertEquals(0L, retention.foreground(5_000))
        val bgEpoch = retention.background(10_000)
        assertTrue(retention.isCurrentBackground(bgEpoch))
        assertFalse(retention.isCurrentBackground(bgEpoch - 1))
        assertEquals(2_500L, retention.foreground(12_500))
        assertFalse(retention.isCurrentBackground(bgEpoch))
    }

    @Test fun aPreviousPauseAndResumeCannotAffectTheNewestLifecycle() {
        val retention = ForegroundSocketRetention()
        val first = retention.background(10_000)
        retention.foreground(15_000)
        val firstResume = retention.epoch()
        val second = retention.background(16_000)
        assertFalse(retention.isCurrentBackground(first))
        assertTrue(retention.isCurrentBackground(second))
        retention.foreground(77_000)
        assertFalse(retention.isCurrentForeground(firstResume))
        assertTrue(retention.isCurrentForeground(retention.epoch()))
    }
}
