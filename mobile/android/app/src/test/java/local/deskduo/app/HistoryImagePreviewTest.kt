package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Test

class HistoryImagePreviewTest {
    @Test
    fun computesPowerOfTwoSampleSizeWithinMaxPreviewSide() {
        assertEquals(1, historyImageSampleSize(800, 600))
        assertEquals(1, historyImageSampleSize(1600, 1200))
        assertEquals(2, historyImageSampleSize(3200, 1800))
        assertEquals(4, historyImageSampleSize(6400, 3600))
    }
}
