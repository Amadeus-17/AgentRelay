package local.deskduo.app

import org.json.JSONObject
import okhttp3.Response

/** The phone can narrow the computer's choices but cannot re-enable a closed listener. */
internal enum class PhoneRouteMode(val wire: String) {
    FOLLOW("follow"), AUTO("auto"), LAN_ONLY("lan"), TAILSCALE_ONLY("tailscale"),
    LAN_FIRST("lan-first"), TAILSCALE_FIRST("tailscale-first");

    fun allows(lan: Boolean) = if (lan) this != TAILSCALE_ONLY else this != LAN_ONLY

    companion object {
        fun parse(value: String?): PhoneRouteMode? = entries.firstOrNull { it.wire == value }
    }
}

internal data class ComputerRoutePolicy(
    val revision: Long,
    val lanEnabled: Boolean,
    val tailscaleEnabled: Boolean,
    val preferred: String,
) {
    fun json() = JSONObject().put("revision", revision).put("lanEnabled", lanEnabled)
        .put("tailscaleEnabled", tailscaleEnabled).put("preferred", preferred)

    companion object {
        fun from(payload: JSONObject): ComputerRoutePolicy? {
            if (!payload.has("routePolicy")) return null // A gateway predating per-computer settings.
            val json = payload.getJSONObject("routePolicy")
            val revision = json.get("revision")
            require(revision is Int || revision is Long)
            require((revision as Number).toLong() >= 0)
            val lan = requireNotNull(json.get("lanEnabled") as? Boolean)
            val tailscale = requireNotNull(json.get("tailscaleEnabled") as? Boolean)
            val preferred = json.getString("preferred")
            require(preferred == "auto" || preferred == "lan" || preferred == "tailscale")
            return ComputerRoutePolicy(revision.toLong(), lan, tailscale, preferred)
        }
    }
}

internal fun GatewaySession.allowsRoute(lan: Boolean): Boolean =
    routeMode.allows(lan) && (if (lan) routePolicy?.lanEnabled else routePolicy?.tailscaleEnabled) != false

internal val GatewaySession.preferredRoute: String get() = when (routeMode) {
    PhoneRouteMode.FOLLOW -> routePolicy?.preferred ?: "auto"
    PhoneRouteMode.LAN_FIRST, PhoneRouteMode.LAN_ONLY -> "lan"
    PhoneRouteMode.TAILSCALE_FIRST, PhoneRouteMode.TAILSCALE_ONLY -> "tailscale"
    PhoneRouteMode.AUTO -> "auto"
}

internal fun GatewaySession.needsPolicyReconnect(updated: GatewaySession): Boolean =
    !updated.allowsRoute(lanRoute != null) || preferredRoute != updated.preferredRoute ||
        (routePolicy != updated.routePolicy && when (updated.preferredRoute) {
            "lan" -> lanRoute == null && updated.allowsRoute(true)
            "tailscale" -> lanRoute != null && updated.allowsRoute(false)
            else -> false
        })

// A permission refusal is not a lost login. Only use explicit server signals,
// never infer a device policy from a generic 403 or an unrelated RPC error.
internal fun phoneAccessNotice(response: Response): String? {
    if (response.code != 403) return null
    return when (runCatching { JSONObject(response.peekBody(1024L).string()).optString("code") }.getOrNull()) {
        "device_paused" -> "paused"
        "device_readonly" -> "readonly"
        else -> null
    }
}

internal fun phoneReadOnlyRefusal(frame: JSONObject): Boolean {
    val error = frame.optJSONObject("error") ?: return false
    return when (frame.optString("type")) {
        "rpc.error" -> error.optInt("code") == -32003 && error.optString("message") == "此设备仅可查看，无法执行操作。"
        "server.request.failed" -> error.optString("message") == "此设备仅可查看，无法提交审批或回答。"
        else -> false
    }
}
