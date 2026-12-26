package local.deskduo.app

import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

internal fun newGatewayHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .connectTimeout(8, TimeUnit.SECONDS)
    .readTimeout(20, TimeUnit.SECONDS)
    .pingInterval(0, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .dispatcher(Dispatcher().apply {
        maxRequests = 64
        maxRequestsPerHost = 12
    })
    // Release idle pooled TLS connections within 15 seconds so 5G NAT / Tailscale roam half-open sockets expire quickly.
    .connectionPool(ConnectionPool(8, 15, TimeUnit.SECONDS))
    .build()

internal fun newGatewayReadClient(client: OkHttpClient): OkHttpClient = client.newBuilder()
    .retryOnConnectionFailure(true)
    .build()

internal fun isMagicDns(host: String): Boolean = host.endsWith(".ts.net")

internal fun isTailnetIp(host: String): Boolean {
    val octets = host.split('.').map { it.toIntOrNull() ?: -1 }
    return octets.size == 4 && octets[0] == 100 && octets[1] in 64..127 && octets.all { it in 0..255 }
}

// OkHttp's pool compares DNS policies when deciding whether to reuse a TLS connection.
internal data class TailnetDns(
    val host: String, val fallback: String?, val useFallback: Boolean,
    private val resolver: Dns = Dns.SYSTEM,
) : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        if (hostname != host) throw UnknownHostException()
        if (isTailnetIp(host)) return listOf(InetAddress.getByName(host))
        if (!useFallback) {
            // An established WSS session can outlive MagicDNS. Resolve each
            // new HTTPS connection without tearing down that working socket.
            val allowed = try {
                resolver.lookup(hostname).filter { isTailnetIp(it.hostAddress ?: "") }
            } catch (failure: UnknownHostException) {
                if (fallback == null) throw failure
                emptyList()
            }
            if (allowed.isNotEmpty()) return allowed
        }
        // This changes only the transport address. URL, SNI, certificate
        // pin and cookie scope are unchanged and nothing has been sent yet.
        if (fallback == null || !isTailnetIp(fallback)) throw UnknownHostException(hostname)
        return listOf(InetAddress.getByName(fallback))
    }
}

internal fun tailnetNetwork(client: OkHttpClient, session: GatewaySession, useFallback: Boolean = session.useFallback): OkHttpClient {
    val origin = (session.tailnetOrigin ?: session.origin).toHttpUrl()
    require(origin.isHttps && (isMagicDns(origin.host) || isTailnetIp(origin.host)))
    val fallback = session.fallbackIp?.takeIf(::isTailnetIp)
    // A cold cellular relay can spend several round trips in TCP and TLS setup.
    return client.newBuilder()
        .dns(TailnetDns(origin.host, fallback, useFallback))
        .connectTimeout(18, TimeUnit.SECONDS)
        .readTimeout(35, TimeUnit.SECONDS)
        .build()
}

internal fun gatewayRequest(session: GatewaySession, endpoint: String): Request.Builder =
    Request.Builder().url(gatewayEndpoint(session).newBuilder().addPathSegments(endpoint).build())
        .header("Cookie", session.cookie)

internal fun displayedGateway(session: GatewaySession): String =
    session.identityOrigin ?: if (session.useFallback && session.fallbackIp != null) {
        session.origin.toHttpUrl().newBuilder().host(session.fallbackIp).build().toString()
    } else session.origin
