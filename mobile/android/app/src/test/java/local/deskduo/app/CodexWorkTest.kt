package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class CodexWorkTest {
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

    @Test fun onlyNativeTopLevelTaskProducesAlerts() {
        val w = CodexWork()
        val rows = JSONArray().put(row("root").put("source", "vscode").put("threadSource", "user"))
            .put(row("child").put("source", JSONObject().put("subAgent", JSONObject())))
            .put(row("subagent").put("threadSource", "subagent"))
            .put(row("side").put("threadSource", "side_chat"))
            .put(row("queued").put("source", JSONObject().put("native", "queued_side_chat")))
            .put(row("ephemeral").put("ephemeral", true))
        w.applyList(rows)
        for (id in listOf("child", "subagent", "side", "queued", "ephemeral")) {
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
}
