package local.deskduo.app

import okhttp3.Call
import okhttp3.Callback
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/** A TLS error alone is insufficient proof: record whether application headers could have been sent. */
internal class PhonePreSendFailure(cause: IOException) : IOException(cause.message, cause)

internal class PhoneHttpAttempt(client: OkHttpClient, request: Request) {
    private val requestStarted = AtomicBoolean(false)
    val call: Call = client.newBuilder().eventListener(object : EventListener() {
        override fun requestHeadersStart(call: Call) { requestStarted.set(true) }
    }).build().newCall(request)

    fun execute(): Response = try { call.execute() } catch (failure: IOException) {
        if (!requestStarted.get() && !phonePinMismatch(failure)) throw PhonePreSendFailure(failure)
        throw failure
    }

    fun enqueue(onResponse: (Response) -> Unit, onFailure: (IOException) -> Unit) {
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                val wrapped = if (!requestStarted.get() && !phonePinMismatch(e)) PhonePreSendFailure(e) else e
                onFailure(wrapped)
            }

            override fun onResponse(call: Call, response: Response) {
                onResponse(response)
            }
        })
    }
}
