package local.deskduo.app

import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy

/** Publish TLS failures before the failing execute() unwinds on its probe worker. */
internal fun PhoneRouteProbe.newCall(client: OkHttpClient, request: Request): Call {
    val probe = this
    val listener = object : EventListener() {
        override fun connectFailed(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy,
            protocol: Protocol?, ioe: IOException) {
            probe.reportPinFailure(ioe)
        }

        override fun callFailed(call: Call, ioe: IOException) {
            probe.reportPinFailure(ioe)
        }
    }
    return client.newBuilder().eventListener(listener).build().newCall(request).also { call ->
        onCancel(call::cancel)
    }
}
