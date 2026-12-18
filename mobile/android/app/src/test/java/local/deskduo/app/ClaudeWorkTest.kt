package local.deskduo.app

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ClaudeWorkTest {
    private val id = "20000000-0000-4000-8000-000000000001"
    private fun row(state: String, n: Int) = JSONObject().put("id", id).put("status", state)
        .put("title", "Claude task").put("updatedAt", "2026-01-01T00:00:${n.toString().padStart(2,'0')}.000Z").put("revision", "r$n")
    @Test fun completionAndApprovalNotifyOnceAndIgnoreStaleSnapshots() {
        val work = ClaudeWork()
        assertTrue(work.applyConversation(row("running", 1)).isEmpty())
        assertEquals(1, work.activeCount)
        assertEquals("approval", work.applyConversation(row("waiting", 2)).single().kind)
        assertEquals(1, work.approvalCount)
        assertTrue(work.applyConversation(row("waiting", 2)).isEmpty())
        assertEquals("complete", work.applyConversation(row("idle", 3)).single().kind)
        assertTrue(work.applyConversation(row("running", 1)).isEmpty())
        assertEquals(0, work.activeCount)
        assertEquals(0, work.approvalCount)
        assertTrue(work.applyConversation(row("idle", 3)).isEmpty())
    }
    @Test fun invalidIdentitiesOtherProvidersAndErrorsNeverBecomeSuccessNotifications() {
        val work = ClaudeWork()
        assertTrue(work.applyConversation(row("running", 1).put("id", "../oops")).isEmpty())
        assertTrue(work.applyPayload(JSONObject().put("provider", "codex").put("conversation", row("running", 1))).isEmpty())
        work.applyConversation(row("running", 1))
        assertTrue(work.applyConversation(row("error", 2)).isEmpty())
        assertTrue(work.targets.isEmpty())
    }
}
