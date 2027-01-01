package local.deskduo.app

import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

class ComputerIsolationTest {
    @Test fun legacySessionRoundTripKeepsRouteAndSeparatesVersions() {
        val legacy = JSONObject().put("name", "Lab").put("origin", "https://relay.example/")
            .put("cookie", "fixture").put("issuedAt", 42).put("useFallback", true)
            .put("fallbackIp", "alternate.example").put("certSha256", "pin")
        val a = decodeSession(legacy.toString(), "a").copy(connectionVersion = 1)
        assertEquals(a, decodeSession(encodeSession(a), "a"))
        assertEquals(a.origin, displayedGateway(a))
        assertFalse(a.sameConnection(a.copy(computerId = "b")))
        assertFalse(a.sameConnection(a.copy(connectionVersion = 3)))
        assertTrue(a.sameConnection(a.copy(alias = "Desk", useFallback = false)))
        assertTrue(runCatching { decodeSession("bad", "b") }.isFailure)
        assertEquals(a, decodeSession(encodeSession(a), "a"))
    }

    @Test fun permissionPatchRequiresExactPolicyAndNoExtraFields() {
        val patch = JSONObject().put("threadId", "abc").put("permissions", ":danger-full-access")
            .put("approvalPolicy", "never").put("approvalsReviewer", "user")
        assertTrue(validPermissionPatch(patch))
        assertFalse(validPermissionPatch(patch.put("permissions", ":workspace")))
        assertTrue(validPermissionPatch(patch.put("approvalPolicy", "on-request")))
        assertFalse(validPermissionPatch(patch.put("cwd", "/")))
        assertTrue(validPermissionPatch(JSONObject().put("threadId", "abc").put("permissions", "custom")))
    }

    @Test fun claudePermissionModesStayOnClaudeOnly() {
        val session = GatewaySession("test", "https://relay.example/", "fixture", 0)
        val options = JSONObject().put("gateway", session.origin).put("conversationId", UUID.randomUUID().toString())
            .put("text", "hello").put("permissionMode", "plan")
        fun body(chat: Boolean) = JSONObject(Buffer().apply {
            ClaudeRequest(ClaudeAction.SEND, options, chat).request(session).body!!.writeTo(this)
        }.readUtf8())
        assertEquals("plan", body(false).getString("permissionMode"))
        assertFalse(body(true).has("permissionMode"))
        options.put("permissionMode", "bypassPermissions")
        assertTrue(runCatching { body(false) }.isFailure)
    }
}
