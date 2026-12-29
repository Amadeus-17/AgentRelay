package local.deskduo.app

import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID

class ClaudeGatewayTest {
    private val id = UUID.randomUUID().toString()
    private val session = GatewaySession("Test", "https://relay.example/", UUID.randomUUID().toString(), 0)

    @Test fun runIdentityIsScopedToClaudeActions() {
        val op = UUID.randomUUID().toString()
        val options = JSONObject().put("gateway", session.origin).put("conversationId", id)
            .put("text", "继续").put("expectedRunId", id).put("opId", op)
        for (chat in listOf(false, true)) for (action in listOf(ClaudeAction.SEND, ClaudeAction.STOP)) {
            val request = ClaudeRequest(action, options, chat).request(session)
            val body = JSONObject(Buffer().apply { request.body!!.writeTo(this) }.readUtf8())
            if (chat) assertFalse(body.has("expectedRunId")) else assertEquals(id, body.getString("expectedRunId"))
            if (!chat && action == ClaudeAction.SEND) assertEquals(op, body.getString("opId")) else assertFalse(body.has("opId"))
        }
    }

    @Test fun nativeActionsPassOnlyTheFieldsForTheirOperation() {
        val options = JSONObject().put("gateway", session.origin).put("conversationId", id)
            .put("text", "继续").put("requestId", UUID.randomUUID().toString())
            .put("wslPath", "/mnt/d/project").put("projectId", "project")
        for ((action, suffix) in listOf(ClaudeAction.CREATE to "", ClaudeAction.SEND to "/$id/send",
            ClaudeAction.STOP to "/$id/stop")) {
            val request = ClaudeRequest(action, options).request(session)
            assertEquals("POST", request.method)
            assertEquals("/api/providers/claude/conversations$suffix", request.url.encodedPath)
            val body = JSONObject(Buffer().apply { request.body!!.writeTo(this) }.readUtf8())
            assertEquals(action == ClaudeAction.CREATE, body.has("wslPath"))
            assertEquals(action != ClaudeAction.STOP, body.has("text"))
        }
        val ref = NotificationConversation(session.origin, "claude", id)
        assertTrue(ref.isValid())
        assertFalse(ref.copy(conversationId = "invalid").isValid())
    }

    @Test fun claudeRespondActionPostsDecisionAndAcceptsWaitingState() {
        val reqId = "req-tool-1"
        val options = JSONObject().put("gateway", session.origin).put("conversationId", id)
            .put("requestId", reqId).put("result", JSONObject().put("decision", "accept"))
        val req = ClaudeRequest(ClaudeAction.RESPOND, options)
        val built = req.request(session)
        assertEquals("POST", built.method)
        assertEquals("/api/providers/claude/conversations/$id/respond", built.url.encodedPath)
        val body = JSONObject(Buffer().apply { built.body!!.writeTo(this) }.readUtf8())
        assertEquals(reqId, body.getString("requestId"))
        assertEquals("accept", body.getJSONObject("result").getString("decision"))
        assertTrue(req.validates(JSONObject().put("provider", "claude").put("conversationId", id).put("status", "running")))
        assertTrue(req.validates(JSONObject().put("provider", "claude").put("conversationId", id).put("status", "waiting")))
    }

    @Test fun chatGptForwardsPhotoOnlyPromptsForCreateAndSend() {
        val file = "C:/private/mobile-uploads/$id.webp"
        val options = JSONObject().put("gateway", session.origin).put("conversationId", id)
            .put("text", "").put("imagePaths", org.json.JSONArray().put(file))
        for (action in listOf(ClaudeAction.CREATE, ClaudeAction.SEND)) {
            val request = ClaudeRequest(action, options, true).request(session)
            val body = JSONObject(Buffer().apply { request.body!!.writeTo(this) }.readUtf8())
            assertEquals("", body.getString("text"))
            assertEquals(file, body.getJSONArray("imagePaths").getString(0))
        }
    }

    @Test fun clientsReuseOnlyMatchingHostPinAndOwner() {
        val owner = newGatewayHttpClient()
        val host = "relay.example"
        val pin = "a".repeat(64)
        val first = pinnedHttpsClient(owner, host, pin)
        assertSame(first, pinnedHttpsClient(owner, host, pin))
        assertNotSame(first, pinnedHttpsClient(newGatewayHttpClient(), host, pin))
        assertNotSame(first, pinnedHttpsClient(owner, "other.example", pin))
        assertNotSame(first, pinnedHttpsClient(owner, host, "b".repeat(64)))
    }
}
