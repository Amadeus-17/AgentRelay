package local.deskduo.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskNotificationsTest {
    @Test fun usesNewChannelWithTwoVibrationPulses() {
        assertEquals("deskduo-updates-v3", TaskNotifications.TASK_CHANNEL)
        assertArrayEquals(longArrayOf(0L, 220L, 120L, 220L), TaskNotifications.vibrationPattern)
    }

    @Test fun consecutiveAlertsForOneConversationGetFreshPositiveIds() {
        val first = TaskNotifications.nextNotificationId()
        val second = TaskNotifications.nextNotificationId()
        assertTrue(first > 0 && second > 0 && first != second)
    }

    @Test fun matchesDirectAndAntigravityParentSideExtras() {
        assertTrue(matchesNotificationExtras("codex", "thr-1", null, "codex", "thr-1"))
        assertFalse(matchesNotificationExtras("codex", "thr-1", null, "antigravity", "thr-1"))
        assertTrue(matchesNotificationExtras("antigravity", "side-1", "main-1", "antigravity", "main-1"))
        assertTrue(matchesNotificationExtras("antigravity", "side-1", "main-1", "antigravity", "side-1"))
        assertFalse(matchesNotificationExtras("antigravity", "side-1", "main-1", "antigravity", "other-1"))
        // Gateway mismatch must not dismiss another host's notifications
        assertFalse(matchesNotificationExtras("codex", "thr-1", null, "codex", "thr-1", "https://host-a", "https://host-b"))
        assertTrue(matchesNotificationExtras("codex", "thr-1", null, "codex", "thr-1", "https://host-a", "https://host-a"))
    }

    @Test fun olderServerDismissalNeverCancelsNewerNotification() {
        assertTrue(shouldDismissNotification(eventAt = 1000L, dismissAt = 0L))
        assertTrue(shouldDismissNotification(eventAt = 1000L, dismissAt = 1000L))
        assertTrue(shouldDismissNotification(eventAt = 1000L, dismissAt = 1500L))
        assertFalse(shouldDismissNotification(eventAt = 2000L, dismissAt = 1500L))
    }
}
