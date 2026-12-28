package local.deskduo.app

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

internal enum class AntigravityAction {
    STATUS, PROJECTS, CREATE, LIST, HISTORY, USAGE, QUOTA, SEND, STOP_NEXT, OPERATION, CONTROL, CONTROL_SUBMIT,
    CONTROL_OPERATION, QUEUE_ADD, QUEUE_UPDATE, QUEUE_DELETE, QUEUE_REORDER,
}

internal class AntigravityFailure(
    val code: String,
    message: String,
    val definite: Boolean = true,
    val httpStatus: Int? = null,
) : Exception(message)

internal val antigravityId = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

internal class AntigravityRequest(
    val action: AntigravityAction,
    options: JSONObject,
) {
    val writes = action in queueActions || action in setOf(
        AntigravityAction.SEND, AntigravityAction.STOP_NEXT, AntigravityAction.CREATE, AntigravityAction.CONTROL_SUBMIT,
    )
    val gateway = string(options, "gateway", 1024)
    private val conversationId = if (action in conversationActions) {
        id(options, "conversationId")
    } else null
    // A project ID on an operation lookup is a local assertion, not an HTTP query parameter.
    private val projectId = if (action == AntigravityAction.CREATE || action == AntigravityAction.OPERATION && options.has("projectId")) {
        id(options, "projectId")
    } else null
    private val opId = if (action == AntigravityAction.OPERATION || action == AntigravityAction.CONTROL_OPERATION || writes && action !in queueActions) {
        id(options, "opId")
    } else null
    private val controlAction = if (action == AntigravityAction.CONTROL_SUBMIT || action == AntigravityAction.CONTROL_OPERATION) {
        string(options, "action", 16).takeIf { it in controlActions } ?: invalid()
    } else null
    private val mode = when (action) {
        AntigravityAction.SEND -> string(options, "mode", 6).takeIf { it in sendModes } ?: invalid()
        AntigravityAction.STOP_NEXT -> "stop_next"
        AntigravityAction.CREATE -> "create"
        else -> null
    }
    private val itemId = if (action == AntigravityAction.QUEUE_UPDATE || action == AntigravityAction.QUEUE_DELETE)
        id(options, "itemId") else null
    private val body = when (action) {
        AntigravityAction.QUEUE_ADD -> JSONObject().put("text", string(options, "text", 32767)).apply {
            (options.opt("clientId") as? String)?.takeIf { it.matches(antigravityId) }?.lowercase()?.let { put("clientId", it) }
        }
        AntigravityAction.QUEUE_UPDATE -> JSONObject().put("text", string(options, "text", 32767))
        AntigravityAction.QUEUE_REORDER -> {
            val ids = options.optJSONArray("ids") ?: invalid()
            for (i in 0 until ids.length()) if ((ids.opt(i) as? String)?.matches(antigravityId) != true) invalid()
            JSONObject().put("ids", ids)
        }
        AntigravityAction.SEND -> {
            val revision = string(options, "revision", 128)
            // The global catalogue binds a native send to the verified conversation ID.
            if (mode == "native" && revision != conversationId) invalid()
            JSONObject()
                .put("opId", opId)
                .put("mode", mode)
                .put("revision", revision)
                .put("text", prompt(options))
        }
        AntigravityAction.CREATE -> JSONObject().put("opId", opId).put("text", prompt(options)).apply {
            if (options.has("model")) put("model", string(options, "model", 96).takeIf(createModelId::matches) ?: invalid())
        }
        AntigravityAction.STOP_NEXT -> JSONObject().put("opId", opId)
            .put("revision", id(options, "revision")).put("how", "next_invocation")
        AntigravityAction.CONTROL_SUBMIT -> JSONObject().put("opId", opId)
            .put("revision", string(options, "revision", 128)).put("action", controlAction).apply {
                if (options.has("stateVersion")) put("stateVersion", id(options, "stateVersion"))
                when (controlAction) {
                    "send_model" -> {
                        put("model", string(options, "model", 160).takeIf(modelId::matches) ?: invalid())
                        put("text", prompt(options))
                    }
                    "respond" -> {
                        val request = options.opt("requestId")
                        if (!(request is String && request.isNotBlank() && request.length <= 128 ||
                                request is Int || request is Long && request in 0..9_007_199_254_740_991L)) invalid()
                        val result = options.optJSONObject("result") ?: invalid()
                        if (result.toString().length > 32_768) invalid()
                        put("requestId", request).put("result", result)
                    }
                    else -> Unit
                }
            }
        else -> null
    }
    private val list = action == AntigravityAction.LIST || action == AntigravityAction.HISTORY
    private val limit = if (list) options.opt("limit")?.let {
        val number = it as? Number ?: invalid()
        number.toInt().takeIf { value -> value in 1..100 && value.toDouble() == number.toDouble() } ?: invalid()
    } else null
    private val cursor = if (action == AntigravityAction.LIST) "cursor" else "before"
    private val cursorValue = if (list && !options.isNull(cursor)) string(options, cursor, 4096) else null

    fun request(session: GatewaySession): Request {
        val url = session.origin.toHttpUrl().newBuilder().addPathSegments("api/providers/antigravity")
        when (action) {
            AntigravityAction.QUEUE_ADD, AntigravityAction.QUEUE_UPDATE, AntigravityAction.QUEUE_DELETE, AntigravityAction.QUEUE_REORDER -> {
                url.addPathSegment("conversations").addPathSegment(conversationId!!).addPathSegment("queue")
                if (itemId != null) url.addPathSegment(itemId)
                if (action == AntigravityAction.QUEUE_REORDER) url.addPathSegment("reorder")
            }
            AntigravityAction.STATUS -> url.addPathSegment("status")
            AntigravityAction.PROJECTS -> url.addPathSegment("projects")
            AntigravityAction.CREATE -> url.addPathSegment("projects").addPathSegment(projectId!!).addPathSegment("conversations")
            AntigravityAction.LIST -> url.addPathSegment("conversations")
            AntigravityAction.HISTORY -> url.addPathSegment("conversations").addPathSegment(conversationId!!).addPathSegment("messages")
            AntigravityAction.USAGE -> url.addPathSegment("conversations").addPathSegment(conversationId!!).addPathSegment("usage")
            AntigravityAction.QUOTA -> url.addPathSegment("quota")
            AntigravityAction.SEND -> url.addPathSegment("conversations").addPathSegment(conversationId!!).addPathSegment("send")
            AntigravityAction.STOP_NEXT -> url.addPathSegment("conversations").addPathSegment(conversationId!!).addPathSegment("stop")
            AntigravityAction.OPERATION -> url.addPathSegment("operations").addPathSegment(opId!!)
            AntigravityAction.CONTROL, AntigravityAction.CONTROL_SUBMIT ->
                url.addPathSegment("conversations").addPathSegment(conversationId!!).addPathSegment("control")
            AntigravityAction.CONTROL_OPERATION -> url.addPathSegment("conversations").addPathSegment(conversationId!!)
                .addPathSegments("control/operations").addPathSegment(opId!!)
        }
        if (limit != null) url.addQueryParameter("limit", limit.toString())
        if (cursorValue != null) url.addQueryParameter(cursor, cursorValue)
        val request = Request.Builder().url(url.build()).header("Cookie", session.cookie)
            .header("Accept", "application/json")
        if (action == AntigravityAction.QUEUE_DELETE) request.delete()
        else if (action == AntigravityAction.QUEUE_UPDATE) request.patch(body!!.toString().toRequestBody(json))
        else if (body != null) request.post(body.toString().toRequestBody(json))
        return request.build()
    }

    fun validates(payload: JSONObject): Boolean {
        if (payload.opt("provider") != "antigravity") return false
        if (conversationId != null && payload.opt("conversationId") != conversationId) return false
        if (opId != null && payload.opt("opId") != opId) return false
        if (mode != null && payload.opt("mode") != mode) return false
        if (projectId != null) {
            if (payload.opt("mode") != "create" || payload.opt("projectId") != projectId || payload.opt("status") !in operationStatuses) {
                return false
            }
            val created = payload.opt("conversationId")
            return if (payload.opt("status") == "applied") {
                created is String && created.matches(antigravityId) && !created.equals(projectId, ignoreCase = true)
            } else created == JSONObject.NULL && payload.has("conversationId")
        }
        return when (action) {
            AntigravityAction.STATUS -> payload.opt("status") in setOf("ready", "offline", "unconfigured") &&
                payload.optJSONObject("capabilities") != null
            AntigravityAction.PROJECTS -> payload.optJSONArray("data") != null
            AntigravityAction.CREATE -> false
            AntigravityAction.LIST -> payload.optJSONArray("data") != null
            AntigravityAction.QUEUE_ADD, AntigravityAction.QUEUE_UPDATE, AntigravityAction.QUEUE_DELETE, AntigravityAction.QUEUE_REORDER, AntigravityAction.HISTORY -> payload.optJSONArray("items") != null
            AntigravityAction.USAGE -> validUsage(payload)
            AntigravityAction.QUOTA -> validQuota(payload)
            AntigravityAction.CONTROL -> (payload.opt("revision") as? String)?.let { it.isNotBlank() && it.length <= 128 } == true &&
                payload.optJSONArray("models") != null && payload.optJSONArray("requests") != null && payload.opt("canStop") is Boolean
            AntigravityAction.CONTROL_SUBMIT, AntigravityAction.CONTROL_OPERATION ->
                payload.opt("action") == controlAction && payload.opt("status") in operationStatuses
            AntigravityAction.SEND, AntigravityAction.STOP_NEXT, AntigravityAction.OPERATION ->
                payload.opt("status") in operationStatuses &&
                    payload.opt("mode") in operationModes &&
                    (payload.opt("conversationId") as? String)?.matches(antigravityId) == true
        }
    }

    fun httpError(status: Int, payload: JSONObject?): AntigravityFailure {
        val remote = payload?.optJSONObject("error")?.optString("code")
        fun failure(code: String, text: String) = AntigravityFailure(code, text, httpStatus = status)
        return when (status) {
            400 -> failure("INVALID_REQUEST", "Antigravity 请求参数无效。")
            401 -> failure("SESSION_EXPIRED", "会话已失效，请重新配对。")
            403 -> failure("forbidden", "此设备无权访问 Antigravity 请求的项目或会话。")
            404 -> when (action) {
                AntigravityAction.STATUS -> failure("GATEWAY_UNSUPPORTED", "此网关版本尚不支持 Antigravity。")
                AntigravityAction.PROJECTS -> failure("GATEWAY_UNSUPPORTED", "请升级电脑网关后再查看 Antigravity 项目。")
                AntigravityAction.QUOTA -> failure("GATEWAY_UNSUPPORTED", "当前网关版本没有独立的 Antigravity 额度接口。")
                AntigravityAction.CREATE -> failure("project_not_verified", "这个 Antigravity 项目暂不可选，草稿已保留。")
                AntigravityAction.OPERATION, AntigravityAction.CONTROL_OPERATION ->
                    failure("operation_not_found", "网关没有此操作的记录，请核对原对话。")
                else -> failure("not_found", "没有找到 Antigravity 原对话。")
            }
            409 -> when (remote) {
                "state_changed" -> failure("state_changed", "电脑上的任务已变化，草稿已保留。")
                "queue_full" -> failure("queue_full", "这一轮已有一条排队消息，草稿已保留。")
                else -> failure("conflict", "操作已被使用或目标有冲突，请核对原对话。")
            }
            422 -> when (remote) {
                "state_changed" -> failure("state_changed", "电脑上的任务已变化，草稿已保留。")
                "unsupported_text" -> failure("unsupported_text", "Antigravity 不支持以连字符开头的消息，草稿已保留。")
                else -> failure("invalid_text", "Antigravity 无法接收这段内容，请调整后再试。")
            }
            429 -> failure("RATE_LIMIT", "Antigravity 请求频繁，请稍后再试。")
            501 -> failure("unsupported", "当前 Antigravity 适配器不支持此操作。")
            503 -> when (remote) {
                "unconfigured", "provider_unconfigured" -> failure("unconfigured", "电脑上的 Antigravity 适配器尚未配置。")
                "native_sender_unavailable" -> failure("native_sender_unavailable", "电脑上的 Antigravity 发送程序未就绪，草稿已保留。")
                "history_unavailable" -> failure("history_unavailable", "暂时无法读取 Antigravity 原会话历史。")
                "create_unavailable" -> failure("create_unavailable", "电脑暂时无法新建 Antigravity 对话，草稿已保留。")
                "provider_offline" -> if (action == AntigravityAction.CREATE || action == AntigravityAction.CONTROL_SUBMIT) unknownOperation(status) else
                    failure("offline", "暂时无法连接电脑上的 Antigravity。")
                else -> if (action == AntigravityAction.CREATE || action == AntigravityAction.CONTROL_SUBMIT) unknownOperation(status) else
                    failure("offline", "暂时无法连接电脑上的 Antigravity。")
            }
            else -> if (writes) unknownOperation(status) else failure("READ_FAILED", "暂时无法读取 Antigravity。")
        }
    }

    fun unknownOperation(status: Int? = null): AntigravityFailure = AntigravityFailure(
        "OPERATION_UNKNOWN", "操作结果未确认。请先核对 Antigravity 原对话。", definite = false, httpStatus = status,
    )

    private companion object {
        val json = "application/json".toMediaType()
        val queueActions = setOf(AntigravityAction.QUEUE_ADD, AntigravityAction.QUEUE_UPDATE, AntigravityAction.QUEUE_DELETE, AntigravityAction.QUEUE_REORDER)
        val conversationActions = queueActions + setOf(AntigravityAction.HISTORY, AntigravityAction.USAGE, AntigravityAction.SEND,
            AntigravityAction.STOP_NEXT, AntigravityAction.CONTROL, AntigravityAction.CONTROL_SUBMIT, AntigravityAction.CONTROL_OPERATION)
        val controlActions = setOf("send_model", "respond", "stop")
        val sendModes = setOf("idle", "steer", "native", "queue")
        val operationModes = sendModes + "stop_next"
        val operationStatuses = setOf("pending", "accepted", "applied", "state_changed", "unknown", "failed")
        val createModelId = Regex("[a-z0-9][a-z0-9._-]{0,95}")
        val modelId = Regex("[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,159}")
        val tokenFields = listOf("inputTokens", "cacheReadTokens", "outputTokens")
        val quotaDate = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z")
        val quotaMinutes = setOf(300.0, 10080.0)
        fun validQuota(payload: JSONObject): Boolean {
            if (!payload.has("quota")) return false
            val quota = payload.opt("quota")
            if (quota == JSONObject.NULL) return true
            if (quota !is JSONObject) return false
            val observedAt = quota.opt("observedAt")
            if (observedAt !is String || !quotaDate.matches(observedAt)) return false
            val bars = quota.optJSONArray("bars") ?: return false
            return bars.length() in 1..32 && (0 until bars.length()).all { index ->
                val bar = bars.optJSONObject(index) ?: return@all false
                val label = bar.opt("label") as? String ?: return@all false
                val minutes = (bar.opt("minutes") as? Number)?.toDouble() ?: return@all false
                val percent = (bar.opt("usedPercent") as? Number)?.toDouble() ?: return@all false
                val reset = bar.opt("resetsAt")
                label.isNotBlank() && label.length <= 72 && label.none { it.code < 32 || it.code == 127 } &&
                    minutes in quotaMinutes && percent in 0.0..100.0 &&
                    (!bar.has("resetsAt") || (reset is Int || reset is Long) &&
                        (reset as Number).toLong() in 0..9_007_199_254_740_991L)
            }
        }
        fun validUsage(payload: JSONObject): Boolean {
            val model = payload.opt("model")
            val observedAt = payload.opt("observedAt")
            if (model != JSONObject.NULL && (model !is String || !modelId.matches(model))) return false
            if (observedAt != JSONObject.NULL && (observedAt !is String || observedAt.length > 32)) return false
            val counters = payload.opt("lastInvocation")
            return counters == JSONObject.NULL || counters is JSONObject && tokenFields.all { name ->
                val value = counters.opt(name)
                value == JSONObject.NULL || (value is Int || value is Long) &&
                    (value as Number).toLong() in 0..9_007_199_254_740_991L
            }
        }
        fun invalid(): Nothing = throw AntigravityFailure("INVALID_REQUEST", "Antigravity 请求参数无效。")
        fun string(options: JSONObject, key: String, maximum: Int): String =
            (options.opt(key) as? String)?.takeIf { it.isNotBlank() && it.length <= maximum } ?: invalid()
        fun id(options: JSONObject, key: String): String =
            string(options, key, 36).takeIf(antigravityId::matches)?.lowercase() ?: invalid()
        fun prompt(options: JSONObject): String = string(options, "text", 32767).takeUnless { '\u0000' in it } ?: invalid()
    }
}
