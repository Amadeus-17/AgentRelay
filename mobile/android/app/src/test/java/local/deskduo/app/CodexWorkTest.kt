package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class CodexWorkTest {
    @Test fun independentSocketTimeouts() {
        val ws = newGatewayWebSocketClient()
        assertEquals(0, ws.readTimeoutMillis)
        assertEquals(25000, ws.pingIntervalMillis)
        val http = newGatewayHttpClient()
        assertEquals(30000, http.readTimeoutMillis)
        assertEquals(0, http.pingIntervalMillis)
    }

    @Test fun sharedCompletionIdentity() {
        val recent = notificationKey("codex", "thread", "turn")
        assertEquals("codex:thread:turn", recent)
        assertEquals(recent, BackgroundEvent("completed", "turn", "thread").notificationKey())
        assertNotEquals(recent, BackgroundEvent("approval", "turn", "thread").notificationKey())
        assertNotEquals(recent, notificationKey("claude", "thread", "turn"))
    }

    private fun row(id: String, status: String = "active") = JSONObject()
        .put("id", id).put("status", JSONObject().put("type", status))
    private fun frame(id: String, method: String, params: JSONObject) = JSONObject()
        .put("type", "event").put("method", method).put("params", params.put("threadId", id))
    private fun status(id: String, status: String) =
        frame(id, "thread/status/changed", JSONObject().put("status", JSONObject().put("type", status)))
    private fun turn(id: String, turn: String, status: String): JSONObject {
        val method = if (status == "inProgress") "turn/started" else "turn/completed"
        return frame(id, method, JSONObject().put("turn", JSONObject().put("id", turn).put("status", status)))
    }
    private fun approval(id: String, request: String) = JSONObject().put("type", "server.request")
        .put("method", "item/commandExecution/requestApproval").put("requestId", request)
        .put("params", JSONObject().put("threadId", id))

    @Test fun browserElicitationsAlertOnceAcrossLiveSnapshotAndCatchupWithoutAnActiveTurn() {
        val request = approval("main", "desktop:7").put("method", "mcpServer/elicitation/request")
        request.getJSONObject("params").put("turnId", JSONObject.NULL).put("serverName", "cua_repl")
            .put("mode", "form").put("message", "Allow download from http://127.0.0.1:37337?")
        val snapshot = JSONObject().put("type", "server.request.snapshot").put("requests", JSONArray().put(request))
        val recent = JSONObject("""{"provider":"codex","conversationId":"main","revision":"desktop:7","title":"Task","kind":"approval","at":123}""")
        for ((first, duplicate) in listOf(request to snapshot, snapshot to request)) {
            val work = CodexWork()
            work.applyThread(row("main", "idle"))
            val expected = BackgroundEvent("approval", "desktop:7", "main")
            assertEquals(listOf(expected), work.applyFrame(first))
            assertTrue(work.applyFrame(duplicate).isEmpty())
            val keys = JSONArray().put(expected.notificationKey())
            assertEquals(123L, deliverSingle("https://desktop", recent, work::muted, { claimNotification(keys, it) },
                { _, _ -> false }) { _, _, _ -> fail("Duplicate browser approval") })
            work.applyFrame(JSONObject().put("type", "server.request.resolved").put("requestId", "desktop:7"))
            assertTrue(work.applyFrame(first).isEmpty())
            assertEquals(0, work.approvalCount)
        }
    }

    @Test fun allApprovalAndInputMethodsUseTheSameLiveAndSnapshotIdentity() {
        val methods = listOf("item/commandExecution/requestApproval", "item/permissions/requestApproval",
            "item/tool/requestUserInput", "execCommandApproval", "applyPatchApproval")
        for (method in methods) {
            val work = CodexWork()
            work.applyThread(row("main", "idle"))
            val request = approval("main", "7").put("method", method).put("requestId", 7)
            val expected = BackgroundEvent("approval", "7", "main")
            assertEquals(listOf(expected), work.applyFrame(request))
            assertEquals("approval:main:7", expected.notificationKey())
            assertTrue(work.applyApprovalSnapshot(JSONArray().put(request)).isEmpty())
            assertEquals(1, work.approvalCount)
            work.applyFrame(JSONObject().put("type", "server.request.resolved").put("requestId", "7"))
            assertEquals(0, work.approvalCount)
            assertTrue(work.applyFrame(request).isEmpty())
            work.clear()
            work.applyThread(row("main", "idle"))
            assertEquals(listOf(expected), work.applyApprovalSnapshot(JSONArray().put(request)))
            assertTrue(work.applyFrame(request).isEmpty())
            assertTrue(work.applyFrame(approval("main", "other").put("method", "item/tool/call")).isEmpty())
        }
        val extraWork = CodexWork()
        extraWork.applyThread(row("main", "idle"))
        val picker = approval("main", "p1").put("method", "item/tool/requestOptionPicker")
        assertEquals(listOf(BackgroundEvent("approval", "p1", "main")), extraWork.applyFrame(picker))
        val interactiveCall = approval("main", "c1").put("method", "item/tool/call")
        interactiveCall.getJSONObject("params").put("tool", "request_onboarding_input")
        assertEquals(listOf(BackgroundEvent("approval", "c1", "main")), extraWork.applyFrame(interactiveCall))
        assertEquals(2, extraWork.approvalCount)
    }

    @Test fun onlyNativeTopLevelTaskProducesAlerts() {
        val w = CodexWork()
        val rows = JSONArray().put(row("root").put("source", "vscode").put("threadSource", "user"))
            .put(row("child").put("source", JSONObject().put("subAgent", JSONObject())))
            .put(row("subagent").put("threadSource", "subagent"))
            .put(row("guardian").put("source", JSONObject().put("subAgent", "guardian")))
            .put(row("review").put("threadSource", "guardian"))
            .put(row("side").put("threadSource", "side_chat"))
            .put(row("queued").put("source", JSONObject().put("native", "queued_side_chat")))
            .put(row("ephemeral").put("ephemeral", true))
        w.applyList(rows)
        for (id in listOf("child", "subagent", "guardian", "review", "side", "queued", "ephemeral")) {
            assertTrue(w.muted(id))
            w.applyFrame(status(id, "active"))
            w.applyFrame(turn(id, "child-run", "inProgress"))
            assertTrue(w.applyFrame(approval(id, id)).isEmpty())
            assertTrue(w.applyFrame(turn(id, "child-run", "completed")).isEmpty())
        }
        assertEquals(setOf("root"), w.targets)
        assertEquals(0, w.approvalCount)
        w.applyFrame(turn("root", "root-run", "inProgress"))
        assertEquals(listOf(BackgroundEvent("completed", "root-run", "root")),
            w.applyFrame(turn("root", "root-run", "completed")))
    }

    @Test fun unknownIdsWaitForClassificationAndSnapshotsDoNotRepeat() {
        val w = CodexWork()
        w.applyFrame(status("new", "active"))
        assertTrue(w.applyFrame(approval("new", "r")).isEmpty())
        assertEquals(setOf("new"), w.unknown)
        assertTrue(w.targets.isEmpty())
        assertEquals(listOf(BackgroundEvent("approval", "r", "new")), w.applyThread(row("new")))
        assertTrue(w.applyFrame(approval("new", "r")).isEmpty())
        assertTrue(w.applyApprovalSnapshot(JSONArray().put(approval("new", "r"))).isEmpty())
        assertEquals(setOf("new"), w.targets)
        w.applyFrame(status("hidden", "active"))
        w.applyFrame(approval("hidden", "r2"))
        w.applyFrame(turn("hidden", "s", "inProgress"))
        w.applyFrame(turn("hidden", "s", "completed"))
        assertTrue(w.applyThread(row("hidden", "idle").put("source", "side_chat")).isEmpty())
        assertTrue(w.unknown.isEmpty())
        assertEquals(1, w.approvalCount)
    }

    @Test fun idleFirstStaysSubscribedAndCatchupChecksActualTurn() {
        val w = CodexWork()
        w.applyList(JSONArray().put(row("chat")))
        w.applyTurns("chat", JSONArray().put(JSONObject().put("id", "a").put("status", "inProgress")))
        w.applyFrame(status("chat", "idle"))
        assertEquals(setOf("chat"), w.settling)
        assertEquals(setOf("chat"), w.targets)
        assertTrue(w.applyFrame(turn("chat", "old", "completed")).isEmpty())
        assertEquals(BackgroundEvent("completed", "a", "chat"), w.applyTurns("chat",
            JSONArray().put(JSONObject().put("id", "a").put("status", "completed"))))
        assertTrue(w.targets.isEmpty())
        w.applyFrame(turn("chat", "a", "inProgress"))
        assertTrue(w.applyFrame(turn("chat", "a", "completed")).isEmpty())
        assertTrue(w.targets.isEmpty())
    }

    @Test fun finalLiveEventCanFollowIdleEvenWithoutObservingTheStart() {
        val w = CodexWork()
        w.applyList(JSONArray().put(row("chat")))
        w.applyFrame(status("chat", "idle"))
        assertEquals(1, w.applyFrame(turn("chat", "actual", "completed")).size)
        assertTrue(w.applyFrame(turn("chat", "unobserved", "completed")).isEmpty())
    }

    @Test fun anIdleSignalCannotFabricateACompletedTurn() {
        var now = 0L
        val w = CodexWork { now }
        w.applyThread(row("chat"))
        w.applyFrame(status("chat", "idle"))
        assertNull(w.applyTurns("chat", JSONArray().put(JSONObject().put("id", "previous").put("status", "completed"))))
        now += 30_000
        w.applyTurns("chat", JSONArray().put(JSONObject().put("id", "previous").put("status", "completed")))
        assertTrue(w.targets.isEmpty())
        for (status in listOf("interrupted", "failed")) {
            w.applyFrame(turn("chat", status, "inProgress"))
            assertTrue(w.applyFrame(turn("chat", status, status)).isEmpty())
        }
    }

    @Test fun staleReadsCannotReplaceNewTurnOrRebindTerminalTurn() {
        val w = CodexWork()
        w.applyThread(row("chat"))
        w.applyFrame(turn("chat", "a", "inProgress"))
        val readStarted = w.revision
        assertEquals(1, w.applyFrame(turn("chat", "a", "completed")).size)
        w.applyFrame(turn("chat", "b", "inProgress"))
        val oldPage = JSONArray().put(JSONObject().put("id", "a").put("status", "inProgress"))
        assertNull(w.applyTurns("chat", oldPage, readStarted))
        assertNull(w.applyTurns("chat", oldPage))
        w.applyStatus("chat", JSONObject().put("type", "idle"), readStarted)
        assertTrue(w.settling.isEmpty())
        assertEquals(listOf(BackgroundEvent("completed", "b", "chat")), w.applyFrame(turn("chat", "b", "completed")))
    }

    @Test fun delayedSourceLookupCannotUndoCompletionAndPartialRowsCannotAdmitChildren() {
        val w = CodexWork()
        val partial = JSONObject().put("thread", row("new"))
        w.applyFrame(frame("new", "thread/started", partial))
        val lookupAt = w.revision
        assertTrue(w.targets.isEmpty())
        w.applyFrame(turn("new", "a", "inProgress"))
        assertTrue(w.applyFrame(turn("new", "a", "completed")).isEmpty())
        assertEquals(listOf(BackgroundEvent("completed", "a", "new")), w.applyThread(row("new"), lookupAt))
        assertTrue(w.targets.isEmpty())
        w.applyThread(row("child").put("source", JSONObject().put("subAgent", JSONObject())))
        w.applyList(JSONArray().put(row("child")))
        w.applyFrame(frame("child", "thread/started", JSONObject().put("thread", row("child"))))
        assertTrue(w.targets.isEmpty())
    }

    @Test fun idleDuringLongNetworkOutageRetainsExactTurnForReconciliation() {
        var now = 0L
        val w = CodexWork { now }
        w.applyThread(row("chat"))
        w.applyFrame(turn("chat", "a", "inProgress"))
        w.applyFrame(status("chat", "idle"))
        now += 120_000
        w.applyList(JSONArray().put(row("unrelated", "idle")))
        assertEquals(setOf("chat"), w.targets)
        val rows = JSONArray().put(JSONObject().put("id","a").put("status","completed"))
        assertEquals(BackgroundEvent("completed", "a", "chat"), w.applyTurns("chat", rows))
    }

    @Test fun secondSocketCannotRestoreAnOlderTurnOrResolvedApproval() {
        val w = CodexWork()
        w.applyThread(row("chat"))
        w.applyFrame(turn("chat", "a", "inProgress").put("sequence", 5))
        w.applyFrame(turn("chat", "b", "inProgress").put("sequence", 8))
        w.applyFrame(turn("chat", "a", "inProgress").put("sequence", 5))
        assertEquals(listOf(BackgroundEvent("completed","b","chat")),
            w.applyFrame(turn("chat", "b", "completed").put("sequence",10)))
        val req = approval("chat", "123")
        assertEquals(1,w.applyFrame(req).size)
        w.applyFrame(JSONObject().put("type", "server.request.resolved").put("requestId", "123"))
        assertTrue(w.applyFrame(req).isEmpty())
        assertTrue(w.applyApprovalSnapshot(JSONArray().put(req)).isEmpty())
        assertEquals(0,w.approvalCount)
    }
    @Test fun mutedThreadsStayTrackedWithoutApprovalOrCompletionAlerts() {
        val work = CodexWork()
        work.applyThread(row("main").put("name", "Swarm task"))
        work.applyThread(row("user").put("name", "普通会话"))
        assertTrue("main" in work.activeThreads)
        assertTrue(work.muted("main"))
        assertFalse(work.muted("user"))
        val request = approval("user", "req")
        request.getJSONObject("params").put("suppressNotification", true)
        work.applyFrame(JSONObject().put("type", "server.request.snapshot").put("requests", JSONArray().put(request)))
        assertTrue(work.muted("user"))
        work.clear()
        assertFalse(work.muted("user"))
        for (i in 0..512) work.applyFrame(frame("t$i", "thread/status/changed",
            JSONObject().put("suppressNotification", true)))
        assertFalse(work.muted("t0"))
        assertTrue(work.muted("t512"))
    }

    @Test fun mutedTurnReadSettlesWorkWithoutAnAlert() {
        val work = CodexWork()
        work.applyThread(row("chat"))
        work.observeActiveTurn("chat", "a")
        val observed = work.revision
        work.markMuted("chat")
        val rows = JSONArray().put(JSONObject().put("id", "a").put("status", "completed"))
        val event = requireNotNull(work.applyTurns("chat", rows, observed))
        assertEquals(BackgroundEvent("completed", "a", "chat"), event)
        assertTrue(work.muted(event.threadId))
        assertFalse("chat" in work.activeThreads)
    }

    @Test fun providerFallbackAndConnectionSummary() {
        assertFalse(mutedNotification(JSONObject().put("title", "[↳ promoted]")))
        assertTrue(mutedNotification(JSONObject().put("title", "[来自 Claude]")))
        assertTrue(mutedNotification(JSONObject().put("suppressNotification", true)))
        assertTrue(connectionBody(false, 0 to 0).contains("重新连接"))
        assertTrue(connectionBody(true, 0 to 0).contains("保活"))
        assertTrue(connectionBody(true, 3 to 1).contains("3 个任务"))
    }
}
