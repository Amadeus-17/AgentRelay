package local.deskduo.app

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

private val sha256 = Regex("[0-9a-f]{64}")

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

internal fun readPhoneRoutes(payload: JSONObject, saved: GatewaySession? = null, name: String = ""): GatewaySession {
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
    val pin = payload.optString("fingerprint")
    if (!sha256.matches(pin)) throw PairingUpgradeRequired()
    // Network discovery may update addresses, never the identity established by a scanned QR.
    require(saved?.fingerprint == null || saved.fingerprint == pin) { "Certificate identity changed; scan a new QR" }
    val origin = saved?.origin ?: tailnet ?: lan.firstOrNull() ?: error("Missing phone address")
    val identity = saved?.let(::displayedGateway) ?: primary?.toString() ?: origin
    val previousTailnet = saved?.tailnetOrigin
    return (saved ?: GatewaySession(name, origin, "", 0)).copy(
        identityOrigin = identity,
        tailnetOrigin = tailnet ?: saved?.tailnetOrigin,
        fallbackIp = if (tailnet != null) numeric?.host else saved?.fallbackIp,
        useFallback = if (tailnet != null && (tailnet != previousTailnet || numeric == null)) {
            isTailnetIp(primary.host)
        } else saved?.useFallback ?: false,
        lanUrls = lan,
        fingerprint = pin,
    )
}

internal fun gatewayEndpoint(session: GatewaySession): HttpUrl {
    requireSecurePhoneSession(session)
    return (session.lanRoute ?: session.tailnetOrigin ?: session.origin).toHttpUrl()
}

internal fun phoneCandidates(session: GatewaySession): List<GatewaySession> {
    requireSecurePhoneSession(session)
    val lan = (listOfNotNull(session.lanRoute) + session.lanUrls).distinct().map { session.copy(lanRoute = it) }
    val tailnet = session.copy(lanRoute = null)
    val address = gatewayEndpoint(tailnet)
    val tails = when {
        isPrivateIp(address.host) -> emptyList()
        isTailnetIp(address.host) -> listOf(tailnet.copy(useFallback = true))
        !isMagicDns(address.host) -> throw IllegalArgumentException("Invalid Tailnet host")
        session.fallbackIp == null -> listOf(tailnet.copy(useFallback = false))
        else -> listOf(tailnet.copy(useFallback = true), tailnet.copy(useFallback = false))
    }
    return lan + tails
}

internal class LanCertificateMismatch : CertificateException("AgentRelay certificate fingerprint changed")

internal class PhoneNetwork(private val client: OkHttpClient) {
    private data class Pin(val host: String, val fingerprint: String)
    private data class RouteKey(
        val host: String,
        val fingerprint: String,
        val isLan: Boolean,
        val fallbackIp: String?,
        val useFallback: Boolean,
        val readOnly: Boolean,
        val probe: Boolean,
        val budgetMs: Long?,
    )

    private val lanClients = linkedMapOf<Pin, OkHttpClient>()
    private val routeClients = linkedMapOf<RouteKey, OkHttpClient>()

    @Synchronized fun forRoute(
        session: GatewaySession,
        probe: Boolean = false,
        budgetMs: Long? = null,
        readOnly: Boolean = false,
    ): OkHttpClient {
        val origin = gatewayEndpoint(session)
        val fingerprint = session.fingerprint
        require(origin.isHttps && fingerprint != null && sha256.matches(fingerprint))
        val isLan = session.lanRoute != null
        if (isLan) require(isPrivateIp(origin.host))
        val fallback = if (isLan) null else session.fallbackIp?.takeIf(::isTailnetIp)
        val useFallback = if (isLan) false else session.useFallback
        val effectiveBudget = if (probe) (budgetMs ?: if (isLan) 1500L else 40_000L) else null
        val key = RouteKey(origin.host, fingerprint, isLan, fallback, useFallback, readOnly, probe, effectiveBudget)
        routeClients.remove(key)?.let { cached ->
            routeClients[key] = cached
            return cached
        }
        val tls = pinned(Pin(origin.host, fingerprint))
        val base = if (isLan) tls else tailnetNetwork(tls, session)
        val needsRetry = readOnly && !base.retryOnConnectionFailure
        val built = if (!isLan && !needsRetry && effectiveBudget == null) {
            base
        } else {
            base.newBuilder().apply {
                if (isLan) connectTimeout(1500, TimeUnit.MILLISECONDS)
                if (needsRetry) retryOnConnectionFailure(true)
                if (effectiveBudget != null) callTimeout(effectiveBudget, TimeUnit.MILLISECONDS)
            }.build()
        }
        if (routeClients.size >= MAX_ROUTE_CACHE) routeClients.remove(routeClients.keys.first())
        routeClients[key] = built
        return built
    }

    @Synchronized fun close() {
        client.connectionPool.evictAll()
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
