package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ButlerWatchWorkTest {
    private val claudeId = "20000000-0000-4000-8000-000000000011"
    private val agId = "30000000-0000-4000-8000-000000000022"

    @Test fun coversOnlyNonExpiredSubscribedTriggersAndExpiredFallsThrough() {
        var now = 1_000_000L
        val work = ButlerWatchWork { now }
        work.applySnapshot(
            JSONObject().put(
                "watches",
                JSONArray().put(
                    JSONObject()
                        .put("watchId", "task-1")
                        .put("agent", "codex")
                        .put("threadId", "thread-codex-1")
                        .put("title", "Synthetic Codex Task")
                        .put("watchEnabled", true)
                        .put("triggers", JSONArray(listOf("completed", "waiting")))
                        .put("expiresAtMs", now + 60_000L),
                ),
            ),
            now,
        )

        assertTrue(work.hasActiveWatches(now))
        assertTrue(work.covers("codex", "thread-codex-1", "completed", now))
        assertTrue(work.covers("codex", "thread-codex-1", "complete", now))
        assertTrue(work.covers("codex", "thread-codex-1", "approval", now))
        assertTrue(work.covers("codex", "thread-codex-1", "waiting", now))
        // Unsubscribed trigger does NOT suppress raw alert.
        assertFalse(work.covers("codex", "thread-codex-1", "failed", now))
        // Unwatched thread returns false.
        assertFalse(work.covers("codex", "thread-other", "completed", now))

        // After expiry, covers() and hasActiveWatches() BOTH become false -> zero 0-alert bug!
        now += 60_000L
        assertFalse(work.hasActiveWatches(now))
        assertFalse(work.covers("codex", "thread-codex-1", "completed", now))
        assertFalse(work.covers("codex", "thread-codex-1", "approval", now))
    }

    @Test fun steerProducesZeroBuzzAndAlertKeyDedupesExactlyOnceWithinLru() {
        val now = 2_000_000L
        val work = ButlerWatchWork { now }

        // Direct desktop steer NEVER produces a notification even if notify=true is mistakenly sent.
        val steerEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-steer")
            .put("agent", "codex")
            .put("threadId", "thread-s1")
            .put("title", "Synthetic Run")
            .put("reportKind", "steer")
            .put("lastSteerPreview", "secret prompt text must never buzz")
            .put("alertKey", "task-steer:steer:r1")
            .put("notify", true)
        assertNull(work.handleWatchEvent(steerEvent, now))

        // Non-notify transition (e.g. accepted/running) produces 0 buzz.
        val runningEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-s1")
            .put("agent", "codex")
            .put("threadId", "thread-s1")
            .put("title", "Synthetic Run")
            .put("reportKind", "result")
            .put("lifecycleState", "running")
            .put("alertKey", "task-s1:running:r1")
            .put("notify", false)
        assertNull(work.handleWatchEvent(runningEvent, now))

        // First real alertKey notifies once; exact duplicate alertKey is suppressed.
        val doneEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-s1")
            .put("agent", "codex")
            .put("threadId", "thread-s1")
            .put("title", "Synthetic Run\nWith Extra Text")
            .put("reportKind", "result")
            .put("alertKey", "task-s1:result:run-1")
            .put("snippet", "RAW_BODY_MUST_NOT_APPEAR")
            .put("prompt", "RAW_PROMPT_MUST_NOT_APPEAR")
            .put("notify", true)
        val first = work.handleWatchEvent(doneEvent, now)
        assertNotNull(first)
        assertEquals("completed", first!!.canonicalKind)
        assertEquals("Synthetic Run With Extra Text", first.title)
        val (notifTitle, notifText) = formatButlerWatchNotificationText(first)
        assertEquals("AgentRelay · 任务完成", notifTitle)
        assertEquals("Synthetic Run With Extra Text", notifText)
        assertFalse(notifText.contains("RAW_BODY"))
        assertFalse(notifText.contains("RAW_PROMPT"))

        // Duplicate alertKey is deduped.
        assertNull(work.handleWatchEvent(doneEvent, now + 500L))

        // Fill bounded 256 LRU set so oldest key evicts cleanly without unbounded growth.
        for (i in 1..ButlerWatchWork.MAX_CLAIMED_ALERTS) {
            val evt = JSONObject()
                .put("watchId", "task-lru")
                .put("agent", "codex")
                .put("threadId", "thread-lru")
                .put("title", "LRU $i")
                .put("reportKind", "result")
                .put("alertKey", "lru-key-$i")
                .put("notify", true)
            assertNotNull(work.handleWatchEvent(evt, now + i))
        }
        // Most recent key is still deduped; oldest key was evicted.
        val latestDup = JSONObject()
            .put("watchId", "task-lru")
            .put("agent", "codex")
            .put("threadId", "thread-lru")
            .put("title", "LRU latest")
            .put("reportKind", "result")
            .put("alertKey", "lru-key-${ButlerWatchWork.MAX_CLAIMED_ALERTS}")
            .put("notify", true)
        assertNull(work.handleWatchEvent(latestDup, now + 5000L))
    }

    @Test fun muteSilencesBothPermanentAndTimedWatchesAndSupportsUnwatchedBlockers() {
        var now = 3_000_000L
        val work = ButlerWatchWork { now }

        // Mute an unwatched Claude thread with TTL 10s.
        val scope = """["wsl","Ubuntu","dev","proj-1"]"""
        val mutedRes = work.applyMuted(
            JSONObject()
                .put("agent", "claude")
                .put("threadId", claudeId)
                .put("scope", scope)
                .put("muted", true)
                .put("ttlMs", 10_000L),
            now,
        )
        assertNotNull(mutedRes)
        assertTrue(mutedRes!!.shouldCancelSlot)
        assertTrue(mutedRes.muted)
        assertEquals(scope, mutedRes.scope)
        assertTrue(work.isMuted("claude", claudeId, now))
        // Mute-only row does not count as an active watch.
        assertFalse(work.hasActiveWatches(now))

        // Watch event while muted produces 0 buzz.
        val blockedEvt = JSONObject()
            .put("watchId", "w-claude")
            .put("agent", "claude")
            .put("threadId", claudeId)
            .put("scope", scope)
            .put("title", "Claude Scoped")
            .put("reportKind", "needs")
            .put("needsMeCategory", "approval")
            .put("alertKey", "w-claude:needs:rev-1")
            .put("notify", true)
        assertNull(work.handleWatchEvent(blockedEvt, now + 2_000L))

        // After TTL expires, mute lifts and alerts work again.
        now += 10_001L
        assertFalse(work.isMuted("claude", claudeId, now))
        val afterExpiry = work.handleWatchEvent(blockedEvt, now)
        assertNotNull(afterExpiry)
        assertEquals(scope, afterExpiry!!.scope)
        assertEquals("AgentRelay · 等待审批", formatButlerWatchNotificationText(afterExpiry).first)

        // Permanent mute (-1L) stays muted indefinitely until explicitly unmuted.
        val perm = work.applyMuted(
            JSONObject()
                .put("agent", "claude")
                .put("threadId", claudeId)
                .put("muted", true)
                .put("mutedUntilMs", -1L),
            now,
        )
        assertTrue(perm!!.shouldCancelSlot)
        assertTrue(work.isMuted("claude", claudeId, now + 999_999_999L))

        val unmuted = work.applyMuted(
            JSONObject()
                .put("agent", "claude")
                .put("threadId", claudeId)
                .put("muted", false),
            now + 100L,
        )
        assertFalse(unmuted!!.shouldCancelSlot)
        assertFalse(work.isMuted("claude", claudeId, now + 100L))
    }

    @Test fun antigravityWatchNotificationAndDirectFrameRoutingAndScopeValidation() {
        val now = 4_000_000L
        val work = ButlerWatchWork { now }

        val agEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-ag-1")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("title", "Synthetic AG Run")
            .put("reportKind", "needs")
            .put("needsMeCategory", "decision")
            .put("watchEnabled", true)
            .put("triggers", JSONArray(listOf("completed", "waiting", "failed", "disconnected")))
            .put("expiresAtMs", now + 60_000L)
            .put("alertKey", "task-ag-1:needs:v2")
            .put("notify", true)

        val notif = work.handleWatchEvent(agEvent, now)
        assertNotNull(notif)
        assertEquals("antigravity", notif!!.provider)
        assertEquals(agId, notif.threadId)
        assertEquals("AgentRelay · 需要你决定", formatButlerWatchNotificationText(notif).first)
        assertTrue(work.hasActiveWatches(now))

        // Gateway disconnected event (reportKind='failed', canonicalKind='disconnected') maps to disconnected label.
        val discEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-ag-1")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("title", "Synthetic AG Run")
            .put("reportKind", "failed")
            .put("canonicalKind", "disconnected")
            .put("trigger", "disconnected")
            .put("alertKey", "task-ag-1:failed:disc_1")
            .put("notify", true)
        val discNotif = work.handleWatchEvent(discEvent, now + 50L)
        assertNotNull(discNotif)
        assertEquals("disconnected", discNotif!!.canonicalKind)
        assertEquals("AgentRelay · 连接中断（未自动重发）", formatButlerWatchNotificationText(discNotif).first)

        // Gateway butler.watch.muted with unwatched=true removes watch and cancels slot.
        val unwatched = work.applyMuted(
            JSONObject()
                .put("type", "butler.watch.muted")
                .put("watchId", "task-ag-1")
                .put("agent", "antigravity")
                .put("threadId", agId)
                .put("unwatched", true),
            now + 100L,
        )
        assertNotNull(unwatched)
        assertTrue(unwatched!!.removed)
        assertTrue(unwatched.shouldCancelSlot)
        assertFalse(work.hasActiveWatches(now + 100L))

        // Direct WS frame routing dispatches butler.watch.* in BOTH foreground and background, cursor-free.
        for (watchType in listOf("butler.watch.event", "butler.watch.snapshot", "butler.watch.muted")) {
            val frame = JSONObject().put("type", watchType).put("epoch", "e-stray").put("sequence", 7)
            assertEquals(
                DirectButlerFrameDisposition.DISPATCH_WATCH_AND_FORWARD_FOREGROUND,
                routeDirectButlerSocketFrame(frame, uiForeground = true),
            )
            assertEquals(
                DirectButlerFrameDisposition.DISPATCH_WATCH_BACKGROUND_ONLY,
                routeDirectButlerSocketFrame(frame, uiForeground = false),
            )
        }
        // butler.progress remains strictly foreground-only.
        val progress = JSONObject().put("type", "butler.progress").put("requestId", "req_12345678")
        assertEquals(DirectButlerFrameDisposition.FORWARD_FOREGROUND_ONLY, routeDirectButlerSocketFrame(progress, true))
        assertEquals(DirectButlerFrameDisposition.DROP, routeDirectButlerSocketFrame(progress, false))

        // NotificationConversation backward compatibility + scope validation.
        assertTrue(NotificationConversation("https://gw", "antigravity", agId).isValid())
        assertTrue(NotificationConversation("https://gw", "claude", claudeId, """["wsl","Ubuntu"]""").isValid())
        assertFalse(NotificationConversation("https://gw", "claude", claudeId, "x".repeat(513)).isValid())

        work.clear()
        assertFalse(work.hasActiveWatches(now))
    }

    @Test fun watchEventWithMutedBooleanWithoutMutedUntilMsPreservesTimedMuteInsteadOfPermanentClobber() {
        var now = 5_000_000L
        val work = ButlerWatchWork { now }

        // Establish a watched thread with a timed mute expiring in 10 seconds.
        work.applySnapshot(
            JSONObject().put(
                "watches",
                JSONArray().put(
                    JSONObject()
                        .put("watchId", "task-timed")
                        .put("agent", "codex")
                        .put("threadId", "thread-timed-1")
                        .put("title", "Timed Mute Thread")
                        .put("watchEnabled", true)
                        .put("triggers", JSONArray(listOf("completed", "waiting")))
                        .put("expiresAtMs", now + 300_000L)
                        .put("muted", true)
                        .put("mutedUntilMs", now + 10_000L),
                ),
            ),
            now,
        )
        assertTrue(work.isMuted("codex", "thread-timed-1", now))

        // Steer and state events carry muted=true WITHOUT mutedUntilMs; timed mute must NOT become PERMANENT_MUTE.
        val steerNoUntil = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-timed")
            .put("agent", "codex")
            .put("threadId", "thread-timed-1")
            .put("reportKind", "steer")
            .put("muted", true)
            .put("notify", false)
        assertNull(work.handleWatchEvent(steerNoUntil, now + 1_000L))

        val stateNoUntil = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-timed")
            .put("agent", "codex")
            .put("threadId", "thread-timed-1")
            .put("reportKind", "state")
            .put("lifecycleState", "running")
            .put("muted", true)
            .put("notify", false)
        assertNull(work.handleWatchEvent(stateNoUntil, now + 2_000L))

        // Still muted before original expiry, and unmuted right after original 10s expiry.
        assertTrue(work.isMuted("codex", "thread-timed-1", now + 9_999L))
        assertFalse(work.isMuted("codex", "thread-timed-1", now + 10_001L))

        // Explicit mutedUntilMs on a subsequent watch event is honored accurately.
        now += 15_000L
        val explicitTimed = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "task-timed")
            .put("agent", "codex")
            .put("threadId", "thread-timed-1")
            .put("reportKind", "state")
            .put("lifecycleState", "running")
            .put("muted", true)
            .put("mutedUntilMs", now + 20_000L)
            .put("notify", false)
        assertNull(work.handleWatchEvent(explicitTimed, now))
        assertTrue(work.isMuted("codex", "thread-timed-1", now + 19_999L))
        assertFalse(work.isMuted("codex", "thread-timed-1", now + 20_001L))
    }
}
