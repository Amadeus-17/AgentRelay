package local.deskduo.app

import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AntigravityGatewayTest {
    private val id = "20000000-0000-4000-8000-000000000001"
    private val op = "30000000-0000-4000-8000-000000000001"
    private val session = GatewaySession("Test", "http://test.ts.net:4546/", "sample-cookie", 0)

    private fun options() = JSONObject().put("gateway", session.origin)
        .put("conversationId", id).put("opId", op).put("mode", "steer")
        .put("revision", "opaque-reference").put("text", "只回答橙子")

    @Test fun queueWritesAreScopedAndUseNoOperationId() {
        val data = JSONObject().put("gateway", session.origin).put("conversationId", id)
            .put("itemId", op).put("text", "下一条").put("ids", JSONArray().put(op))
        for ((action, method, suffix) in listOf(
            Triple(AntigravityAction.QUEUE_ADD, "POST", ""),
            Triple(AntigravityAction.QUEUE_UPDATE, "PATCH", "/$op"),
            Triple(AntigravityAction.QUEUE_DELETE, "DELETE", "/$op"),
            Triple(AntigravityAction.QUEUE_REORDER, "POST", "/reorder"),
        )) {
            val queue = AntigravityRequest(action, data)
            val request = queue.request(session)
            assertTrue(queue.writes)
            assertEquals(method, request.method)
            assertEquals("/api/providers/antigravity/conversations/$id/queue$suffix", request.url.encodedPath)
            assertTrue(queue.validates(JSONObject().put("provider", "antigravity").put("conversationId", id)
                .put("items", JSONArray())))
        }
    }

    @Test fun interactiveRoutesUseOnlyThePairedConversationAndValidatedFields() {
        val read = AntigravityRequest(AntigravityAction.CONTROL, options())
        assertEquals("GET", read.request(session).method)
        assertEquals("/api/providers/antigravity/conversations/$id/control", read.request(session).url.encodedPath)
        assertEquals("sample-cookie", read.request(session).header("Cookie"))
        val snapshot = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("revision", "opaque-reference").put("canStop", true).put("models", JSONArray()).put("requests", JSONArray())
        assertTrue(read.validates(snapshot))
        assertFalse(read.validates(snapshot.put("conversationId", op)))

        val input = options().put("action", "send_model").put("model", "claude-example-medium")
            .put("stateToken", "not-a-client-field").put("url", "https://elsewhere.invalid")
        val send = AntigravityRequest(AntigravityAction.CONTROL_SUBMIT, input)
        val request = send.request(session)
        assertEquals("POST", request.method)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals(setOf("opId", "revision", "action", "model", "text"), body.keys().asSequence().toSet())
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("action", "send_model").put("status", "applied")
        assertTrue(send.validates(receipt))
        assertFalse(send.validates(receipt.put("action", "stop")))
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.CONTROL_SUBMIT, input.put("action", "other"))
        }
        val check = AntigravityRequest(AntigravityAction.CONTROL_OPERATION, options().put("action", "send_model"))
        assertEquals("GET", check.request(session).method)
        assertEquals("/api/providers/antigravity/conversations/$id/control/operations/$op", check.request(session).url.encodedPath)
        assertTrue(check.validates(receipt.put("action", "send_model").put("status", "accepted")))
        assertFalse(check.validates(receipt.put("opId", id)))
        val bound = AntigravityRequest(AntigravityAction.CONTROL_SUBMIT, input.put("action", "stop").put("stateVersion", op))
        val boundBody = JSONObject(Buffer().also { bound.request(session).body!!.writeTo(it) }.readUtf8())
        assertEquals(op, boundBody.getString("stateVersion"))
        assertFalse(boundBody.has("stateToken"))
    }

    @Test fun pathsAndQueriesAreConstrainedToThePairedProvider() {
        val options = options().put("before", "../?x=1").put("limit", 40).put("url", "https://elsewhere.invalid")
        val request = AntigravityRequest(AntigravityAction.HISTORY, options).request(session)
        assertEquals("test.ts.net", request.url.host)
        assertEquals("/api/providers/antigravity/conversations/$id/messages", request.url.encodedPath)
        assertEquals("../?x=1", request.url.queryParameter("before"))
        assertEquals("40", request.url.queryParameter("limit"))
        assertEquals("sample-cookie", request.header("Cookie"))
    }

    @Test fun messageIsPostedWithExactFieldsAndChecksItsReceipt() {
        val action = AntigravityRequest(AntigravityAction.SEND, options().put("path", "forged-path"))
        val request = action.request(session)
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/send", request.url.encodedPath)
        val buffer = Buffer().also { request.body!!.writeTo(it) }
        val body = JSONObject(buffer.readUtf8())
        assertEquals(setOf("opId", "mode", "revision", "text"), body.keys().asSequence().toSet())
        assertEquals("只回答橙子", body.getString("text"))
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("mode", "steer").put("status", "pending")
        assertTrue(action.validates(receipt))
        assertFalse(action.validates(receipt.put("provider", "codex")))
        assertFalse(action.validates(receipt.put("provider", "antigravity").put("conversationId", op)))
    }

    @Test fun nativeSendUsesTheVerifiedOriginalConversationAndMode() {
        val action = AntigravityRequest(AntigravityAction.SEND, options().put("mode", "native").put("revision", id))
        val request = action.request(session)
        val buffer = Buffer().also { request.body!!.writeTo(it) }
        val body = JSONObject(buffer.readUtf8())
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/send", request.url.encodedPath)
        assertEquals("native", body.getString("mode"))
        assertEquals(id, body.getString("revision"))
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("mode", "native").put("status", "accepted")
        val query = AntigravityRequest(AntigravityAction.OPERATION, options())
        assertEquals("/api/providers/antigravity/operations/$op", query.request(session).url.encodedPath)
        assertTrue(action.validates(receipt))
        assertTrue(query.validates(receipt))
        assertFalse(action.validates(receipt.put("mode", "idle")))
        assertFalse(query.validates(receipt.put("mode", "attach")))
        assertFalse(query.validates(receipt.put("mode", "native").put("opId", id)))
    }

    @Test fun nativeSendRejectsForeignRevisionAndCannotInvokeOtherEndpoints() {
        val wrong = assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.SEND, options().put("mode", "native").put("revision", op))
        }
        assertEquals("INVALID_REQUEST", wrong.code)
        for (mode in listOf("stop_next", "attach")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.SEND, options().put("mode", mode).put("revision", id))
            }
        }
    }

    @Test fun queueAndNextInvocationStopUseDifferentNarrowRequestsAndReceipts() {
        val queue = AntigravityRequest(AntigravityAction.SEND, options().put("mode", "queue"))
        val queued = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("mode", "queue").put("status", "pending")
        assertTrue(queue.validates(queued))
        assertEquals("queue_full", queue.httpError(409, JSONObject().put("error", JSONObject().put("code", "queue_full"))).code)

        val revision = "40000000-0000-4000-8000-000000000001"
        val stop = AntigravityRequest(AntigravityAction.STOP_NEXT, options().put("revision", revision).put("how", "immediate"))
        val request = stop.request(session)
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/stop", request.url.encodedPath)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals(setOf("opId", "revision", "how"), body.keys().asSequence().toSet())
        assertEquals("next_invocation", body.getString("how"))
        assertEquals(revision, body.getString("revision"))
        assertFalse(stop.validates(queued))
        assertTrue(stop.validates(queued.put("mode", "stop_next")))
        assertFalse(stop.validates(queued.put("conversationId", op)))
    }

    @Test fun usageReadsOnlyTheCurrentConversationAndAcceptsMissingSamples() {
        val usage = AntigravityRequest(AntigravityAction.USAGE, options())
        val request = usage.request(session)
        assertEquals("GET", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/usage", request.url.encodedPath)
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("model", "claude-sonnet-5-5-medium").put("observedAt", JSONObject.NULL)
            .put("lastInvocation", JSONObject().put("inputTokens", 155).put("cacheReadTokens", 0).put("outputTokens", JSONObject.NULL))
        assertTrue(usage.validates(receipt))
        assertFalse(usage.validates(receipt.put("conversationId", op)))
        assertTrue(usage.validates(receipt.put("conversationId", id).put("model", JSONObject.NULL).put("lastInvocation", JSONObject.NULL)))
    }

    @Test fun accountQuotaReadsWithoutAConversationAndValidatesTheWindowData() {
        val action = AntigravityRequest(AntigravityAction.QUOTA, JSONObject().put("gateway", session.origin))
        val request = action.request(session)
        assertEquals("GET", request.method)
        assertEquals("/api/providers/antigravity/quota", request.url.encodedPath)
        assertEquals(null, request.url.query)
        assertEquals(session.cookie, request.header("Cookie"))
        assertFalse(action.writes)

        val reply = JSONObject().put("provider", "antigravity")
        assertFalse(action.validates(reply))
        assertTrue(action.validates(reply.put("quota", JSONObject.NULL)))
        val bar = JSONObject().put("label", "Gemini").put("minutes", 300)
            .put("usedPercent", 41.5).put("resetsAt", 1796245200000L)
        val quota = JSONObject().put("observedAt", "2026-12-02T18:20:00.000Z").put("bars", JSONArray().put(bar))
        assertTrue(action.validates(reply.put("quota", quota)))
        assertFalse(action.validates(reply.put("provider", "codex")))
        reply.put("provider", "antigravity")
        quota.put("observedAt", "unavailable")
        assertFalse(action.validates(reply))
        quota.put("observedAt", "2026-12-02T18:20:00.000Z")
        bar.put("minutes", 600)
        assertFalse(action.validates(reply))
        bar.put("minutes", 300).put("usedPercent", 101)
        assertFalse(action.validates(reply))
        assertEquals("GATEWAY_UNSUPPORTED", action.httpError(404, null).code)
    }

    @Test fun createUsesOnlyTheVerifiedProjectAndBindsReceiptsToThatProject() {
        val created = "50000000-0000-4000-8000-000000000001"
        val model = "claude-sonnet-5-5-medium"
        val text = "只回复：收到\n这是第二行"
        val project = options().put("projectId", id)
        val projects = AntigravityRequest(AntigravityAction.PROJECTS, project)
        assertEquals("GET", projects.request(session).method)
        assertEquals("/api/providers/antigravity/projects", projects.request(session).url.encodedPath)
        val create = AntigravityRequest(AntigravityAction.CREATE, project.put("text", text).put("model", model))
        val request = create.request(session)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/projects/$id/conversations", request.url.encodedPath)
        assertEquals(session.cookie, request.header("Cookie"))
        assertEquals(setOf("opId", "text", "model"), body.keys().asSequence().toSet())
        assertEquals(text, body.getString("text"))
        assertEquals(model, body.getString("model"))
        assertTrue(create.writes)
        assertFalse(projects.writes)

        val query = AntigravityRequest(AntigravityAction.OPERATION, project)
        val lookup = query.request(session)
        assertEquals("GET", lookup.method)
        assertEquals("/api/providers/antigravity/operations/$op", lookup.url.encodedPath)
        assertEquals(null, lookup.url.query)
        val pending = JSONObject().put("provider", "antigravity").put("projectId", id)
            .put("conversationId", JSONObject.NULL).put("opId", op).put("mode", "create").put("status", "pending")
        assertTrue(create.validates(pending))
        assertTrue(query.validates(pending))
        assertFalse(AntigravityRequest(AntigravityAction.OPERATION, options()).validates(pending))
        val applied = JSONObject(pending.toString()).put("status", "applied").put("conversationId", created)
        assertTrue(query.validates(applied))
        assertFalse(query.validates(applied.put("conversationId", JSONObject.NULL)))
        assertFalse(query.validates(applied.put("conversationId", id)))
        assertFalse(query.validates(applied.put("projectId", op).put("conversationId", created)))
        assertFalse(query.validates(applied.put("projectId", id).put("opId", created)))
        assertFalse(query.validates(applied.put("opId", op).put("provider", "codex")))
    }

    @Test fun createRejectsMalformedTargetsAndDoesNotGuessAfterAnUnknown503() {
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", "../other").put("text", "test"))
        }
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", id).put("model", "Model\n").put("text", "test"))
        }
        val create = AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", id).put("text", "test"))
        assertEquals("project_not_verified", create.httpError(404, null).code)
        assertFalse(create.httpError(503, null).definite)
        val unavailable = JSONObject().put("error", JSONObject().put("code", "create_unavailable"))
        assertTrue(create.httpError(503, unavailable).definite)
    }

    @Test fun statusErrorsDistinguishGatewayVersionRejectionAndUnknownDelivery() {
        val status = AntigravityRequest(AntigravityAction.STATUS, options())
        val send = AntigravityRequest(AntigravityAction.SEND, options())
        val operation = AntigravityRequest(AntigravityAction.OPERATION, options())
        assertEquals("GATEWAY_UNSUPPORTED", status.httpError(404, null).code)
        assertEquals("not_found", send.httpError(404, null).code)
        assertEquals("operation_not_found", operation.httpError(404, null).code)
        assertEquals("state_changed", send.httpError(409, JSONObject().put("error", JSONObject().put("code", "state_changed"))).code)
        assertTrue(send.httpError(422, null).definite)
        assertTrue(send.httpError(503, null).definite)
        assertFalse(send.httpError(502, null).definite)
    }

    @Test fun pathTraversalAndInvalidIdentifiersCannotBeSubmitted() {
        for (bad in listOf("../other", "$id/messages", "xyz")) {
            try {
                AntigravityRequest(AntigravityAction.SEND, options().put("conversationId", bad))
                throw AssertionError("Invalid ID was accepted")
            } catch (error: AntigravityFailure) {
                assertEquals("INVALID_REQUEST", error.code)
            }
        }
    }

    @Test fun notificationTargetCarriesProviderAndConsumesOnlyOnce() {
        val ref = NotificationConversation(session.origin, "antigravity", id)
        NotificationTargets.offer(ref)
        assertEquals(ref, NotificationTargets.consume())
        assertEquals(null, NotificationTargets.consume())
        NotificationTargets.offer(ref.copy(conversationId = "not-a-uuid"))
        assertEquals(null, NotificationTargets.consume())
    }
}
