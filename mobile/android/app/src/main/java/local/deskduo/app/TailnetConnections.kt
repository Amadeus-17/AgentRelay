package local.deskduo.app

import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

internal const val HTTP_POOL_IDLE_SECONDS = 45L
private val dropReason = Regex("[A-Za-z0-9_:-]{1,40}")

internal fun formatDropHeader(role: String, reason: String, uptimeMs: Long): String {
    require(role == "fg" || role == "bg")
    val safeReason = reason.takeIf { dropReason.matches(it) } ?: "unknown"
    return "$role;$safeReason;${(uptimeMs / 1000).coerceIn(0L, 9_999_999L)}s"
}

internal fun newGatewayHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .connectionPool(ConnectionPool(5, HTTP_POOL_IDLE_SECONDS, TimeUnit.SECONDS))
    .proxy(Proxy.NO_PROXY)
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(30, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .build()

internal fun newGatewayWebSocketClient(): OkHttpClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.SECONDS)
    .pingInterval(25, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .build()

internal fun isMagicDns(host: String): Boolean = host.endsWith(".ts.net")

internal fun isTailnetIp(host: String): Boolean {
    val octets = host.split('.').map { it.toIntOrNull() ?: -1 }
    return octets.size == 4 && octets[0] == 100 && octets[1] in 64..127 && octets.all { it in 0..255 }
}

internal fun isPublicIpv4(host: String): Boolean {
    val parts = host.split('.')
    if (parts.size != 4 || parts.any { !it.matches(Regex("0|[1-9][0-9]{0,2}")) || it.toInt() > 255 }) return false
    val (first, second, third) = parts.map { it.toInt() }
    return when (first) {
        0, 10, 127, in 224..255 -> false
        100 -> second !in 64..127
        169 -> second != 254
        172 -> second !in 16..31
        192 -> second != 168 && !(second == 0 && third in listOf(0, 2)) && !(second == 88 && third == 99)
        198 -> second !in 18..19 && !(second == 51 && third == 100)
        203 -> !(second == 0 && third == 113)
        else -> true
    }
}

internal fun isRelayDomain(host: String): Boolean {
    val domain = host.lowercase()
    val labels = domain.split('.')
    val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
    return domain.length <= 253 && labels.size >= 2 && labels.all { label.matches(it) } &&
        labels.last().matches(Regex("[a-z]{2,63}|xn--[a-z0-9-]+")) &&
        labels.last() !in setOf("localhost", "local", "internal", "test", "invalid", "example", "onion") &&
        domain != "ts.net" && !isMagicDns(domain) && !domain.endsWith(".home.arpa")
}

internal fun isCertPin(value: String?): Boolean = value != null && value.matches(Regex("^[0-9a-f]{64}$"))

private val pinnedClients = java.util.WeakHashMap<OkHttpClient, Triple<String, String, OkHttpClient>>()

@Synchronized
internal fun pinnedHttpsClient(client: OkHttpClient, expectedHost: String, sha256Hex: String): OkHttpClient {
    require(isCertPin(sha256Hex))
    pinnedClients[client]?.let { if (it.first == expectedHost && it.second == sha256Hex) return it.third }
    val expected = sha256Hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    val trust = object : X509TrustManager {
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
            throw CertificateException("Client certificates not supported")
        }
        override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
            val leaf = chain.firstOrNull() ?: throw CertificateException("Missing server certificate")
            leaf.checkValidity()
            val actual = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
            if (!MessageDigest.isEqual(expected, actual)) throw CertificateException("Relay certificate mismatch")
        }
    }
    val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
    return client.newBuilder().sslSocketFactory(tls.socketFactory, trust)
        .hostnameVerifier(HostnameVerifier { hostname, _ -> hostname.equals(expectedHost, ignoreCase = true) })
        .build().also { pinnedClients[client] = Triple(expectedHost, sha256Hex, it) }
}

internal fun tailnetNetwork(client: OkHttpClient, session: GatewaySession, useFallback: Boolean = session.useFallback): OkHttpClient {
    val origin = session.origin.toHttpUrl()
    if (origin.scheme == "https") {
        if (session.certSha256 != null) {
            require(isPublicIpv4(origin.host) || isRelayDomain(origin.host))
            return pinnedHttpsClient(client, origin.host, session.certSha256)
        }
        require(isRelayDomain(origin.host))
        return client
    }
    require(origin.scheme == "http" && isMagicDns(origin.host))
    val fallback = session.fallbackIp?.takeIf(::isTailnetIp)
    return client.newBuilder().dns(object : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            if (hostname != origin.host) throw UnknownHostException()
            if (!useFallback) {
                val allowed = Dns.SYSTEM.lookup(hostname).filter { isTailnetIp(it.hostAddress ?: "") }
                if (allowed.isNotEmpty()) return allowed
            }
            if (fallback == null || !useFallback) throw UnknownHostException()
            return listOf(InetAddress.getByName(fallback))
        }
    }).build()
}

internal fun gatewayRequest(session: GatewaySession, endpoint: String): Request.Builder =
    Request.Builder().url(session.origin.toHttpUrl().newBuilder().addPathSegments(endpoint).build())
        .header("Cookie", session.cookie)

internal fun displayedGateway(session: GatewaySession): String =
    if (session.useFallback && session.fallbackIp != null) {
        session.origin.toHttpUrl().newBuilder().host(session.fallbackIp).build().toString()
    } else session.origin
