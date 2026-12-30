package local.deskduo.app

import org.json.JSONObject
import okhttp3.Response

/** Transport classes supported by AgentRelay phone routing. */
internal enum class RouteKind { LAN, TAILSCALE, RELAY }

/** The phone can narrow the computer's choices but cannot re-enable a closed listener. */
internal enum class PhoneRouteMode(val wire: String) {
    FOLLOW("follow"),
    AUTO("auto"),
    LAN_ONLY("lan"),
    TAILSCALE_ONLY("tailscale"),
    RELAY_ONLY("relay"),
    LAN_FIRST("lan-first"),
    TAILSCALE_FIRST("tailscale-first"),
    RELAY_FIRST("relay-first");

    fun allows(kind: RouteKind): Boolean = when (this) {
        LAN_ONLY -> kind == RouteKind.LAN
        TAILSCALE_ONLY -> kind == RouteKind.TAILSCALE
        RELAY_ONLY -> kind == RouteKind.RELAY
        else -> true
    }

    fun allows(lan: Boolean): Boolean = allows(if (lan) RouteKind.LAN else RouteKind.TAILSCALE)

    companion object {
        fun parse(value: String?): PhoneRouteMode? = entries.firstOrNull { it.wire == value }
    }
}

internal data class ComputerRoutePolicy(
    val revision: Long,
    val lanEnabled: Boolean,
    val tailscaleEnabled: Boolean,
    val preferred: String,
    val relayEnabled: Boolean = false,
    val preferredV2: String? = null,
) {
    fun effectivePreferred(): String = preferredV2?.ifEmpty { null } ?: preferred

    fun json(): JSONObject = JSONObject()
        .put("revision", revision)
        .put("lanEnabled", lanEnabled)
        .put("tailscaleEnabled", tailscaleEnabled)
        .put("relayEnabled", relayEnabled)
        .put("preferred", preferred)
        .apply {
            if (!preferredV2.isNullOrEmpty()) put("preferredV2", preferredV2)
        }

    companion object {
        private fun isValidPreferred(value: String): Boolean =
            value == "auto" || value == "lan" || value == "tailscale" || value == "relay"

        fun from(payload: JSONObject): ComputerRoutePolicy? {
            if (!payload.has("routePolicy")) return null // A gateway predating per-computer settings.
            val json = payload.getJSONObject("routePolicy")
            val revision = json.get("revision")
            require(revision is Int || revision is Long)
            require((revision as Number).toLong() >= 0)
            val lan = requireNotNull(json.get("lanEnabled") as? Boolean)
            val tailscale = requireNotNull(json.get("tailscaleEnabled") as? Boolean)
            val relay = if (json.has("relayEnabled") && !json.isNull("relayEnabled")) {
                requireNotNull(json.get("relayEnabled") as? Boolean)
            } else false
            val preferred = json.getString("preferred")
            require(isValidPreferred(preferred))
            val rawPreferredV2 = if (json.has("preferredV2") && !json.isNull("preferredV2")) {
                val raw = json.get("preferredV2")
                require(raw is String)
                raw.ifEmpty { null }
            } else null
            val effective = rawPreferredV2 ?: preferred
            require(isValidPreferred(effective))
            return ComputerRoutePolicy(
                revision = revision.toLong(),
                lanEnabled = lan,
                tailscaleEnabled = tailscale,
                preferred = preferred,
                relayEnabled = relay,
                preferredV2 = rawPreferredV2,
            )
        }
    }
}

internal val GatewaySession.routeKind: RouteKind
    get() = when {
        relayRoute != null -> RouteKind.RELAY
        lanRoute != null -> RouteKind.LAN
        else -> RouteKind.TAILSCALE
    }

internal fun GatewaySession.allowsRoute(kind: RouteKind): Boolean =
    routeMode.allows(kind) && when (kind) {
        RouteKind.LAN -> routePolicy?.lanEnabled != false
        RouteKind.TAILSCALE -> routePolicy?.tailscaleEnabled != false
        RouteKind.RELAY -> routePolicy?.relayEnabled != false
    }

internal fun GatewaySession.allowsRoute(lan: Boolean): Boolean =
    allowsRoute(if (lan) RouteKind.LAN else RouteKind.TAILSCALE)

internal val GatewaySession.preferredRoute: String get() = when (routeMode) {
    PhoneRouteMode.FOLLOW -> routePolicy?.effectivePreferred() ?: "auto"
    PhoneRouteMode.LAN_FIRST, PhoneRouteMode.LAN_ONLY -> "lan"
    PhoneRouteMode.TAILSCALE_FIRST, PhoneRouteMode.TAILSCALE_ONLY -> "tailscale"
    PhoneRouteMode.RELAY_FIRST, PhoneRouteMode.RELAY_ONLY -> "relay"
    PhoneRouteMode.AUTO -> "auto"
}

internal fun GatewaySession.needsPolicyReconnect(updated: GatewaySession): Boolean =
    !updated.allowsRoute(routeKind) || preferredRoute != updated.preferredRoute ||
        (routePolicy != updated.routePolicy && when (updated.preferredRoute) {
            "lan" -> routeKind != RouteKind.LAN && updated.allowsRoute(RouteKind.LAN)
            "tailscale" -> routeKind != RouteKind.TAILSCALE && updated.allowsRoute(RouteKind.TAILSCALE)
            "relay" -> routeKind != RouteKind.RELAY && updated.allowsRoute(RouteKind.RELAY)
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
