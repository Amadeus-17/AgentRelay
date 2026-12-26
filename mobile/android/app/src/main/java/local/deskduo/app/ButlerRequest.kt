package local.deskduo.app

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** The WebView cannot specify a network destination or read the device cookie. */
internal class ButlerRequest(call: PluginCall) {
    val gateway = requireNotNull(call.getString("gateway"))
    private val images = call.getArray("images")
    private val action = when (call.getString("mode")) {
        "status" -> "status"
        "sync" -> "sync"
        "clear" -> "clear"
        null -> if ((images?.length() ?: 0) > 0) "vision" else "ask"
        else -> throw IllegalArgumentException()
    }
    val readOnly = action == "status" || action == "sync"
    val modelCall = action == "ask" || action == "vision"
    private val body = if (modelCall) JSObject()
        .put("style", call.getString("style")).put("text", call.getString("text"))
        .put("previous", call.getArray("previous")).put("pinned", call.getObject("pinned"))
        .apply { if (action == "vision") put("images", images) }.toString() else "{}"

    fun request(session: GatewaySession): Request {
        require(displayedGateway(session) == gateway)
        val builder = gatewayRequest(session, "api/butler/$action")
        if (action != "status") builder.post(body.toRequestBody("application/json".toMediaType()))
        return builder.build()
    }

    fun consume(response: Response): JSObject {
        val source = response.body?.source() ?: error("missing body")
        if (source.request(512 * 1024L + 1)) throw ButlerError("管家回复过长，请缩小查询范围。")
        val data = runCatching { JSObject(source.readUtf8()) }.getOrNull()
        if (response.isSuccessful && data != null) return data
        throw ButlerError(when (response.code) {
            400 -> "请检查图片或提问内容。"
            401 -> "配对已失效，请重新连接电脑。"
            403,404 -> "请将电脑端 AgentRelay 更新至 0.6.83 或更高版本。"
            413 -> "图片过大，请减少图片后再试。"
            422 -> "没读懂回复，请换个说法。"
            429 -> "上一条提问还在处理，请稍后再试。"
            502 -> if (action == "vision") "Flash 未能处理图片，请检查 WorkBuddy 登录。"
                else "Flash 没有应答，请检查电脑的 DSH 和 WorkBuddy 登录。"
            503 -> if (data?.optString("error") == "disabled") "电脑已关闭管家。" else "电脑未安装 DSH 或 WorkBuddy 插件。"
            504 -> "管家请求超时，未自动重试。"
            else -> "暂时无法读取管家回复。"
        })
    }
}
internal class ButlerError(override val message: String): Exception(message)
