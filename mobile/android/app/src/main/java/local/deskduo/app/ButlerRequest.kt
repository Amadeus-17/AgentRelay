package local.deskduo.app

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.floor

private const val MAX_BUTLER_RESPONSE_BYTES = 512 * 1024L
private const val MAX_BUTLER_ID_LENGTH = 180
private const val MAX_BUTLER_SCOPE_LENGTH = 512
private const val MAX_BUTLER_WORKSPACE_LENGTH = 200
private const val MAX_BUTLER_REVISION_LENGTH = 120
private const val MAX_BUTLER_VIEW_ID_LENGTH = 128
private const val MAX_BUTLER_ALIAS_LENGTH = 120
private const val MAX_BUTLER_PROJECT_LENGTH = 120
private const val MAX_BUTLER_FACT_KEY_LENGTH = 120
private const val MAX_BUTLER_FACT_VALUE_LENGTH = 400
private const val MAX_BUTLER_WATCH_NOTE_LENGTH = 200
private const val MAX_BUTLER_ALERT_KEY_LENGTH = 240
private const val MAX_BUTLER_REASON_LENGTH = 120
private const val MAX_BUTLER_WATCH_TRIGGERS = 32
private val BUTLER_REQUEST_ID_REGEX = Regex("^[A-Za-z0-9_-]{8,36}$")
private val ALLOWED_BUTLER_AGENTS = setOf("codex", "claude", "antigravity")
private val ALLOWED_INTENT_HINT_KINDS = setOf("status", "brief", "read")
private val ALLOWED_MEMORY_ALIAS_ACTIONS = setOf("add", "remove", "set_primary")
private val ALLOWED_MEMORY_FACT_ACTIONS = setOf("add", "update", "remove")
private val ALLOWED_MEMORY_FACT_CATEGORIES = setOf("preference", "focus", "fact")
private val ALLOWED_MEMORY_CLEAR_SCOPES = setOf("all", "dossiers", "facts", "aliases")
private val ALLOWED_WATCH_TRIGGERS = setOf(
    "completed",
    "background_finished",
    "waiting",
    "failed",
    "disconnected",
)

internal data class ButlerRouteSpec(
    val method: String,
    val path: String,
    val readOnly: Boolean,
    val modelCall: Boolean,
)

private val BUTLER_ROUTES: Map<String, ButlerRouteSpec> = mapOf(
    "status" to ButlerRouteSpec(method = "GET", path = "api/butler/status", readOnly = true, modelCall = false),
    "sync" to ButlerRouteSpec(method = "POST", path = "api/butler/sync", readOnly = true, modelCall = false),
    "verify" to ButlerRouteSpec(method = "POST", path = "api/butler/verify", readOnly = true, modelCall = false),
    "clear" to ButlerRouteSpec(method = "POST", path = "api/butler/clear", readOnly = false, modelCall = false),
    "ask" to ButlerRouteSpec(method = "POST", path = "api/butler/ask", readOnly = false, modelCall = true),
    "vision" to ButlerRouteSpec(method = "POST", path = "api/butler/vision", readOnly = false, modelCall = true),
    "memory" to ButlerRouteSpec(method = "GET", path = "api/butler/memory", readOnly = true, modelCall = false),
    "memory_alias" to ButlerRouteSpec(method = "POST", path = "api/butler/memory/alias", readOnly = false, modelCall = false),
    "memory_fact" to ButlerRouteSpec(method = "POST", path = "api/butler/memory/fact", readOnly = false, modelCall = false),
    "memory_clear" to ButlerRouteSpec(method = "POST", path = "api/butler/memory/clear", readOnly = false, modelCall = false),
    "radar" to ButlerRouteSpec(method = "GET", path = "api/butler/radar", readOnly = true, modelCall = false),
    "watch" to ButlerRouteSpec(method = "POST", path = "api/butler/watch", readOnly = false, modelCall = false),
    "watch_remove" to ButlerRouteSpec(method = "POST", path = "api/butler/watch/remove", readOnly = false, modelCall = false),
    "watch_ack" to ButlerRouteSpec(method = "POST", path = "api/butler/watch/ack", readOnly = false, modelCall = false),
    "watch_mute" to ButlerRouteSpec(method = "POST", path = "api/butler/watch/mute", readOnly = false, modelCall = false),
    "tasks" to ButlerRouteSpec(method = "GET", path = "api/butler/tasks", readOnly = true, modelCall = false),
    "task_cancel" to ButlerRouteSpec(method = "POST", path = "api/butler/tasks/cancel", readOnly = false, modelCall = false),
)

/** The WebView cannot specify a network destination or read the device cookie. */
internal class ButlerRequest(options: JSONObject) {
    constructor(call: PluginCall) : this(call.data)

    val gateway: String = requiredString(options, "gateway")
    private val images: JSONArray? = optionalArray(options, "images")
    val action: String = when (val mode = optionalString(options, "mode")) {
        null -> if ((images?.length() ?: 0) > 0) "vision" else "ask"
        "ask", "vision" -> throw IllegalArgumentException("unsupported butler mode")
        else -> {
            if (mode !in BUTLER_ROUTES) throw IllegalArgumentException("unsupported butler mode")
            mode
        }
    }
    val spec: ButlerRouteSpec = BUTLER_ROUTES.getValue(action)
    val readOnly: Boolean = spec.readOnly
    val modelCall: Boolean = spec.modelCall
    private val body: String? = when (spec.method) {
        "GET" -> null
        "POST" -> buildPostBody(action, options)
        else -> throw IllegalStateException("unsupported butler method")
    }

    private fun buildPostBody(action: String, options: JSONObject): String = when (action) {
        "ask", "vision" -> JSONObject().apply {
            optionalString(options, "style")?.let { put("style", it) }
            optionalString(options, "text")?.let { put("text", it) }
            optionalArray(options, "previous")?.let { put("previous", it) }
            optionalObject(options, "pinned")?.let { put("pinned", sanitizeThreadRef(it, allowFresh = false)) }
            optionalObject(options, "openedFrom")?.let { put("openedFrom", sanitizeThreadRef(it, allowFresh = true)) }
            optionalObject(options, "explicitPin")?.let { put("explicitPin", sanitizeThreadRef(it, allowFresh = false)) }
            optionalViewId(options, "activeViewId")?.let { put("activeViewId", it) }
            optionalObject(options, "intentHint")?.let { put("intentHint", sanitizeIntentHint(it)) }
            optionalRequestId(options, "requestId")?.let { put("requestId", it) }
            if (action == "vision") put("images", images)
        }.toString()
        "sync" -> JSONObject().apply {
            optionalRequestId(options, "requestId")?.let { put("requestId", it) }
        }.toString()
        "clear" -> "{}"
        "verify" -> {
            val target = optionalObject(options, "target")
                ?: throw IllegalArgumentException("missing verify target")
            JSONObject().put("target", sanitizeVerifyTarget(target)).toString()
        }
        "memory_alias" -> sanitizeMemoryAliasPayload(options).toString()
        "memory_fact" -> sanitizeMemoryFactPayload(options).toString()
        "memory_clear" -> sanitizeMemoryClearPayload(options).toString()
        "watch" -> sanitizeWatchPayload(options).toString()
        "watch_remove", "watch_ack", "watch_mute" -> sanitizeWatchMutationPayload(action, options).toString()
        "task_cancel" -> sanitizeTaskCancelPayload(options).toString()
        else -> throw IllegalArgumentException("unsupported butler mode")
    }

    fun request(session: GatewaySession): Request {
        require(displayedGateway(session) == gateway)
        val builder = gatewayRequest(session, spec.path)
        when (spec.method) {
            "POST" -> builder.post(requireNotNull(body).toRequestBody("application/json".toMediaType()))
            "GET" -> Unit
            else -> throw IllegalStateException("unsupported butler method")
        }
        return builder.build()
    }

    fun consume(response: Response): JSObject {
        val raw = readCheckedBody(response)
        val parsed = runCatching { JSONObject(raw) }.getOrNull()
        if (response.isSuccessful && parsed != null) {
            return runCatching { JSObject(raw) }.getOrElse {
                throw ButlerError("bad_format", "管家回复格式异常，请换一种说法重试。", response.code)
            }
        }
        if (response.isSuccessful) {
            throw ButlerError("bad_format", "管家回复格式异常，请换一种说法重试。", response.code)
        }
        throw httpError(response.code, parsed)
    }

    internal fun consumeJson(response: Response): JSONObject {
        val raw = readCheckedBody(response)
        val parsed = runCatching { JSONObject(raw) }.getOrNull()
        if (response.isSuccessful && parsed != null) return parsed
        if (response.isSuccessful) {
            throw ButlerError("bad_format", "管家回复格式异常，请换一种说法重试。", response.code)
        }
        throw httpError(response.code, parsed)
    }

    private fun readCheckedBody(response: Response): String {
        val source = response.body?.source()
            ?: if (response.isSuccessful) {
                throw ButlerError("bad_format", "管家回复格式异常，请换一种说法重试。", response.code)
            } else {
                return ""
            }
        if (source.request(MAX_BUTLER_RESPONSE_BYTES + 1)) {
            throw ButlerError("response_too_large", "管家回复过长，请缩小查询范围。", response.code)
        }
        return source.readUtf8()
    }

    internal fun httpError(status: Int, data: JSONObject?): ButlerError {
        val rawCode = extractErrorCode(data)
        return when {
            status == 413 -> when (rawCode) {
                "text_too_long" -> ButlerError("text_too_long", "消息内容过长，请精简后再发。", 413)
                "context_too_long" -> ButlerError("context_too_long", "上下文较长，建议清空管家对话后重试。", 413)
                "images_too_large" -> ButlerError("images_too_large", "图片太大，请少选几张或压缩后再试。", 413)
                else -> ButlerError("payload_too_large", "请求内容过大，请精简内容或图片后再试。", 413)
            }
            rawCode == "text_too_long" -> ButlerError("text_too_long", "消息内容过长，请精简后再发。", status)
            rawCode == "context_too_long" -> ButlerError("context_too_long", "上下文较长，建议清空管家对话后重试。", status)
            rawCode == "images_too_large" -> ButlerError("images_too_large", "图片太大，请少选几张或压缩后再试。", status)
            rawCode == "payload_too_large" -> ButlerError("payload_too_large", "请求内容过大，请精简内容或图片后再试。", status)
            rawCode == "auth_required" -> ButlerError(
                "auth_required",
                "电脑端管家模型登录已失效，请在电脑检查 WorkBuddy / DSH 登录状态。",
                status,
            )
            rawCode == "quota_exceeded" -> ButlerError(
                "quota_exceeded",
                "管家模型额度暂不可用或已达上限，请稍后再试。",
                status,
            )
            rawCode == "timeout" -> ButlerError("timeout", "管家思考超时，请稍后重试或缩小查询范围。", status)
            rawCode == "cancelled" -> ButlerError("cancelled", "管家请求已取消，未自动重试。", status)
            rawCode == "dsh_missing" || rawCode == "missing" -> ButlerError(
                "dsh_missing",
                "电脑未检测到可用的管家模型组件，仍可查看本机任务状态。",
                status,
            )
            rawCode == "disabled" -> ButlerError("disabled", "电脑已关闭管家。", status)
            rawCode == "bad_format" || rawCode == "invalid_reply" -> ButlerError(
                "bad_format",
                "管家回复格式异常，请换一种说法重试。",
                status,
            )
            rawCode == "unavailable" || rawCode == "model_failed" || rawCode == "vision_failed" -> ButlerError(
                "unavailable",
                "电脑端管家模型暂时不可用，请稍后重试。",
                status,
            )
            rawCode == "busy" -> ButlerError("busy", "上一条提问还在处理，请稍后再试。", status)
            rawCode == "expired" || rawCode == "unauthorized" -> ButlerError(
                "expired",
                "配对已失效，请重新连接电脑。",
                status,
            )
            rawCode == "invalid_input" -> ButlerError("invalid_input", "请检查图片或提问内容。", status)
            rawCode == "memory_rejected_sensitive" -> ButlerError(
                "memory_rejected_sensitive",
                "为保护隐私，管家不会保存凭据、令牌或敏感路径。",
                status,
            )
            rawCode == "watch_limit_reached" -> ButlerError(
                "watch_limit_reached",
                "活跃盯办已达上限，请先取消不需要的盯办。",
                status,
            )
            rawCode == "ambiguous_alias" -> ButlerError(
                "ambiguous_alias",
                "同名目标有多个候选，请先明确指定。",
                status,
            )
            rawCode == "op_conflict" -> ButlerError(
                "op_conflict",
                "该操作已绑定到其他会话，请刷新后重试。",
                status,
            )
            rawCode == "directory_unverifiable" -> ButlerError(
                "directory_unverifiable",
                "当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。",
                status,
            )
            else -> when (status) {
                400 -> ButlerError("invalid_input", "请检查图片或提问内容。", status)
                401 -> ButlerError("expired", "配对已失效，请重新连接电脑。", status)
                403, 404 -> ButlerError("gateway_unsupported", "请将电脑端 AgentRelay 更新至最新版本。", status)
                422 -> ButlerError("bad_format", "管家回复格式异常，请换一种说法重试。", status)
                429 -> ButlerError("busy", "上一条提问还在处理，请稍后再试。", status)
                502 -> ButlerError("unavailable", "电脑端管家模型暂时不可用，请稍后重试。", status)
                503 -> ButlerError("dsh_missing", "电脑未检测到可用的管家模型组件，仍可查看本机任务状态。", status)
                504 -> ButlerError("timeout", "管家思考超时，请稍后重试或缩小查询范围。", status)
                else -> ButlerError("unavailable", "暂时无法读取管家回复。", status)
            }
        }
    }

    companion object {
        private fun extractErrorCode(data: JSONObject?): String? {
            if (data == null) return null
            val directCode = (data.opt("code") as? String)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            if (directCode != null) return directCode
            val rawError = data.opt("error")
            if (rawError is String) return rawError.trim().lowercase().takeIf { it.isNotEmpty() }
            if (rawError is JSONObject) {
                val nested = (rawError.opt("code") as? String)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
                if (nested != null) return nested
            }
            return (data.opt("reason") as? String)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        }

        private fun requiredString(obj: JSONObject, key: String, maxLength: Int = Int.MAX_VALUE): String {
            val value = obj.opt(key) as? String ?: throw IllegalArgumentException("missing $key")
            if (value.isBlank() || value.length > maxLength) throw IllegalArgumentException("invalid $key")
            return value
        }

        private fun optionalString(obj: JSONObject, key: String, maxLength: Int = Int.MAX_VALUE): String? {
            if (!obj.has(key) || obj.isNull(key)) return null
            val value = obj.opt(key) as? String ?: throw IllegalArgumentException("invalid $key")
            if (value.length > maxLength) throw IllegalArgumentException("$key too long")
            return value
        }

        private fun optionalViewId(obj: JSONObject, key: String): String? {
            val value = optionalString(obj, key, MAX_BUTLER_VIEW_ID_LENGTH) ?: return null
            if (value.isBlank()) return null
            if (value.any { it.code < 32 || it.code == 127 }) throw IllegalArgumentException("invalid $key")
            return value
        }

        private fun optionalAlertKey(obj: JSONObject, key: String): String? {
            val value = optionalString(obj, key, MAX_BUTLER_ALERT_KEY_LENGTH) ?: return null
            if (value.any { it.code < 32 || it.code == 127 }) throw IllegalArgumentException("invalid $key")
            val trimmed = value.trim()
            if (trimmed.isEmpty()) return null
            return trimmed
        }

        private fun optionalRequestId(obj: JSONObject, key: String): String? {
            if (!obj.has(key) || obj.isNull(key)) return null
            val value = obj.opt(key) as? String ?: throw IllegalArgumentException("invalid $key")
            if (!BUTLER_REQUEST_ID_REGEX.matches(value)) throw IllegalArgumentException("invalid $key")
            return value
        }

        private fun optionalBoolean(obj: JSONObject, key: String): Boolean? {
            if (!obj.has(key) || obj.isNull(key)) return null
            return obj.opt(key) as? Boolean ?: throw IllegalArgumentException("invalid $key")
        }

        private fun optionalNonNegativeLong(obj: JSONObject, key: String): Long? {
            if (!obj.has(key) || obj.isNull(key)) return null
            val parsed = when (val value = obj.opt(key)) {
                is Long -> value
                is Int -> value.toLong()
                is Short -> value.toLong()
                is Byte -> value.toLong()
                is Number -> {
                    val asDouble = value.toDouble()
                    if (
                        !asDouble.isFinite() ||
                        asDouble != floor(asDouble) ||
                        asDouble < 0.0 ||
                        asDouble >= Long.MAX_VALUE.toDouble()
                    ) {
                        throw IllegalArgumentException("invalid $key")
                    }
                    asDouble.toLong()
                }
                else -> throw IllegalArgumentException("invalid $key")
            }
            if (parsed < 0L) throw IllegalArgumentException("invalid $key")
            return parsed
        }

        private fun optionalRevision(obj: JSONObject, key: String): Any? {
            if (!obj.has(key) || obj.isNull(key)) return null
            return when (val value = obj.opt(key)) {
                is String -> {
                    if (value.length > MAX_BUTLER_REVISION_LENGTH) throw IllegalArgumentException("$key too long")
                    value
                }
                is Number -> {
                    if (!value.toDouble().isFinite()) throw IllegalArgumentException("invalid $key")
                    value
                }
                else -> throw IllegalArgumentException("invalid $key")
            }
        }

        private fun optionalArray(obj: JSONObject, key: String): JSONArray? {
            if (!obj.has(key) || obj.isNull(key)) return null
            return obj.opt(key) as? JSONArray ?: throw IllegalArgumentException("invalid $key")
        }

        private fun optionalObject(obj: JSONObject, key: String): JSONObject? {
            if (!obj.has(key) || obj.isNull(key)) return null
            return obj.opt(key) as? JSONObject ?: throw IllegalArgumentException("invalid $key")
        }

        private fun sanitizeThreadRef(ref: JSONObject, allowFresh: Boolean): JSONObject {
            val agent = requiredString(ref, "agent", 32)
            if (agent !in ALLOWED_BUTLER_AGENTS) throw IllegalArgumentException("invalid agent")
            val id = requiredString(ref, "id", MAX_BUTLER_ID_LENGTH)
            return JSONObject().put("agent", agent).put("id", id).apply {
                optionalString(ref, "scope", MAX_BUTLER_SCOPE_LENGTH)?.let { put("scope", it) }
                if (allowFresh && ref.has("fresh") && !ref.isNull("fresh")) {
                    val fresh = ref.opt("fresh") as? Boolean ?: throw IllegalArgumentException("invalid fresh")
                    put("fresh", fresh)
                }
            }
        }

        private fun sanitizeVerifyTarget(target: JSONObject): JSONObject =
            sanitizeThreadRef(target, allowFresh = false).apply {
                optionalString(target, "workspace", MAX_BUTLER_WORKSPACE_LENGTH)?.let { put("workspace", it) }
                optionalRevision(target, "revision")?.let { put("revision", it) }
            }

        private fun sanitizeMemoryAliasPayload(options: JSONObject): JSONObject {
            val aliasAction = requiredString(options, "action", 32)
            if (aliasAction !in ALLOWED_MEMORY_ALIAS_ACTIONS) {
                throw IllegalArgumentException("invalid memory_alias action")
            }
            val id = optionalString(options, "id", MAX_BUTLER_ID_LENGTH)
            val alias = if (aliasAction == "remove" && !id.isNullOrBlank()) {
                optionalString(options, "alias", MAX_BUTLER_ALIAS_LENGTH)
            } else {
                requiredString(options, "alias", MAX_BUTLER_ALIAS_LENGTH)
            }
            val target = if (aliasAction == "remove") {
                optionalObject(options, "target")?.let(::sanitizeVerifyTarget)
            } else {
                val rawTarget = optionalObject(options, "target")
                    ?: throw IllegalArgumentException("missing memory_alias target")
                sanitizeVerifyTarget(rawTarget)
            }
            return JSONObject().apply {
                put("action", aliasAction)
                alias?.let { put("alias", it) }
                optionalString(options, "project", MAX_BUTLER_PROJECT_LENGTH)?.let { put("project", it) }
                target?.let { put("target", it) }
                id?.let { put("id", it) }
            }
        }

        private fun sanitizeMemoryFactPayload(options: JSONObject): JSONObject {
            val factAction = requiredString(options, "action", 32)
            if (factAction !in ALLOWED_MEMORY_FACT_ACTIONS) {
                throw IllegalArgumentException("invalid memory_fact action")
            }
            val category = optionalString(options, "category", 32)?.also {
                if (it !in ALLOWED_MEMORY_FACT_CATEGORIES) {
                    throw IllegalArgumentException("invalid memory_fact category")
                }
            }
            return JSONObject().apply {
                put("action", factAction)
                optionalString(options, "id", MAX_BUTLER_ID_LENGTH)?.let { put("id", it) }
                category?.let { put("category", it) }
                optionalString(options, "key", MAX_BUTLER_FACT_KEY_LENGTH)?.let { put("key", it) }
                optionalString(options, "value", MAX_BUTLER_FACT_VALUE_LENGTH)?.let { put("value", it) }
            }
        }

        private fun sanitizeMemoryClearPayload(options: JSONObject): JSONObject {
            val scope = optionalString(options, "scope", 32)?.also {
                if (it !in ALLOWED_MEMORY_CLEAR_SCOPES) {
                    throw IllegalArgumentException("invalid memory_clear scope")
                }
            }
            return JSONObject().apply {
                scope?.let { put("scope", it) }
            }
        }

        private fun sanitizeWatchTriggers(raw: JSONArray): JSONArray {
            if (raw.length() > MAX_BUTLER_WATCH_TRIGGERS) {
                throw IllegalArgumentException("too many watch triggers")
            }
            return JSONArray().apply {
                for (i in 0 until raw.length()) {
                    val value = raw.opt(i) as? String ?: throw IllegalArgumentException("invalid watch trigger")
                    if (value !in ALLOWED_WATCH_TRIGGERS) throw IllegalArgumentException("invalid watch trigger")
                    put(value)
                }
            }
        }

        private fun sanitizeWatchPayload(options: JSONObject): JSONObject {
            val target = optionalObject(options, "target")
                ?: throw IllegalArgumentException("missing watch target")
            val triggers = optionalArray(options, "triggers")?.let(::sanitizeWatchTriggers)
            return JSONObject().apply {
                put("target", sanitizeVerifyTarget(target))
                triggers?.let { put("triggers", it) }
                optionalString(options, "note", MAX_BUTLER_WATCH_NOTE_LENGTH)?.let { put("note", it) }
                optionalString(options, "taskId", MAX_BUTLER_ID_LENGTH)?.let { put("taskId", it) }
                optionalString(options, "opId", MAX_BUTLER_ID_LENGTH)?.let { put("opId", it) }
            }
        }

        private fun sanitizeWatchMutationPayload(action: String, options: JSONObject): JSONObject =
            JSONObject().apply {
                optionalString(options, "watchId", MAX_BUTLER_ID_LENGTH)?.let { put("watchId", it) }
                optionalObject(options, "target")?.let { put("target", sanitizeThreadRef(it, allowFresh = false)) }
                if (action == "watch_ack") {
                    optionalAlertKey(options, "alertKey")?.let { put("alertKey", it) }
                }
                if (action == "watch_mute") {
                    optionalBoolean(options, "muted")?.let { put("muted", it) }
                    optionalNonNegativeLong(options, "ttlMs")?.let { put("ttlMs", it) }
                }
            }

        private fun sanitizeTaskCancelPayload(options: JSONObject): JSONObject {
            val taskId = requiredString(options, "taskId", MAX_BUTLER_ID_LENGTH)
            return JSONObject().apply {
                put("taskId", taskId)
                optionalString(options, "reason", MAX_BUTLER_REASON_LENGTH)?.let { put("reason", it) }
            }
        }

        private fun sanitizeIntentHint(hint: JSONObject): JSONObject {
            val kind = requiredString(hint, "kind", 16)
            if (kind !in ALLOWED_INTENT_HINT_KINDS) throw IllegalArgumentException("invalid intentHint kind")
            return JSONObject().put("kind", kind).apply {
                when (kind) {
                    "status", "brief" -> {
                        optionalString(hint, "filter", 32)?.takeIf { it.isNotBlank() }?.let { put("filter", it) }
                        optionalString(hint, "agent", 32)?.let { agent ->
                            if (agent.isNotEmpty() && agent !in ALLOWED_BUTLER_AGENTS) {
                                throw IllegalArgumentException("invalid intentHint agent")
                            }
                            put("agent", agent)
                        }
                    }
                    "read" -> {
                        val target = optionalObject(hint, "target")
                            ?: throw IllegalArgumentException("missing intentHint target")
                        put("target", sanitizeThreadRef(target, allowFresh = false))
                    }
                }
            }
        }
    }
}

internal class ButlerError(
    val code: String,
    override val message: String,
    val httpStatus: Int = 0,
) : Exception(message)

internal fun shouldClearPairedSession(httpStatus: Int, errorCode: String?): Boolean {
    if (httpStatus != 401) return false
    val normalized = errorCode?.trim()?.lowercase().orEmpty()
    return normalized.isEmpty() || normalized == "expired" || normalized == "unauthorized"
}

internal fun butlerFailurePayload(error: Throwable): Pair<String, String> = when {
    error is ButlerError -> error.message to error.code
    phonePinMismatch(error) -> "电脑证书指纹不匹配，请核对配对身份。" to "pin_mismatch"
    else -> "电脑连接暂时中断。管家没有自动重发提问。" to "network_error"
}
