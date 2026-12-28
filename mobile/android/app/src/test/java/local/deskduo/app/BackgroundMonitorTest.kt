package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BackgroundMonitorTest {
    private val gateway = "https://192.168.1.50:4547"
    private val claudeId = "20000000-0000-4000-8000-000000000042"
    private val agId = "30000000-0000-4000-8000-000000000099"

    private fun codexThreadRow(id: String, name: String = "Synthetic Codex") = JSONObject()
        .put("id", id)
        .put("name", name)
        .put("status", JSONObject().put("type", "active"))

    private fun codexTurn(id: String, turnId: String, status: String) = JSONObject()
        .put("type", "event")
        .put("method", if (status == "inProgress") "turn/started" else "turn/completed")
        .put("params", JSONObject().put("threadId", id).put("turn", JSONObject().put("id", turnId).put("status", status)))

    private fun claudeRow(id: String, status: String, seq: Int) = JSONObject()
        .put("provider", "claude")
        .put(
            "conversation",
            JSONObject()
                .put("id", id)
                .put("status", status)
                .put("title", "Synthetic Claude")
                .put("updatedAt", "2026-01-01T00:00:${seq.toString().padStart(2, '0')}.000Z")
                .put("revision", "rev-$seq"),
        )

    @Test fun watchedCodexAndClaudeSuppressRawBuzzWhileExpiredWatchFallsThrough() {
        var now = 10_000_000L
        val coordinator = BackgroundAlertCoordinator(clock = { now })
        coordinator.switchSession(gateway)

        // Register watched Codex & Claude threads via butler.watch.snapshot.
        val scope = """["wsl","Ubuntu","u","proj"]"""
        val snapshot = JSONObject()
            .put("type", "butler.watch.snapshot")
            .put(
                "watches",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("watchId", "w-codex")
                            .put("agent", "codex")
                            .put("threadId", "codex-t1")
                            .put("title", "Synthetic Codex")
                            .put("watchEnabled", true)
                            .put("triggers", JSONArray(listOf("completed", "waiting")))
                            .put("expiresAtMs", now + 60_000L),
                    )
                    .put(
                        JSONObject()
                            .put("watchId", "w-claude")
                            .put("agent", "claude")
                            .put("threadId", claudeId)
                            .put("scope", scope)
                            .put("title", "Synthetic Claude")
                            .put("watchEnabled", true)
                            .put("triggers", JSONArray(listOf("completed", "waiting")))
                            .put("expiresAtMs", now + 60_000L),
                    ),
            )
        val (snapHandled, snapActions) = coordinator.handleButlerWatchFrame(snapshot, true, { _, _ -> false }, now)
        assertTrue(snapHandled)
        assertTrue(snapActions.isEmpty())
        assertTrue(coordinator.hasActiveMonitorWork(now))

        // 1. Raw Codex completion on watched thread is suppressed (0 raw notifications).
        coordinator.work.applyThread(codexThreadRow("codex-t1"))
        coordinator.work.applyFrame(codexTurn("codex-t1", "turn-1", "inProgress"))
        val codexRawEvents = coordinator.work.applyFrame(codexTurn("codex-t1", "turn-1", "completed"))
        assertEquals(1, codexRawEvents.size)
        val codexRawPosts = coordinator.planRawDelivery("codex", codexRawEvents, true, { _, _ -> false }, now)
        assertTrue("Watched Codex thread must suppress raw completion buzz", codexRawPosts.isEmpty())

        // Butler watch event fires strictly 1x notification on the exact same slot tag.
        val codexWatchEvt = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-codex")
            .put("agent", "codex")
            .put("threadId", "codex-t1")
            .put("title", "Synthetic Codex")
            .put("reportKind", "result")
            .put("alertKey", "w-codex:result:turn-1")
            .put("notify", true)
        val (_, codexWatchActions) = coordinator.handleButlerWatchFrame(codexWatchEvt, true, { _, _ -> false }, now)
        assertEquals(1, codexWatchActions.size)
        val codexPost = codexWatchActions.single() as BackgroundAlertAction.PostButlerWatch
        assertEquals(taskSlotTag(gateway, "codex", "codex-t1"), codexPost.slotTag)
        assertFalse("First alert in slot buzzes", codexPost.onlyAlertOnce)

        // Duplicate alertKey produces 0 alerts.
        val (_, codexDupActions) = coordinator.handleButlerWatchFrame(codexWatchEvt, true, { _, _ -> false }, now + 500L)
        assertTrue(codexDupActions.isEmpty())

        // 2. Raw Claude approval on watched thread is suppressed; Butler watch delivers with scope.
        coordinator.claude.applyPayload(claudeRow(claudeId, "running", 1))
        val claudeRawEvents = coordinator.claude.applyPayload(claudeRow(claudeId, "waiting", 2))
        assertEquals(1, claudeRawEvents.size)
        assertTrue(coordinator.planRawDelivery("claude", claudeRawEvents, true, { _, _ -> false }, now).isEmpty())

        val claudeWatchEvt = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-claude")
            .put("agent", "claude")
            .put("threadId", claudeId)
            .put("scope", scope)
            .put("title", "Synthetic Claude")
            .put("reportKind", "needs")
            .put("needsMeCategory", "approval")
            .put("alertKey", "w-claude:needs:rev-2")
            .put("notify", true)
        val (_, claudeWatchActions) = coordinator.handleButlerWatchFrame(claudeWatchEvt, true, { _, _ -> false }, now)
        assertEquals(1, claudeWatchActions.size)
        val claudePost = claudeWatchActions.single() as BackgroundAlertAction.PostButlerWatch
        assertEquals(scope, claudePost.notification.scope)
        assertEquals(taskSlotTag(gateway, "claude", claudeId), claudePost.slotTag)
        assertFalse(claudePost.onlyAlertOnce)

        // 3. After watch expires, raw Codex completion MUST fall through (zero 0-alert regression!).
        now += 65_000L
        assertFalse(coordinator.butlerWatch.hasActiveWatches(now))
        coordinator.work.applyFrame(codexTurn("codex-t1", "turn-2", "inProgress"))
        val expiredRawEvents = coordinator.work.applyFrame(codexTurn("codex-t1", "turn-2", "completed"))
        val expiredRawPosts = coordinator.planRawDelivery("codex", expiredRawEvents, true, { _, _ -> false }, now)
        assertEquals("Expired watch must fall through to raw Codex alert", 1, expiredRawPosts.size)
        assertFalse("After >60s window elapsed, raw alert may buzz again", expiredRawPosts.single().onlyAlertOnce)
    }

    @Test fun sixtySecondCoalesceGuardPreventsDoubleBuzzOnRaceBetweenRawAndWatch() {
        var now = 20_000_000L
        val coordinator = BackgroundAlertCoordinator(clock = { now })
        coordinator.switchSession(gateway)

        // Thread is unwatched initially -> raw Codex completion fires & buzzes (onlyAlertOnce = false).
        coordinator.work.applyThread(codexThreadRow("codex-race"))
        coordinator.work.applyFrame(codexTurn("codex-race", "turn-r1", "inProgress"))
        val rawEvents = coordinator.work.applyFrame(codexTurn("codex-race", "turn-r1", "completed"))
        val rawPosts = coordinator.planRawDelivery("codex", rawEvents, true, { _, _ -> false }, now)
        assertEquals(1, rawPosts.size)
        assertFalse(rawPosts.single().onlyAlertOnce)

        // 5 seconds later, a racing Butler watch event arrives on the EXACT same slot -> onlyAlertOnce = true!
        now += 5_000L
        val raceWatchEvt = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-race")
            .put("agent", "codex")
            .put("threadId", "codex-race")
            .put("title", "Race Thread")
            .put("reportKind", "result")
            .put("alertKey", "w-race:result:turn-r1")
            .put("notify", true)
        val (_, watchActions) = coordinator.handleButlerWatchFrame(raceWatchEvt, true, { _, _ -> false }, now)
        assertEquals(1, watchActions.size)
        val watchPost = watchActions.single() as BackgroundAlertAction.PostButlerWatch
        assertEquals(rawPosts.single().slotTag, watchPost.slotTag)
        assertTrue("Racing alert within 60s must set onlyAlertOnce=true", watchPost.onlyAlertOnce)

        // After 60s elapses from initial buzz, a new distinct alertKey is allowed to buzz again.
        now += 56_000L
        val laterEvt = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-race")
            .put("agent", "codex")
            .put("threadId", "codex-race")
            .put("title", "Race Thread")
            .put("reportKind", "needs")
            .put("alertKey", "w-race:needs:req-2")
            .put("notify", true)
        val (_, laterActions) = coordinator.handleButlerWatchFrame(laterEvt, true, { _, _ -> false }, now)
        assertEquals(1, laterActions.size)
        assertFalse((laterActions.single() as BackgroundAlertAction.PostButlerWatch).onlyAlertOnce)
    }

    @Test fun steerProducesZeroBuzzMuteCancelsSlotAndBlocksRawAndWatchAndAntigravityWorksAndSessionNullClears() {
        var now = 30_000_000L
        val coordinator = BackgroundAlertCoordinator(clock = { now })
        coordinator.switchSession(gateway)

        // Antigravity background watch triggers notification AND counts toward hasActiveMonitorWork().
        val agEvt = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-ag")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("title", "AG Background Task")
            .put("reportKind", "result")
            .put("watchEnabled", true)
            .put("triggers", JSONArray(listOf("completed", "waiting", "failed", "disconnected")))
            .put("expiresAtMs", now + 120_000L)
            .put("alertKey", "w-ag:result:r1")
            .put("notify", true)
        val (_, agActions) = coordinator.handleButlerWatchFrame(agEvt, true, { _, _ -> false }, now)
        assertEquals(1, agActions.size)
        val agPost = agActions.single() as BackgroundAlertAction.PostButlerWatch
        assertEquals("antigravity", agPost.notification.provider)
        assertEquals(agId, agPost.notification.threadId)
        assertTrue(coordinator.hasActiveMonitorWork(now))

        // Steer event on watched AG thread produces 0 buzz.
        val steerEvt = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-ag")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("reportKind", "steer")
            .put("lastSteerPreview", "desktop user steered directly")
            .put("alertKey", "w-ag:steer:r2")
            .put("notify", true)
        val (_, steerActions) = coordinator.handleButlerWatchFrame(steerEvt, true, { _, _ -> false }, now + 100L)
        assertTrue(steerActions.isEmpty())

        // Mute immediately cancels active slot AND blocks both watch and raw alerts.
        val muteFrame = JSONObject()
            .put("type", "butler.watch.muted")
            .put("watchId", "w-ag")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("muted", true)
            .put("mutedUntilMs", -1L)
        val (_, muteActions) = coordinator.handleButlerWatchFrame(muteFrame, true, { _, _ -> false }, now + 200L)
        assertEquals(1, muteActions.size)
        val cancel = muteActions.single() as BackgroundAlertAction.CancelSlot
        assertEquals(taskSlotTag(gateway, "antigravity", agId), cancel.slotTag)

        val blockedAg = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-ag")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("reportKind", "failed")
            .put("alertKey", "w-ag:failed:r3")
            .put("notify", true)
        assertTrue(coordinator.handleButlerWatchFrame(blockedAg, true, { _, _ -> false }, now + 300L).second.isEmpty())

        // Also mute a Codex thread and confirm raw Codex buzz is suppressed even if not watched.
        val muteCodex = JSONObject()
            .put("type", "butler.watch.muted")
            .put("agent", "codex")
            .put("threadId", "codex-muted")
            .put("muted", true)
            .put("mutedUntilMs", now + 60_000L)
        val (_, codexMuteCancel) = coordinator.handleButlerWatchFrame(muteCodex, true, { _, _ -> false }, now + 400L)
        assertEquals(1, codexMuteCancel.size)
        coordinator.work.applyThread(codexThreadRow("codex-muted"))
        coordinator.work.applyFrame(codexTurn("codex-muted", "tm-1", "inProgress"))
        val mutedRawEvents = coordinator.work.applyFrame(codexTurn("codex-muted", "tm-1", "completed"))
        assertEquals(1, mutedRawEvents.size)
        assertTrue(coordinator.planRawDelivery("codex", mutedRawEvents, true, { _, _ -> false }, now + 500L).isEmpty())

        // session(null) clears watches, cancels tracked slots, and drops hasActiveMonitorWork() to false.
        val (changed, sessionCancels) = coordinator.switchSession(null)
        assertTrue(changed)
        assertEquals(2, sessionCancels.size)
        assertTrue(sessionCancels.any { it.provider == "antigravity" && it.threadId == agId })
        assertTrue(sessionCancels.any { it.provider == "codex" && it.threadId == "codex-muted" })
        assertFalse(coordinator.butlerWatch.hasActiveWatches(now + 600L))
        assertFalse(coordinator.hasActiveMonitorWork(now + 600L))
    }
}
