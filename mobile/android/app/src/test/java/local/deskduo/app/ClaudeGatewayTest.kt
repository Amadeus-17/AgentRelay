package local.deskduo.app

import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ClaudeGatewayTest {
    private val id = "20000000-0000-4000-8000-000000000001"
    private val op = "30000000-0000-4000-8000-000000000001"
    private val session = GatewaySession("Test", "https://test.ts.net:4546/", "sample-cookie", 0, fingerprint = "a".repeat(64))
    private fun options() = JSONObject().put("gateway", session.origin).put("conversationId", id).put("opId", op)
    @Test fun fixedRoutesIgnoreArbitraryUrlsAndCredentials() {
        val action = ClaudeRequest(ClaudeAction.HISTORY, options().put("before", "../?x=1").put("limit", 20).put("url", "https://other.invalid"))
        val request = action.request(session)
        assertEquals("test.ts.net", request.url.host)
        assertEquals("/api/providers/claude/conversations/$id/messages", request.url.encodedPath)
        assertEquals("../?x=1", request.url.queryParameter("before"))
        assertEquals("sample-cookie", request.header("Cookie"))
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.HISTORY, options().put("conversationId", "../secrets")) }
    }
    @Test fun claudeUsesSelectedLanRouteWithoutChangingGatewayIdentity() {
        val routed = session.copy(identityOrigin = session.origin, lanUrls = listOf("https://192.168.1.20:4547/"),
            fingerprint = "a".repeat(64), lanRoute = "https://192.168.1.20:4547/")
        val action = ClaudeRequest(ClaudeAction.SEND, options().put("text", "检查代码"))
        val request = action.request(routed)
        assertEquals(session.origin, action.gateway)
        assertEquals(session.origin, displayedGateway(routed))
        assertEquals("https", request.url.scheme)
        assertEquals("192.168.1.20", request.url.host)
        assertEquals(4547, request.url.port)
        assertEquals("/api/providers/claude/conversations/$id/send", request.url.encodedPath)
        assertEquals("sample-cookie", request.header("Cookie"))
    }
    @Test fun claudeReadsUseRecoveredTailnetRouteAfterLanPairing() {
        val routed = session.copy(origin = "https://192.168.1.20:4547/", identityOrigin = session.origin,
            tailnetOrigin = "https://recovered.ts.net:4546/", lanRoute = null)
        val request = ClaudeRequest(ClaudeAction.HISTORY, options()).request(routed)
        assertEquals("https", request.url.scheme)
        assertEquals("recovered.ts.net", request.url.host)
        assertEquals("/api/providers/claude/conversations/$id/messages", request.url.encodedPath)
        assertEquals(session.origin, displayedGateway(routed))
        assertEquals("sample-cookie", request.header("Cookie"))
    }
    @Test fun writesCarryOnlyTypedFieldsAndNoPermissionBypass() {
        val action = ClaudeRequest(ClaudeAction.SEND, options().put("text", "请检查代码").put("permissionMode", "default")
            .put("handoffConfirmed", true).put("model", "sonnet").put("command", "ignored").put("apiKey", "ignored"))
        val body = JSONObject(Buffer().also { action.request(session).body!!.writeTo(it) }.readUtf8())
        assertEquals(setOf("opId", "text", "permissionMode", "handoffConfirmed", "model"), body.keys().asSequence().toSet())
        for (mode in listOf("bypassPermissions", "dangerously-skip-permissions", "other")) {
            assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.SEND, options().put("text", "test").put("permissionMode", mode)) }
        }
    }
    @Test fun onlySendAndCreateCarryAnAllowlistedThinkingEffort() {
        val input = options().put("text", "test").put("effort", "high").put("projectId", "project-1")
        for (action in listOf(ClaudeAction.SEND, ClaudeAction.CREATE)) {
            val request = ClaudeRequest(action, input).request(session)
            val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
            assertEquals("high", body.getString("effort"))
        }
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.SEND, input.put("effort", "other")) }
        val stop = ClaudeRequest(ClaudeAction.STOP, input).request(session)
        assertFalse(JSONObject(Buffer().also { stop.body!!.writeTo(it) }.readUtf8()).has("effort"))
    }
    @Test fun permissionAnswersAreExplicitAndBounded() {
        val input = options().put("requestId", "request-1").put("allow", true)
            .put("answers", JSONObject().put("Which?", JSONArray().put("One").put("Two")))
        val request = ClaudeRequest(ClaudeAction.RESPOND, input).request(session)
        assertEquals("/api/providers/claude/conversations/$id/respond", request.url.encodedPath)
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.RESPOND, options().put("requestId", "r")) }
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.RESPOND, input.put("allow", false)) }
    }
    @Test fun releaseUsesOriginalSessionWithOnlyAnOperationIdAndNeverConfirmsUnknownWrites() {
        val action = ClaudeRequest(ClaudeAction.RELEASE, options().put("runtimeKey", "runtime-example").put("text", "must not be sent")
            .put("command", "printf local-check").put("url", "https://other.invalid"))
        val request = action.request(session)
        assertTrue(action.writes)
        assertEquals("POST", request.method)
        assertEquals("test.ts.net", request.url.host)
        assertEquals("/api/providers/claude/conversations/$id/release", request.url.encodedPath)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals(setOf("opId", "runtimeKey"), body.keys().asSequence().toSet())
        assertEquals(op, body.getString("opId"))
        assertEquals("runtime-example", body.getString("runtimeKey"))
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.RELEASE, options().put("runtimeKey", "bad\nkey")) }
        val receipt = JSONObject().put("provider", "claude").put("conversationId", id).put("opId", op)
            .put("kind", "release").put("status", "applied")
        assertTrue(action.validates(receipt))
        assertTrue(ClaudeRequest(ClaudeAction.OPERATION, options()).validates(receipt))
        assertFalse(action.validates(receipt.put("kind", "send")))
        assertFalse(action.validates(receipt.put("kind", "release").put("conversationId", op)))
        assertFalse(action.httpError(503, null).definite)
        assertFalse(action.unknownOperation().definite)
        assertTrue(action.httpError(409, null).definite)
    }
    @Test fun wslFilePathsRetainLinuxCaseAndConversationScope() {
        val path = "/home/developer/项目/src/Model.ts"
        val action = ClaudeRequest(ClaudeAction.FILE, options().put("path", path))
        assertEquals(path, action.request(session).url.queryParameter("path"))
        val response = JSONObject().put("provider", "claude").put("conversationId", id).put("path", path)
            .put("name", "Model.ts").put("kind", "text").put("text", "export const x = 1;").put("truncated", false)
        assertTrue(action.validates(response))
        assertFalse(action.validates(response.put("path", "/home/developer/项目/src/model.ts").put("name", "model.ts")))
    }
    @Test fun mismatchedReceiptsAndServerFailuresDoNotConfirmWrites() {
        val action = ClaudeRequest(ClaudeAction.SEND, options().put("text", "test"))
        val receipt = JSONObject().put("provider", "claude").put("conversationId", id).put("opId", op).put("kind", "send").put("status", "applied")
        assertTrue(action.validates(receipt))
        assertFalse(action.validates(receipt.put("conversationId", op)))
        assertFalse(action.validates(receipt.put("conversationId", id).put("provider", "codex")))
        assertFalse(action.httpError(503, null).definite)
        assertFalse(action.unknownOperation().definite)
        assertTrue(action.httpError(400, null).definite)
    }
    @Test fun filePreviewsUseConversationScopedRouteAndTreatHtmlAsText() {
        val path = "C:/Projects/Example/src/main.ts"
        val action = ClaudeRequest(ClaudeAction.FILE, options().put("path", path).put("url", "https://other.invalid"))
        val request = action.request(session)
        assertEquals("/api/providers/claude/conversations/$id/file", request.url.encodedPath)
        assertEquals(path, request.url.queryParameter("path"))
        assertFalse(action.writes)
        assertEquals(12L * 1024 * 1024, action.maxResponseBytes)
        val response = JSONObject().put("provider", "claude").put("conversationId", id).put("path", path)
            .put("name", "main.ts").put("kind", "text").put("text", "<script>literal code</script>").put("truncated", false)
        assertTrue(action.validates(response))
        assertFalse(action.validates(response.put("kind", "html")))
        assertFalse(action.validates(response.put("kind", "text").put("conversationId", op)))
        assertFalse(action.validates(response.put("conversationId", id).put("path", "C:/Other/main.ts")))
        assertFalse(action.validates(response.put("path", path).put("text", "x".repeat(1024 * 1024 + 1))))
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.FILE, options().put("path", "https://other.invalid/file.ts")) }
        assertThrows(ClaudeFailure::class.java) { ClaudeRequest(ClaudeAction.FILE, options().put("path", "src/line\nfile.ts")) }
    }
}
