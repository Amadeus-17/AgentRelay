package local.deskduo.app

import android.content.SharedPreferences
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import java.net.InetAddress

private const val MAX_NETWORKS = 12
private const val MAX_SUBNETS = 12
private const val MEMORY_KEY = "routes_by_network"
internal const val CELLULAR_NETWORK_KEY = "cellular"
private const val CELLULAR_KEY = CELLULAR_NETWORK_KEY
private val localKey = Regex("local:[a-fA-F0-9:.]+/[0-9]{1,3}(?:,[a-fA-F0-9:.]+/[0-9]{1,3})*")
private val relayRouteKey = Regex("relay:[A-Za-z0-9._-]{1,64}")
private val nonRouteFailureReasons = setOf("heartbeat", "background", "resume_reselect", "closed", "timeout")

/** The caller passes only Wi-Fi/Ethernet links. Mobile leases never contribute to the key. */
internal fun phoneRouteNetworkKey(wifiEthernet: Iterable<Pair<InetAddress, Int>>): String {
    val subnets = wifiEthernet.mapNotNull { (address, prefix) ->
        val bytes = address.address
        if (prefix !in 1..(bytes.size * 8) || address.isAnyLocalAddress || address.isLinkLocalAddress ||
            address.isLoopbackAddress || address.isMulticastAddress ||
            bytes.size == 4 && isTailnetIp(address.hostAddress.orEmpty())) return@mapNotNull null

        val masked = ByteArray(bytes.size) { index ->
            val bits = (prefix - index * 8).coerceIn(0, 8)
            (bytes[index].toInt() and (255 shl (8 - bits))).toByte()
        }
        val host = InetAddress.getByAddress(masked).hostAddress.orEmpty()
        "$host/$prefix"
    }.distinct().sorted().take(MAX_SUBNETS)
    return if (subnets.isEmpty()) CELLULAR_KEY else subnets.joinToString(",", prefix = "local:")
}

internal fun phoneRouteKey(session: GatewaySession): String = when {
    session.relayRoute != null -> "relay:${session.relayRoute.id}"
    session.lanRoute != null -> session.lanRoute
    else -> "tailnet:${session.useFallback}"
}

internal fun orderPhoneRoutes(
    candidates: List<GatewaySession>,
    remembered: String?,
    preferredLan: String?,
    avoid: GatewaySession?,
    onCellular: Boolean = false,
    vpnActive: Boolean = true,
    isOnLocalSubnet: (String) -> Boolean,
): List<GatewaySession> {
    val unique = candidates.filter {
        it.allowsRoute(it.routeKind) &&
            !(onCellular && it.routeMode == PhoneRouteMode.LAN_ONLY)
    }.distinctBy(::phoneRouteKey)
    val avoidKey = avoid?.let(::phoneRouteKey)
    val preferred = unique.firstOrNull()?.preferredRoute
    if (onCellular && unique.any { it.routeKind != RouteKind.LAN }) {
        val remoteOnly = unique.filter { it.routeKind != RouteKind.LAN }
        val (deferred, available) = remoteOnly.partition { phoneRouteKey(it) == avoidKey }
        val (relay, tailnet) = available.partition { it.routeKind == RouteKind.RELAY }
        val sortedRelay = relay.sortedByDescending { phoneRouteKey(it) == remembered }
        val sortedTailnet = tailnet.sortedWith(
            compareByDescending<GatewaySession> { phoneRouteKey(it) == remembered }
                .thenByDescending { it.useFallback },
        )
        return when (preferred) {
            "relay" -> sortedRelay + sortedTailnet + deferred
            "tailscale" -> sortedTailnet + sortedRelay + deferred
            else -> when {
                !vpnActive && sortedRelay.isNotEmpty() -> sortedRelay + sortedTailnet + deferred
                remembered?.startsWith("relay:") == true -> sortedRelay + sortedTailnet + deferred
                else -> sortedTailnet + sortedRelay + deferred
            }
        }
    }
    val (deferred, available) = unique.partition { phoneRouteKey(it) == avoidKey }
    val lan = available.filter { it.routeKind == RouteKind.LAN }
    val tailnet = available.filter { it.routeKind == RouteKind.TAILSCALE }
    val relay = available.filter { it.routeKind == RouteKind.RELAY }
    val (nearby, other) = lan.partition { isOnLocalSubnet(requireNotNull(it.lanRoute)) }
    val sortedLan = nearby.sortedWith(compareByDescending<GatewaySession> { phoneRouteKey(it) == remembered }
        .thenByDescending { it.lanRoute == preferredLan })
    val sortedTailnet = tailnet.sortedWith(compareByDescending<GatewaySession> { phoneRouteKey(it) == remembered }
        .thenByDescending { it.useFallback })
    val sortedRelay = relay.sortedByDescending { phoneRouteKey(it) == remembered }
    // Unified remote fallback order across cellular and Wi-Fi: never let an inactive/stale VPN
    // or old tailnet memory bury an available Relay behind an 18s serial Tailscale timeout.
    val remoteBackups = when {
        !vpnActive && sortedRelay.isNotEmpty() -> sortedRelay + sortedTailnet
        remembered?.startsWith("relay:") == true -> sortedRelay + sortedTailnet
        else -> sortedTailnet + sortedRelay
    }
    // A remembered address is a hint inside its route class. An unrelated Wi-Fi
    // with the same private numbering can never authenticate without the paired cert.
    return when (preferred) {
        "relay" -> sortedRelay + sortedLan + sortedTailnet + other + deferred
        "tailscale" -> sortedTailnet + sortedLan + sortedRelay + other + deferred
        "lan" -> (sortedLan + other).let { it.take(1) + remoteBackups + it.drop(1) + deferred }
        else -> sortedLan.take(1) + remoteBackups + sortedLan.drop(1) + other + deferred
    }
}

internal fun directTailnetRoute(ordered: List<GatewaySession>): GatewaySession? =
    ordered.firstOrNull { it.routeKind == RouteKind.TAILSCALE && it.useFallback }
        ?: ordered.firstOrNull { it.routeKind == RouteKind.TAILSCALE }

internal fun directRemoteRoute(ordered: List<GatewaySession>): GatewaySession? = when (ordered.firstOrNull()?.routeKind) {
    RouteKind.RELAY -> ordered.first()
    RouteKind.TAILSCALE -> directTailnetRoute(ordered)
    else -> directTailnetRoute(ordered) ?: ordered.firstOrNull { it.routeKind == RouteKind.RELAY }
}

internal fun directRememberedRoute(
    ordered: List<GatewaySession>,
    networkKey: String,
    remembered: String?,
    isOnLocalSubnet: (String) -> Boolean,
): GatewaySession? {
    if (remembered == null) return null
    val candidate = ordered.firstOrNull { phoneRouteKey(it) == remembered } ?: return null
    if (!candidate.allowsRoute(candidate.routeKind)) return null
    if (candidate.preferredRoute == "tailscale" && candidate.routeKind != RouteKind.TAILSCALE &&
        ordered.any { it.routeKind == RouteKind.TAILSCALE }
    ) return null
    if (candidate.preferredRoute == "relay" && candidate.routeKind != RouteKind.RELAY &&
        ordered.any { it.routeKind == RouteKind.RELAY }
    ) return null
    return when {
        networkKey == CELLULAR_NETWORK_KEY -> candidate.takeIf { it.routeKind != RouteKind.LAN }
        candidate.routeKind == RouteKind.LAN && isOnLocalSubnet(requireNotNull(candidate.lanRoute)) -> candidate
        candidate.routeKind == RouteKind.RELAY && candidate.preferredRoute == "relay" -> candidate
        else -> null
    }
}

/**
 * Filters out private LAN candidates whenever the active network is confirmed pure cellular
 * (no Wi-Fi or Ethernet link). Kept separate from [orderPhoneRoutes] so legacy ordering tests
 * on LAN-only pairings remain backward-compatible while the connection engine never initiates
 * private-IP probes over cellular.
 */
internal fun filterProbingCandidatesForNetwork(
    candidates: List<GatewaySession>,
    networkKey: String,
): List<GatewaySession> =
    if (networkKey == CELLULAR_NETWORK_KEY) {
        candidates.filter { it.routeKind != RouteKind.LAN }
    } else {
        candidates
    }

/**
 * Selects an unprobed direct WebSocket shortcut only when doing so cannot starve a healthy
 * backup route behind an un-VPN'd Tailscale blackhole, stale route memory, or a colliding
 * same-subnet foreign Wi-Fi private IP.
 *
 * Unified across 4G/5G and Wi-Fi:
 * - Whenever multiple route classes exist (e.g. LAN + Relay/Tailscale, or Tailscale + Relay)
 *   or multiple relays exist, returns `null` so `chooseRoute` runs the bounded 300ms staggered
 *   pinned-auth race.
 * - Only allows direct shortcut for a single unambiguous route class (e.g. single Relay,
 *   LAN-only single remembered same-subnet URL, or Tailscale-only with active VPN/single URL).
 */
internal fun selectDirectRouteShortcut(
    ordered: List<GatewaySession>,
    networkKey: String,
    remembered: String?,
    vpnActive: Boolean,
    isOnLocalSubnet: (String) -> Boolean,
): GatewaySession? {
    val eligible = filterProbingCandidatesForNetwork(ordered, networkKey)
    if (eligible.isEmpty()) return null
    val distinctKinds = eligible.map { it.routeKind }.distinct()
    if (distinctKinds.size > 1) return null
    return when (distinctKinds.single()) {
        RouteKind.RELAY -> eligible.singleOrNull()
        RouteKind.LAN -> if (eligible.size == 1) {
            directRememberedRoute(eligible, networkKey, remembered, isOnLocalSubnet)
        } else {
            null
        }
        RouteKind.TAILSCALE -> {
            if (!vpnActive && eligible.size > 1) return null
            directRememberedRoute(eligible, networkKey, remembered, isOnLocalSubnet)
                ?: directRemoteRoute(eligible)
        }
    }
}

// Android can reclaim established TCP sockets when the process becomes cached.
// Do not penalize that address until an actual connection attempt fails.
internal fun shouldMarkFailedRoute(reason: String, parked: Boolean = false, established: Boolean = false): Boolean =
    reason !in nonRouteFailureReasons && !(parked && established && reason == "io")

private fun validNetworkKey(value: String): Boolean = value == CELLULAR_KEY ||
    value.length <= 600 && localKey.matches(value)

private fun validRouteKey(value: String): Boolean {
    if (value == "tailnet:true" || value == "tailnet:false") return true
    if (relayRouteKey.matches(value)) return true
    if (value.length > 128) return false
    val url = value.toHttpUrlOrNull() ?: return false
    return value == url.toString() && url.isHttps && isPrivateIp(url.host) && url.username.isEmpty() && url.password.isEmpty() &&
        url.encodedPath == "/" && url.query == null && url.fragment == null
}

/** Route preference is not route authorization. It carries no session or credential material. */
internal class PhoneRouteMemory(read: () -> String?, private val write: (String?) -> Unit) {
    constructor(preferences: SharedPreferences) : this(
        { preferences.getString(MEMORY_KEY, null) },
        { value -> preferences.edit().putString(MEMORY_KEY, value).apply() },
    )

    private val entries = linkedMapOf<String, String>().apply {
        val encoded = runCatching(read).getOrNull()
        if (encoded != null && encoded.length <= MAX_NETWORKS * 800) {
            val rows = runCatching { JSONArray(encoded) }.getOrNull()
            if (rows != null) for (index in maxOf(0, rows.length() - MAX_NETWORKS) until rows.length()) {
                val row = rows.optJSONArray(index) ?: continue
                if (row.length() != 2) continue
                val key = row.opt(0) as? String ?: continue
                val route = row.opt(1) as? String ?: continue
                if (validNetworkKey(key) && validRouteKey(route)) put(key, route)
            }
        }
    }

    @Synchronized fun remembered(networkKey: String): String? = entries[networkKey]

    @Synchronized fun remember(networkKey: String, routeKey: String) {
        if (!validNetworkKey(networkKey) || !validRouteKey(routeKey)) return
        if (entries[networkKey] == routeKey && entries.keys.lastOrNull() == networkKey) return
        entries.remove(networkKey)
        entries[networkKey] = routeKey
        if (entries.size > MAX_NETWORKS) entries.remove(entries.keys.first())
        val rows = JSONArray()
        entries.forEach { (key, route) -> rows.put(JSONArray().put(key).put(route)) }
        write(rows.toString())
    }

    @Synchronized fun clear() {
        entries.clear()
        write(null)
    }
}
