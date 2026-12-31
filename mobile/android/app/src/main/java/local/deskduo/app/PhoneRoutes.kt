package local.deskduo.app

import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

private val sha256 = Regex("[0-9a-f]{64}")
internal const val RELAY_SYNTHETIC_HOST = "agentrelay.local"
internal const val RELAY_SYNTHETIC_ORIGIN = "https://agentrelay.local/"
internal const val MAX_RELAYS = 16

// OkHttp's ConnectionPool compares Dns via equals() when matching pooled sockets
// (it does NOT compare socketFactory). Scoping RelaySyntheticDns to the relay's
// full outer identity guarantees pooled sockets are reused only for the exact
// same relay endpoint, outer fingerprint, role, and credential.
internal data class RelaySyntheticDns(
    val relayId: String,
    val host: String,
    val port: Int,
    val fingerprint: String,
    val gatewayId: String,
    val subjectId: String?,
    val secretHash: String?,
    val pairing: Boolean,
) : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        if (hostname != RELAY_SYNTHETIC_HOST) throw UnknownHostException(hostname)
        return listOf(InetAddress.getByAddress(RELAY_SYNTHETIC_HOST, byteArrayOf(127, 0, 0, 1)))
    }

    companion object {
        fun forRelay(relay: RelayEndpoint, pairing: Boolean): RelaySyntheticDns {
            val subjectId = if (pairing) relay.pairId else relay.deviceId
            val rawSecret = if (pairing) relay.pairSecret else relay.deviceSecret
            val secretHash = rawSecret?.let { secret ->
                deriveRelayKey(secret).joinToString("") { "%02x".format(it.toInt() and 0xff) }
            }
            return RelaySyntheticDns(
                relayId = relay.id,
                host = relay.host,
                port = relay.port,
                fingerprint = relay.fingerprint,
                gatewayId = relay.gatewayId,
                subjectId = subjectId,
                secretHash = secretHash,
                pairing = pairing,
            )
        }
    }
}

// A re-pair is a new transport address for the same local data only if the
// server proves possession of the same certificate during the TLS redemption.
internal fun pairingNamespace(fingerprint: String, known: Map<String, String>): String {
    require(sha256.matches(fingerprint))
    return known[fingerprint] ?: "agentrelay:$fingerprint"
}

internal fun pairingAssociation(session: GatewaySession?): Pair<String, String>? {
    if (session == null) return null
    val pin = session.fingerprint?.takeIf(sha256::matches) ?: return null
    return pin to displayedGateway(session)
}

internal fun isPrivateIp(host: String): Boolean {
    val (a, b) = host.split('.').map { it.toIntOrNull() ?: -1 }
        .takeIf { it.size == 4 && it.all { value -> value in 0..255 } } ?: return false
    return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168)
}

private fun HttpUrl.isOrigin() =
    username.isEmpty() && password.isEmpty() && encodedPath == "/" && query == null && fragment == null

private fun JSONObject.origins(field: String, limit: Int): List<HttpUrl> {
    val urls = optJSONArray(field) ?: return emptyList()
    require(urls.length() <= limit)
    return (0 until urls.length()).map { urls.getString(it).toHttpUrl().also { url -> require(url.isOrigin()) } }
}

internal class PairingUpgradeRequired : IllegalArgumentException("请升级电脑端并重新扫描 HTTPS 配对码，旧明文连接已停用。")

internal fun requireSecurePhoneSession(session: GatewaySession) {
    val addresses = listOfNotNull(session.origin, session.tailnetOrigin, session.lanRoute) + session.lanUrls
    if (session.fingerprint?.let(sha256::matches) != true || addresses.any { !it.toHttpUrl().isHttps }) {
        throw PairingUpgradeRequired()
    }
}

internal fun readPhoneRoutes(
    payload: JSONObject,
    saved: GatewaySession? = null,
    name: String = "",
    allowLoopback: Boolean = false,
): GatewaySession {
    saved?.let(::requireSecurePhoneSession)
    val tails = payload.origins("urls", 2)
    if (tails.any { !it.isHttps }) throw PairingUpgradeRequired()
    require(tails.all { isMagicDns(it.host) || isTailnetIp(it.host) })
    val primary = tails.firstOrNull()
    val numeric = tails.lastOrNull()?.takeIf { isTailnetIp(it.host) }
    if (tails.size == 2) require(primary != null && isMagicDns(primary.host) && numeric?.port == primary.port)
    val tailnet = primary?.toString()
    val lan = payload.origins("lanUrls", 12).map { url ->
        require(url.isHttps && isPrivateIp(url.host))
        url.toString()
    }.distinct()
    val rawRelays = payload.optJSONArray("relays")
    val parsedRelays = if (rawRelays != null) {
        require(rawRelays.length() <= MAX_RELAYS)
        val seenIds = mutableSetOf<String>()
        (0 until rawRelays.length()).map { index ->
            val endpoint = RelayEndpoint.fromJson(rawRelays.getJSONObject(index), allowLoopback = allowLoopback)
            require(seenIds.add(endpoint.id)) { "Duplicate relay id" }
            endpoint
        }
    } else null
    val disabledRelayIds: Set<String>? = if (payload.has("disabledRelayIds") && !payload.isNull("disabledRelayIds")) {
        val rawDisabled = payload.getJSONArray("disabledRelayIds")
        require(rawDisabled.length() <= MAX_RELAYS)
        (0 until rawDisabled.length()).map { index ->
            val id = rawDisabled.opt(index)
            require(id is String && relayIdRegex.matches(id)) { "Invalid disabledRelayId" }
            id
        }.toSet()
    } else null
    val pin = payload.optString("fingerprint")
    if (!sha256.matches(pin)) throw PairingUpgradeRequired()
    // Network discovery may update addresses, never the identity established by a scanned QR.
    require(saved?.fingerprint == null || saved.fingerprint == pin) { "Certificate identity changed; scan a new QR" }
    val policy = ComputerRoutePolicy.from(payload)
    val priorRelays = (saved?.relays.orEmpty() + saved?.knownRelays.orEmpty()).distinctBy { it.id }
    val savedById = priorRelays.associateBy { it.id }
    val mergedRelays: List<RelayEndpoint>
    val mergedKnownRelays: List<RelayEndpoint>
    when {
        parsedRelays == null -> {
            mergedRelays = saved?.relays.orEmpty()
            mergedKnownRelays = saved?.knownRelays.orEmpty()
        }
        policy?.relayEnabled == false && parsedRelays.isEmpty() -> {
            mergedRelays = saved?.relays.orEmpty()
            mergedKnownRelays = saved?.knownRelays.orEmpty()
        }
        else -> {
            mergedRelays = parsedRelays.map { incoming ->
                val existing = savedById[incoming.id]
                val sameRelay = existing != null &&
                    existing.fingerprint == incoming.fingerprint &&
                    existing.gatewayId == incoming.gatewayId
                when {
                    incoming.deviceId != null -> incoming.copy(pairId = null, pairSecret = null)
                    sameRelay && existing?.deviceId != null -> incoming.copy(
                        deviceId = existing.deviceId,
                        deviceSecret = existing.deviceSecret,
                    )
                    else -> incoming
                }
            }
            val activeIds = mergedRelays.map { it.id }.toSet()
            mergedKnownRelays = when {
                disabledRelayIds != null -> priorRelays
                    .filter { it.id in disabledRelayIds && it.id !in activeIds }
                    .take(MAX_RELAYS)
                parsedRelays.isEmpty() -> priorRelays.take(MAX_RELAYS)
                else -> emptyList()
            }
        }
    }
    val origin = saved?.origin
        ?: tailnet
        ?: lan.firstOrNull()
        ?: if (mergedRelays.isNotEmpty()) RELAY_SYNTHETIC_ORIGIN else error("Missing phone address")
    val identity = saved?.let(::displayedGateway) ?: primary?.toString() ?: origin
    val previousTailnet = saved?.tailnetOrigin
    val updatedRelayRoute = saved?.relayRoute?.let { current ->
        mergedRelays.firstOrNull { it.id == current.id }
    }
    return (saved ?: GatewaySession(name, origin, "", 0)).copy(
        identityOrigin = identity,
        tailnetOrigin = tailnet ?: saved?.tailnetOrigin,
        fallbackIp = if (tailnet != null) numeric?.host else saved?.fallbackIp,
        useFallback = if (tailnet != null && (tailnet != previousTailnet || numeric == null)) {
            isTailnetIp(primary.host)
        } else saved?.useFallback ?: false,
        // Keep last known disabled listeners only for a future pinned policy refresh.
        lanUrls = if (policy?.lanEnabled == false && lan.isEmpty()) saved?.lanUrls.orEmpty() else lan,
        fingerprint = pin,
        routePolicy = policy,
        relays = mergedRelays,
        relayRoute = updatedRelayRoute,
        knownRelays = mergedKnownRelays,
        quarantinedRelays = emptyList(),
    )
}

internal fun gatewayEndpoint(session: GatewaySession): HttpUrl {
    requireSecurePhoneSession(session)
    if (session.relayRoute != null) return RELAY_SYNTHETIC_ORIGIN.toHttpUrl()
    return (session.lanRoute ?: session.tailnetOrigin ?: session.origin).toHttpUrl()
}

internal fun phoneCandidates(session: GatewaySession): List<GatewaySession> {
    requireSecurePhoneSession(session)
    val lan = (listOfNotNull(session.lanRoute) + session.lanUrls).distinct()
        .map { session.copy(lanRoute = it, relayRoute = null) }
    val tailnet = session.copy(lanRoute = null, relayRoute = null)
    val address = (tailnet.tailnetOrigin ?: tailnet.origin).toHttpUrl()
    val tails = when {
        address.host == RELAY_SYNTHETIC_HOST -> emptyList()
        isPrivateIp(address.host) -> emptyList()
        isTailnetIp(address.host) -> listOf(tailnet.copy(useFallback = true))
        !isMagicDns(address.host) -> throw IllegalArgumentException("Invalid Tailnet host")
        session.fallbackIp == null -> listOf(tailnet.copy(useFallback = false))
        else -> listOf(tailnet.copy(useFallback = true), tailnet.copy(useFallback = false))
    }
    val relays = (listOfNotNull(session.relayRoute) + session.relays).distinctBy { it.id }
        .map { session.copy(lanRoute = null, relayRoute = it) }
    return (lan + tails + relays).filter { session.allowsRoute(it.routeKind) }
}

/** When the PC switched listeners while we were offline, use the old address
 * only to request updated policy, never to probe auth or send business data. */
internal fun policyRefreshCandidates(session: GatewaySession): List<GatewaySession> {
    val policyDisabled = if (session.routePolicy == null) {
        emptyList()
    } else {
        phoneCandidates(session.copy(routePolicy = null))
            .filterNot { session.allowsRoute(it.routeKind) }
            .map { it.copy(routePolicy = session.routePolicy) }
    }
    val activeRelayIds = (listOfNotNull(session.relayRoute) + session.relays).map { it.id }.toSet()
    val knownRelayCandidates = if (session.routeMode.allows(RouteKind.RELAY)) {
        session.knownRelays
            .filter { it.id !in activeRelayIds }
            .distinctBy { it.id }
            .map { session.copy(lanRoute = null, relayRoute = it) }
    } else {
        emptyList()
    }
    return (policyDisabled + knownRelayCandidates).distinctBy(::phoneRouteKey)
}

internal class LanCertificateMismatch : CertificateException("AgentRelay certificate fingerprint changed")

internal class PhoneNetwork(
    private val client: OkHttpClient,
    private val denied: ((GatewaySession, String) -> Unit)? = null,
    private val localNetworkAvailable: () -> Boolean = { true },
    private val currentSession: (() -> GatewaySession?)? = null,
) {
    private data class Pin(val host: String, val fingerprint: String)
    private data class RouteKey(
        val host: String,
        val fingerprint: String,
        val kind: RouteKind,
        val fallbackIp: String?,
        val useFallback: Boolean,
        val relay: RelayEndpoint?,
        val relayPairing: Boolean,
        val readOnly: Boolean,
        val probe: Boolean,
        val budgetMs: Long?,
        val policyOnly: Boolean,
    )

    internal val relayConnectionPool = ConnectionPool(8, 55, TimeUnit.SECONDS)
    private val lanClients = linkedMapOf<Pin, OkHttpClient>()
    private val routeClients = linkedMapOf<RouteKey, OkHttpClient>()

    @Synchronized fun forRoute(
        session: GatewaySession,
        probe: Boolean = false,
        budgetMs: Long? = null,
        readOnly: Boolean = false,
        policyOnly: Boolean = false,
        pairing: Boolean? = null,
    ): OkHttpClient {
        val origin = gatewayEndpoint(session)
        val fingerprint = session.fingerprint
        require(origin.isHttps && fingerprint != null && sha256.matches(fingerprint))
        val kind = session.routeKind
        val isLan = kind == RouteKind.LAN
        val isRelay = kind == RouteKind.RELAY
        if (isLan) require(isPrivateIp(origin.host))
        if (!session.routeMode.allows(kind) || (!policyOnly && !session.allowsRoute(kind))) {
            throw IOException("Route disabled")
        }
        if (isLan && !runCatching(localNetworkAvailable).getOrDefault(false)) {
            throw IOException("Local network unavailable")
        }
        val relay = if (isRelay) requireNotNull(session.relayRoute) else null
        val isRelayPairing = if (relay != null) (pairing ?: (relay.deviceId == null && relay.pairId != null)) else false
        val fallback = if (kind == RouteKind.TAILSCALE) session.fallbackIp?.takeIf(::isTailnetIp) else null
        val useFallback = if (kind == RouteKind.TAILSCALE) session.useFallback else false
        val effectiveBudget = if (probe) (budgetMs ?: if (isLan) 1500L else 40_000L) else null
        val key = RouteKey(
            host = origin.host,
            fingerprint = fingerprint,
            kind = kind,
            fallbackIp = fallback,
            useFallback = useFallback,
            relay = relay,
            relayPairing = isRelayPairing,
            readOnly = readOnly,
            probe = probe,
            budgetMs = effectiveBudget,
            policyOnly = policyOnly,
        )
        routeClients.remove(key)?.let { cached ->
            routeClients[key] = cached
            return cached
        }
        val tls = pinned(Pin(origin.host, fingerprint))
        val base = when (kind) {
            RouteKind.LAN -> tls
            RouteKind.TAILSCALE -> tailnetNetwork(tls, session)
            RouteKind.RELAY -> {
                val targetRelay = requireNotNull(relay)
                tls.newBuilder()
                    .connectionPool(relayConnectionPool)
                    .dns(RelaySyntheticDns.forRelay(targetRelay, pairing = isRelayPairing))
                    .socketFactory(
                        RelayTunnelSocketFactory(
                            targetRelay,
                            pairing = isRelayPairing,
                            allowLoopback = targetRelay.allowLoopback,
                        ),
                    )
                    .connectTimeout(18, TimeUnit.SECONDS)
                    .readTimeout(35, TimeUnit.SECONDS)
                    .build()
            }
        }
        val needsRetry = readOnly && !base.retryOnConnectionFailure
        val needsInterceptor = currentSession != null || policyOnly || isRelay
        val built = if (!isLan && !needsRetry && effectiveBudget == null && !needsInterceptor) {
            base
        } else {
            base.newBuilder().apply {
                if (isLan) connectTimeout(1500, TimeUnit.MILLISECONDS)
                if (needsRetry) retryOnConnectionFailure(true)
                if (effectiveBudget != null) callTimeout(effectiveBudget, TimeUnit.MILLISECONDS)
                // Also gate requests queued before a settings change. A cached client
                // can outlive its original socket, including media and background reads.
                if (needsInterceptor) addInterceptor { chain ->
                    val request = chain.request()
                    if (!request.url.isHttps || request.url.host != origin.host) throw IOException("Route changed")
                    if (policyOnly && (request.method != "GET" || request.url.encodedPath != "/api/app/routes" ||
                            request.url.query != null)) throw IOException("Only route synchronization permitted")
                    val active = try { currentSession?.invoke() } catch (failure: Exception) {
                        throw IOException("Cannot verify current route", failure)
                    }
                    val pairingRequest = request.header("Cookie") == null &&
                        (request.url.encodedPath == "/health" || request.url.encodedPath == "/api/app/pair")
                    if (isRelay && isRelayPairing && !pairingRequest) {
                        throw IOException("Pairing relay tunnel permits only /health and /api/app/pair")
                    }
                    if (currentSession != null && !pairingRequest && active?.fingerprint != fingerprint) {
                        throw IOException("Pairing changed")
                    }
                    // A fresh QR may carry a newer PC policy than the saved session.
                    // It still cannot change this phone's explicit per-device limits.
                    if (active != null && active.fingerprint == fingerprint &&
                        (!active.routeMode.allows(kind) || (!pairingRequest && !policyOnly && !active.allowsRoute(kind)))
                    ) throw IOException("Route disabled")
                    if (isLan && !runCatching(localNetworkAvailable).getOrDefault(false)) {
                        throw IOException("Local network unavailable")
                    }
                    chain.proceed(request).also { response ->
                        if (!pairingRequest && active != null && denied != null) {
                            phoneAccessNotice(response)?.let { denied.invoke(active, it) }
                        }
                    }
                }
            }.build()
        }
        if (routeClients.size >= MAX_ROUTE_CACHE) routeClients.remove(routeClients.keys.first())
        routeClients[key] = built
        return built
    }

    fun evictPools() {
        client.connectionPool.evictAll()
        relayConnectionPool.evictAll()
    }

    @Synchronized fun close() {
        evictPools()
        routeClients.clear()
        lanClients.clear()
    }

    @Synchronized private fun pinned(pin: Pin): OkHttpClient {
        lanClients.remove(pin)?.let { cached ->
            lanClients[pin] = cached
            return cached
        }
        if (lanClients.size >= MAX_PIN_CACHE) lanClients.remove(lanClients.keys.first())
        val expected = pin.fingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val trust = object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                throw CertificateException("Client certificates are not used")
            }
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull() ?: throw CertificateException("Missing server certificate")
                val actual = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
                if (!MessageDigest.isEqual(expected, actual)) throw LanCertificateMismatch()
                leaf.checkValidity()
            }
        }
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        return client.newBuilder().sslSocketFactory(tls.socketFactory, trust)
            // The exact leaf fingerprint is the identity. The address may change with DHCP.
            .hostnameVerifier { hostname, _ -> hostname == pin.host }
            .build().also { lanClients[pin] = it }
    }

    private companion object {
        const val MAX_PIN_CACHE = 12
        const val MAX_ROUTE_CACHE = 24
    }
}
