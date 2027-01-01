package local.deskduo.app

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

internal val chatGptId = Regex("[a-zA-Z0-9_-]{1,128}")
internal enum class ClaudeAction { STATUS, LIST, HISTORY, SEND, STOP, RESPOND, CREATE }

internal class ClaudeRequest(private val action: ClaudeAction, private val options: JSONObject, private val chat: Boolean = false) {
    private val provider = if (chat) "chatgpt" else "claude"
    private val app = if (chat) "ChatGPT" else "Claude"
    private fun invalid(): Nothing = throw AntigravityFailure("INVALID_REQUEST", "$app 请求参数无效。")
    private fun field(name: String, max: Int) = (options.opt(name) as? String)?.takeIf {
        it.isNotBlank() && it.length <= max && '\u0000' !in it
    } ?: invalid()
    private fun id(name: String) = field(name, 36).takeIf(antigravityId::matches)?.lowercase() ?: invalid()
    val gateway = field("gateway", 1024)
    val create = action == ClaudeAction.CREATE
    val writes = create || action == ClaudeAction.SEND || action == ClaudeAction.STOP || action == ClaudeAction.RESPOND
    private val conversation = if (writes && !create || action == ClaudeAction.HISTORY) {
        if (chat) field("conversationId", 128).takeIf(chatGptId::matches) ?: invalid() else id("conversationId")
    } else null

    fun request(session: GatewaySession): Request {
        val url = session.origin.toHttpUrl().newBuilder().addPathSegments("api/providers/$provider")
        if (conversation != null) url.addPathSegment("conversations").addPathSegment(conversation)
        when (action) {
            ClaudeAction.STATUS -> url.addPathSegment("status")
            ClaudeAction.LIST, ClaudeAction.CREATE -> url.addPathSegment("conversations")
            ClaudeAction.HISTORY -> url.addPathSegment("messages")
            ClaudeAction.SEND -> url.addPathSegment("send")
            ClaudeAction.STOP -> url.addPathSegment("stop")
            ClaudeAction.RESPOND -> url.addPathSegment("respond")
        }
        if (action == ClaudeAction.LIST || action == ClaudeAction.HISTORY) {
            val cursor = if (action == ClaudeAction.LIST) "cursor" else "before"
            if (!options.isNull(cursor)) url.addQueryParameter(cursor, field(cursor, 4096))
            if (!options.isNull("limit")) {
                val n = options.opt("limit") as? Number ?: invalid()
                if (n.toInt() !in 1..100 || n.toInt().toDouble() != n.toDouble()) invalid()
                url.addQueryParameter("limit", n.toInt().toString())
            }
        }
        if (chat && action == ClaudeAction.HISTORY && options.optBoolean("passive")) url.addQueryParameter("passive", "1")
        val request = Request.Builder().url(url.build()).header("Cookie", session.cookie).header("Accept", "application/json")
        if (writes) {
            val body = JSONObject()
            if (action == ClaudeAction.RESPOND) {
                val reqId = options.opt("requestId")
                if (!(reqId is String && reqId.isNotBlank() && reqId.length <= 256 && '\u0000' !in reqId)) invalid()
                val result = options.optJSONObject("result") ?: invalid()
                if (result.toString().length > 32_768) invalid()
                body.put("requestId", reqId).put("result", result)
            } else if (create || action == ClaudeAction.SEND) {
                val images = if (chat && options.has("imagePaths")) options.optJSONArray("imagePaths") ?: invalid() else null
                if (images != null) {
                    if (images.length() > 4) invalid()
                    for (i in 0 until images.length()) {
                        val file = images.opt(i) as? String ?: invalid()
                        if (file.isBlank() || file.length > 4096 || '\u0000' in file) invalid()
                    }
                    body.put("imagePaths", images)
                }
                val text = options.opt("text") as? String ?: invalid()
                if (text.length > 32767 || '\u0000' in text || (text.isBlank() && (images?.length() ?: 0) == 0)) invalid()
                body.put("text", text)
                if (!chat && options.has("permissionMode")) {
                    val mode = field("permissionMode", 16)
                    if (mode !in setOf("default", "acceptEdits", "plan")) invalid()
                    body.put("permissionMode", mode)
                }
                if (!options.isNull("model")) body.put("model", field("model", 81))
                if (!chat && !options.isNull("effort")) body.put("effort", field("effort", 16))
            }
            if (!chat && (action == ClaudeAction.SEND || action == ClaudeAction.STOP)) {
                if (!options.isNull("expectedRunId")) body.put("expectedRunId", id("expectedRunId"))
                if (action == ClaudeAction.SEND && !options.isNull("opId")) body.put("opId", id("opId"))
            }
            if (create && !chat) body.put("wslPath", field("wslPath", 4096)).put("projectId", field("projectId", 64))
                .put("requestId", id("requestId"))
            request.post(body.toString().toRequestBody("application/json".toMediaType()))
        }
        return request.build()
    }

    private fun state(p: JSONObject) = p.opt("status") in setOf("idle", "running", "waiting")

    private fun rows(p: JSONObject, name: String, valid: (JSONObject) -> Boolean): Boolean {
        val items = p.optJSONArray(name) ?: return false
        return (0 until items.length()).all { i -> items.optJSONObject(i)?.let(valid) == true }
    }

    fun validates(p: JSONObject): Boolean {
        if (p.opt("provider") != provider || conversation != null && p.opt("conversationId") != conversation) return false
        return when (action) {
            ClaudeAction.STATUS -> (if (chat) rows(p, "models") { it.opt("id") is String && it.opt("label") is String }
                else rows(p, "projects") { it.opt("wslPath") is String && it.opt("id") is String }) &&
                listOf("list", "history", "send").all { p.optJSONObject("capabilities")?.opt(it) is Boolean }
            ClaudeAction.LIST -> rows(p, "data") { row ->
                state(row) && row.optString("id").matches(if (chat) chatGptId else antigravityId) &&
                    row.opt("title") is String && row.opt("updatedAt") is String && (chat || row.optJSONObject("project")?.opt("name") is String)
            }
            ClaudeAction.HISTORY -> (!options.isNull("before") || state(p)) && rows(p, "items") { item ->
                item.opt("id") is String && item.opt("text") is String &&
                    item.opt("kind") in setOf("user", "assistant", "activity", "thinking", "systemNote")
            }
            ClaudeAction.CREATE -> if (chat) p.optString("conversationId").matches(chatGptId) && state(p) else p.optString("conversationId").matches(antigravityId) && p.opt("is_error") is Boolean
            ClaudeAction.SEND, ClaudeAction.RESPOND -> state(p)
            ClaudeAction.STOP -> true
        }
    }

    fun httpError(status: Int, payload: JSONObject?): AntigravityFailure {
        val err = payload?.optJSONObject("error")
        return AntigravityFailure(err?.optString("code") ?: "CLAUDE_REQUEST_FAILED",
            err?.optString("message") ?: "$app 请求失败（HTTP $status）。", !writes || status in 400..499, status)
    }

    fun unknownOperation(status: Int? = null) =
        AntigravityFailure("OPERATION_UNKNOWN", "结果未确认，请核对 $app 原对话。", false, status)
}
