package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepAliveStartStateTest {
    @Test
    fun defersStopUntilStartForegroundPromotionCompletes() {
        val state = KeepAliveStartState()
        val req = state.requestStart()
        assertNotNull(req)
        assertNull(state.requestStart())

        // Service is not promoted yet: caller must NOT call stopService() immediately.
        assertFalse(state.mayStopNow())

        // Once onStartCommand promotes the service, it receives STOP and cleans up safely.
        val owner = Any()
        assertEquals(KeepAliveStartState.StartResult.STOP, state.promoted(req!!, owner))
        assertTrue(state.destroyed(owner))
        assertTrue(state.mayStopNow())
    }

    @Test
    fun continuesWhenUninterruptedAndRejectsStaleRequest() {
        val state = KeepAliveStartState()
        val req = state.requestStart()!!
        val owner = Any()
        assertEquals(KeepAliveStartState.StartResult.CONTINUE, state.promoted(req, owner))
        assertEquals(KeepAliveStartState.StartResult.STALE, state.promoted(req + 99, Any()))
        assertTrue(state.ownsForeground(owner))
        assertTrue(state.destroyed(owner))
    }

    @Test
    fun timeoutReleasesGateAndMarksExpiredPromotionAsStop() {
        val state = KeepAliveStartState()
        val req = state.requestStart()!!
        state.timeout(req)
        assertEquals(KeepAliveStartState.StartResult.STOP, state.promoted(req, Any()))
    }
}
