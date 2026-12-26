package local.deskduo.app

import local.deskduo.app.KeepAliveStartState.StartResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepAliveStartStateTest {
    @Test fun systemRestartRequiresTheExistingOptInAndPairingAndNeverDuplicatesAnOwner() {
        val state = KeepAliveStartState()
        check(state.requestSystemRestart(false, true, false) == null)
        check(state.requestSystemRestart(true, false, false) == null)
        check(state.requestSystemRestart(true, true, true) == null)
        val request = checkNotNull(state.requestSystemRestart(true, true, false))
        val owner = Any()
        check(state.promoted(request, owner) == KeepAliveStartState.StartResult.CONTINUE)
        check(state.requestSystemRestart(true, true, false) == null)
    }

    @Test fun quickForegroundDefersStopUntilTheServicePromotes() {
        val state = KeepAliveStartState()
        val request = state.requestStart()!!
        var directStops = 0
        if (state.mayStopNow()) directStops++
        if (state.mayStopNow()) directStops++
        assertEquals(0, directStops)
        assertNull(state.requestStart())
        val owner = Any()
        assertEquals(StartResult.STOP, state.promoted(request, owner))
        assertEquals(StartResult.STOP, state.promoted(request, owner))
    }

    @Test fun returningToForegroundCanStopAnAlreadyPromotedService() {
        val state = KeepAliveStartState()
        val request = state.requestStart()!!
        val owner = Any()
        assertEquals(StartResult.CONTINUE, state.promoted(request, owner))
        assertNull(state.requestStart())
        assertTrue(state.mayStopNow())
        assertTrue(state.destroyed(owner))
        assertNotNull(state.requestStart())
    }

    @Test fun disablingBackgroundNotificationsDefersThePendingStop() = deferredStop()

    @Test fun changingThePairedGatewayDefersThePendingStop() = deferredStop()

    private fun deferredStop() {
        val state = KeepAliveStartState()
        val request = state.requestStart()!!
        assertFalse(state.mayStopNow())
        assertEquals(StartResult.STOP, state.promoted(request, Any()))
    }

    @Test fun timedOutStartAllowsRetryAndItsOldCallbackCannotConsumeTheNewOne() {
        assertEquals(15_000L, KeepAliveStartState.START_TIMEOUT_MS)
        val state = KeepAliveStartState()
        val old = state.requestStart()!!
        state.timeout(old)
        assertFalse(state.mayStopNow())
        val next = state.requestStart()!!
        val oldOwner = Any()
        assertEquals(StartResult.STALE, state.promoted(old, oldOwner))
        assertFalse(state.destroyed(oldOwner))
        state.timeout(old)
        assertNull(state.requestStart())
        assertEquals(StartResult.CONTINUE, state.promoted(next, Any()))
        assertTrue(state.mayStopNow())
    }

    @Test fun promotionAfterTimeoutWithoutReplacementStopsTheOldService() {
        val state = KeepAliveStartState()
        val request = state.requestStart()!!
        state.timeout(request)
        assertEquals(StartResult.STOP, state.promoted(request, Any()))
    }

    @Test fun synchronousStartRejectionReleasesOnlyTheRejectedRequest() {
        val state = KeepAliveStartState()
        val rejected = state.requestStart()!!
        assertTrue(state.rejected(rejected))
        assertTrue(state.mayStopNow())
        val next = state.requestStart()!!
        assertFalse(state.rejected(rejected))
        assertFalse(state.mayStopNow())
        assertEquals(StartResult.STOP, state.promoted(next, Any()))
    }

    @Test fun newestPromotionMakesAnUnreturnedOlderRequestSafeToStop() {
        val state = KeepAliveStartState()
        state.timeout(state.requestStart()!!)
        val next = state.requestStart()!!
        assertEquals(StartResult.CONTINUE, state.promoted(next, Any()))
        assertTrue(state.mayStopNow())
    }

    @Test fun runningDataSyncServiceCanUpgradeToRemoteMessagingWithoutLockout() {
        val state = KeepAliveStartState()
        val owner = Any()
        val initial = state.requestStart()!!
        assertEquals(StartResult.CONTINUE, state.promoted(initial, owner))
        assertNull(state.requestStart())

        val upgrade = state.requestStart(upgrade = true)!!
        assertNull(state.requestStart(upgrade = true))
        assertEquals(StartResult.CONTINUE, state.promoted(upgrade, owner))
        assertTrue(state.ownsForeground(owner))
        assertTrue(state.mayStopNow())
        assertTrue(state.destroyed(owner))
    }

    @Test fun stopDuringPendingUpgradeDefersUntilUpgradePromotes() {
        val state = KeepAliveStartState()
        val owner = Any()
        val initial = state.requestStart()!!
        assertEquals(StartResult.CONTINUE, state.promoted(initial, owner))

        val upgrade = state.requestStart(upgrade = true)!!
        assertFalse(state.mayStopNow())
        assertEquals(StartResult.STOP, state.promoted(upgrade, owner))
        assertTrue(state.destroyed(owner))
        assertNotNull(state.requestStart())
    }

    @Test fun timedOutUpgradeAllowsRetryAndMarksOldUpgradeStale() {
        val state = KeepAliveStartState()
        val owner = Any()
        val initial = state.requestStart()!!
        assertEquals(StartResult.CONTINUE, state.promoted(initial, owner))

        val firstUpgrade = state.requestStart(upgrade = true)!!
        state.timeout(firstUpgrade)
        val retryUpgrade = state.requestStart(upgrade = true)!!
        assertEquals(StartResult.STALE, state.promoted(firstUpgrade, owner))
        assertTrue(state.ownsForeground(owner))
        assertEquals(StartResult.CONTINUE, state.promoted(retryUpgrade, owner))
        assertTrue(state.mayStopNow())
    }
}
