package local.deskduo.app

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject

private const val MAX_BUTLER_RESPONSE_BYTES = 512 * 1024L
private const val MAX_BUTLER_ID_LENGTH = 180
private const val MAX_BUTLER_VIEW_ID_LENGTH = 128
private val ALLOWED_BUTLER_AGENTS = setOf("codex", "claude", "antigravity")
private val ALLOWED_INTENT_HINT_KINDS = setOf("status", "brief", "read")

/** The WebView cannot specify a network destination or read the device cookie. */
internal class ButlerRequest(options: JSONObject) {
    constructor(call: PluginCall) : this(call.data)

    val gateway: String = requiredString(options, "gateway")
    private val images: JSONArray? = optionalArray(options, "images")
    val action: String = when (optionalString(options, "mode")) {
        "status" -> "status"
        "sync" -> "sync"
        "clear" -> "clear"
        "verify" -> "verify"
        null -> if ((images?.length() ?: 0) > 0) "vision" else "ask"
        else -> throw IllegalArgumentException("unsupported butler mode")
    }
    val readOnly: Boolean = action == "status" || action == "sync" || action == "verify"
    val modelCall: Boolean = action == "ask" || action == "vision"
    private val body: String = when {
        modelCall -> JSONObject().apply {
            optionalString(options, "style")?.let { put("style", it) }
            optionalString(options, "text")?.let { put("text", it) }
            optionalArray(options, "previous")?.let { put("previous", it) }
            optionalObject(options, "pinned")?.let { put("pinned", sanitizeThreadRef(it, allowFresh = false)) }
            optionalObject(options, "openedFrom")?.let { put("openedFrom", sanitizeThreadRef(it, allowFresh = true)) }
            optionalObject(options, "explicitPin")?.let { put("explicitPin", sanitizeThreadRef(it, allowFresh = false)) }
            optionalViewId(options, "activeViewId")?.let { put("activeViewId", it) }
            optionalObject(options, "intentHint")?.let { put("intentHint", sanitizeIntentHint(it)) }
            if (action == "vision") put("images", images)
        }.toString()
        action == "verify" -> {
            val target = optionalObject(options, "target")
                ?: throw IllegalArgumentException("missing verify target")
            JSONObject().put("target", sanitizeVerifyTarget(target)).toString()
        }
        else -> "{}"
    }

    fun request(session: GatewaySession): Request {
        require(displayedGateway(session) == gateway)
        val builder = gatewayRequest(session, "api/butler/$action")
        if (action != "status") builder.post(body.toRequestBody("application/json".toMediaType()))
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
                return (rawError.opt("code") as? String)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            }
            return null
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
                optionalString(ref, "scope", MAX_BUTLER_ID_LENGTH)?.let { put("scope", it) }
                if (allowFresh && ref.has("fresh") && !ref.isNull("fresh")) {
                    val fresh = ref.opt("fresh") as? Boolean ?: throw IllegalArgumentException("invalid fresh")
                    put("fresh", fresh)
                }
            }
        }

        private fun sanitizeVerifyTarget(target: JSONObject): JSONObject =
            sanitizeThreadRef(target, allowFresh = false).apply {
                optionalString(target, "workspace", MAX_BUTLER_ID_LENGTH)?.let { put("workspace", it) }
                optionalString(target, "revision", MAX_BUTLER_ID_LENGTH)?.let { put("revision", it) }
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
