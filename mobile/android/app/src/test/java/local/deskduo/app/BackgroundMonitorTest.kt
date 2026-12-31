package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test

class BackgroundMonitorTest {
    @Test fun liveAndReplayedItemsClaimOneKey() {
        val item = JSONObject("""{"provider":"codex","conversationId":"pc","revision":"t","title":"Task","kind":"completed","at":123}""")
        val keys = JSONArray()
        var posts = 0
        repeat(2) {
            val at = deliverSingle("https://desktop", item, { false }, { claimNotification(keys, it) }, { _, _ -> false }) { _, _, _ -> posts++ }
            assertEquals(123L, at)
        }
        assertEquals(1, keys.length())
        assertEquals("codex:pc:t", keys.getString(0))
        assertEquals(1, posts)
    }

    @Test fun approvalClaimsAreSharedAcrossServerRequestsLiveEventsAndCatchupInEitherOrder() {
        val item = JSONObject("""{"provider":"codex","conversationId":"pc","revision":"desktop:7","title":"Task","kind":"approval","at":123}""")
        val request = JSONObject("""{"type":"server.request","requestId":"desktop:7","method":"item/tool/requestUserInput","params":{"threadId":"pc"}}""")
        for (requestFirst in listOf(true, false)) {
            val work = CodexWork()
            work.applyThread(JSONObject().put("id", "pc"))
            val keys = JSONArray()
            val posts = mutableListOf<BackgroundEvent>()
            fun liveRequest() {
                val event = work.applyFrame(request).single()
                if (claimNotification(keys, event.notificationKey())) posts.add(event)
            }
            fun notification() {
                val at = deliverSingle("https://desktop", item, work::muted, { claimNotification(keys, it) },
                    { _, _ -> false }) { event, title, provider ->
                    assertEquals("codex", provider)
                    assertEquals("Task", title)
                    posts.add(event)
                }
                assertEquals(123L, at)
            }
            if (requestFirst) liveRequest()
            notification()
            if (!requestFirst) liveRequest()
            notification()
            assertEquals(listOf(BackgroundEvent("approval", "desktop:7", "pc")), posts)
            assertEquals(1, keys.length())
            assertEquals("approval:pc:desktop:7", keys.getString(0))
        }
    }

    @Test fun approvalsRespectMuteAndVisibleThreadFilters() {
        val item = JSONObject("""{"provider":"codex","conversationId":"pc","revision":"r","title":"Task","kind":"approval","at":123}""")
        for (muted in listOf(true, false)) {
            assertEquals(123L, deliverSingle("https://desktop", item, { muted }, { true }, { _, _ -> !muted }) {
                _, _, _ -> error("Muted or visible approvals must stay silent")
            })
        }
    }

    @Test fun remoteWorkSurvivesMissingCountUntilIdle() {
        BackgroundMonitor.updateServerActiveCount(2)
        assertTrue(BackgroundMonitor.hasActiveWork())
        BackgroundMonitor.updateServerActiveCount(-1)
        assertTrue(BackgroundMonitor.hasActiveWork())
        BackgroundMonitor.updateServerActiveCount(0)
        assertEquals(false, BackgroundMonitor.hasActiveWork())
    }

    @Test fun firstSyncSeedsServerTimeWithoutDeliveringHistory() {
        assertEquals(0L, recentNotificationSince(null))
        val cursor = reconcileNotificationCursor(null, 100_000L, seedOnly = true) {
            error("Historical notifications must not be delivered")
        }
        assertEquals(100_000L, cursor)
    }

    @Test fun fastPhoneDoesNotSkipNextCompletion() {
        val serverNow = 100_000L
        val phoneNow = serverNow + 30_000L
        val completion = serverNow + 1000L
        val since = recentNotificationSince(serverNow)
        assertEquals(95_000L, since)
        assertTrue(completion < phoneNow - 5000L)
        val delivered = mutableListOf<Long>()
        val cursor = reconcileNotificationCursor(serverNow, 102_000L, seedOnly = false) {
            if (completion > since) delivered.add(completion)
            delivered.maxOrNull() ?: 0L
        }
        assertEquals(listOf(completion), delivered)
        assertEquals(102_000L, cursor)
        assertEquals(103_000L, reconcileNotificationCursor(cursor, 101_000L, false) { 103_000L })
        assertEquals(cursor, reconcileNotificationCursor(cursor, 101_000L, false) { 0L })
        assertEquals(0L, recentNotificationSince(100L))
    }

    @Test fun localDismissDoesNotPoisonServerTimestampsUnderClockSkew() {
        val dismissedAt = mutableMapOf<String, Long>()
        // Local UI dismiss (at = 0L) must not record phone clock into dismissedAt
        recordServerDismissal(dismissedAt, "antigravity:conv-1", 0L)
        assertFalse(isDismissedItem(dismissedAt, "antigravity:conv-1", 100_000L))
        // Authoritative server dismiss at 100_000 suppresses events <= 100_000, not newer completions
        recordServerDismissal(dismissedAt, "antigravity:conv-1", 100_000L)
        assertTrue(isDismissedItem(dismissedAt, "antigravity:conv-1", 99_500L))
        assertTrue(isDismissedItem(dismissedAt, "antigravity:conv-1", 100_000L))
        assertFalse(isDismissedItem(dismissedAt, "antigravity:conv-1", 100_500L))
    }

    @Test fun reconcileProviderRunsHydratesAndDropsStaleWithoutErasingFreshLocalRuns() {
        val runs = mutableMapOf("antigravity:stale" to "rev-old", "claude:fresh" to "rev-new")
        val observedAt = mutableMapOf("antigravity:stale" to 100L, "claude:fresh" to 250L)
        val changed = reconcileProviderRuns(
            runs = runs,
            observedAt = observedAt,
            serverKeys = setOf("antigravity:collab-running"),
            fetchStartedAt = 200L,
        )
        assertTrue(changed)
        assertEquals(setOf("claude:fresh", "antigravity:collab-running"), runs.keys)
        assertEquals(SERVER_RUN_PLACEHOLDER, runs["antigravity:collab-running"])
        assertFalse(observedAt.containsKey("antigravity:stale"))
        val unchanged = reconcileProviderRuns(
            runs = runs,
            observedAt = observedAt,
            serverKeys = setOf("antigravity:collab-running"),
            fetchStartedAt = 200L,
        )
        assertFalse(unchanged)
    }
}
