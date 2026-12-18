package local.deskduo.app

import org.junit.Assert.*
import org.junit.Test

class PhoneBoundsTest {
    @Test fun websocketLimitCountsUtf8NotOnlyUtf16CodeUnits() {
        assertTrue(phoneFrameWithinLimit("x".repeat(1_048_577)))
        assertFalse(phoneFrameWithinLimit("x".repeat(MAX_PHONE_INBOUND_FRAME + 1)))
        assertFalse(phoneFrameWithinLimit("中".repeat(MAX_PHONE_INBOUND_FRAME / 2)))
    }
    @Test fun imageDecodeSampleBoundsTheResultBeforeAllocation() {
        assertEquals(1, historyImageSampleSize(1200, 800))
        assertEquals(4, historyImageSampleSize(4096, 4096))
        assertEquals(8, historyImageSampleSize(8192, 1000))
        assertThrows(IllegalArgumentException::class.java) { historyImageSampleSize(8192, 8192) }
    }
}
