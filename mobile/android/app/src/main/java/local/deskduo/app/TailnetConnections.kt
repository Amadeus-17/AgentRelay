package local.deskduo.app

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
    .readTimeout(10, TimeUnit.SECONDS)
    .pingInterval(15, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .build()

internal fun isMagicDns(host: String): Boolean = host.endsWith(".ts.net")

internal fun isTailnetIp(host: String): Boolean {
    val octets = host.split('.').map { it.toIntOrNull() ?: -1 }
    return octets.size == 4 && octets[0] == 100 && octets[1] in 64..127 && octets.all { it in 0..255 }
}

internal fun tailnetNetwork(client: OkHttpClient, session: GatewaySession, useFallback: Boolean = session.useFallback): OkHttpClient {
    val origin = session.origin.toHttpUrl()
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
