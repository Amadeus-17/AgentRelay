package local.deskduo.app

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.*
import org.junit.Test
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class PhoneRequestRecoveryTest {
    @Test fun anInterruptedHttpReadLeavesTheLiveSocketAbleToSend() {
        MockWebServer().use { server ->
            val received = CountDownLatch(1)
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (text == "account/rateLimits/read") received.countDown()
                }
            }))
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setBody("recovered"))
            server.start()
            val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).retryOnConnectionFailure(false).build()
            val url = server.url("/read").newBuilder().host("127.0.0.1").build()
            val opened = CountDownLatch(1)
            val socket = client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) { opened.countDown() }
            })
            try {
                assertTrue(opened.await(3, TimeUnit.SECONDS))
                fun read() = client.newCall(Request.Builder().url(url).build()).execute().use { it.body!!.string() }
                val result = recoverPhoneRequest(true, ::read) {
                    assertEquals(url, recoverPhoneRoute(url, reuse = true,
                        reconnect = { error("Healthy WebSocket must not be replaced") }, onFailure = { throw it }))
                    read()
                }
                assertEquals("recovered", result)
                assertTrue(socket.send("account/rateLimits/read"))
                assertTrue(received.await(3, TimeUnit.SECONDS))
            } finally { socket.cancel() }
        }
    }

    @Test fun aFailedOfflineRouteProbeNotifiesAndALaterProbeCanRecover() {
        val failures = mutableListOf<Exception>()
        val refused = ConnectException()
        assertNull(recoverPhoneRoute("saved", reuse = false,
            reconnect = { throw refused }, onFailure = { failures.add(it) }))
        assertEquals(listOf(refused), failures)
        assertEquals("reconnected", recoverPhoneRoute("saved", reuse = false,
            reconnect = { "reconnected" }, onFailure = { failures.add(it) }))
        assertEquals(1, failures.size)
    }

    @Test fun aCertificateMismatchNeverRetriesTheRequest() {
        val mismatch = IOException(LanCertificateMismatch())
        var recoveries = 0
        for (readOnly in listOf(true, false)) {
            val failure = assertThrows(IOException::class.java) {
                recoverPhoneRequest(readOnly, { throw mismatch }) { recoveries++ }
            }
            assertSame(mismatch, failure)
        }
        assertEquals(0, recoveries)
    }

    @Test fun aCertificateMismatchDuringRouteRecoveryKeepsItsCause() {
        val mismatch = IllegalStateException(IOException(LanCertificateMismatch()))
        val result = CompletableFuture<String?>()
        val failure = assertThrows(IllegalStateException::class.java) {
            recoverPhoneRoute("saved", reuse = false, reconnect = { throw mismatch }, onFailure = {})
        }
        result.completeExceptionally(failure)
        val observed = assertThrows(IOException::class.java) {
            retryRecoveredPhoneRequest(result, ConnectException(), { true }) { error("Must not retry a rejected route") }
        }
        assertTrue(phonePinMismatch(observed))
        assertSame(mismatch, observed.cause)
    }

    @Test fun aChangedPairingInvalidatesAnOutstandingRecovery() {
        val result = CompletableFuture<String?>()
        val originalFailure = ConnectException()
        val initialGeneration = 10
        val currentGeneration = initialGeneration + 1
        result.complete("new pairing route")
        val observed = assertThrows(IOException::class.java) {
            retryRecoveredPhoneRequest(result, originalFailure, { currentGeneration == initialGeneration }) {
                error("The old request must not use the new pairing")
            }
        }
        assertSame(originalFailure, observed)
    }

    @Test fun lostWriteResponseDoesNotRecoverOrSendAgain() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setBody("must not execute"))
            server.start()
            val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).retryOnConnectionFailure(false).build()
            val url = server.url("/api/providers/claude/conversations/test/send").newBuilder().host("127.0.0.1").build()
            val request = Request.Builder().url(url)
                .post("message".toRequestBody()).build()
            var recoveries = 0
            fun send() = PhoneHttpAttempt(client, request).execute().use { it.body!!.string() }
            assertThrows(IOException::class.java) {
                recoverPhoneRequest(false, ::send) { recoveries++; send() }
            }
            assertEquals("message", server.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8())
            assertEquals(1, server.requestCount)
            assertEquals(0, recoveries)
        }
    }

    @Test fun rejectedTlsHandshakeIsKnownBeforeSend() {
        val certificate = okhttp3.tls.HeldCertificate.Builder().commonName("untrusted").build()
        val tls = okhttp3.tls.HandshakeCertificates.Builder().heldCertificate(certificate).build()
        MockWebServer().use { server ->
            server.useHttps(tls.sslSocketFactory(), false)
            server.start()
            val client = newGatewayHttpClient()
            val request = Request.Builder().url(server.url("/send")).post("must not arrive".toRequestBody()).build()
            val failure = assertThrows(PhonePreSendFailure::class.java) { PhoneHttpAttempt(client, request).execute().close() }
            assertTrue(phoneRequestDefinitelyNotSent(failure))
            assertEquals(0, server.requestCount)
        }
    }

    @Test fun interruptedReadMayRecoverOnce() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setBody("recovered"))
            server.start()
            val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).retryOnConnectionFailure(false).build()
            val url = server.url("/api/providers/claude/conversations").newBuilder().host("127.0.0.1").build()
            val request = Request.Builder().url(url).build()
            var recoveries = 0
            fun read() = client.newCall(request).execute().use { it.body!!.string() }
            assertEquals("recovered", recoverPhoneRequest(true, ::read) { recoveries++; read() })
            assertEquals(2, server.requestCount)
            assertEquals(1, recoveries)
        }
    }

    @Test fun onlyKnownPreSendFailuresAllowWriteRecovery() {
        for (failure in listOf(UnknownHostException(), ConnectException(), NoRouteToHostException(), PhonePreSendFailure(javax.net.ssl.SSLHandshakeException("bad certificate")))) {
            assertTrue(phoneRequestDefinitelyNotSent(failure))
            assertEquals("recovered", recoverPhoneRequest(false, { throw failure }) { "recovered" })
        }
        for (failure in listOf(IOException(), EOFException(), SocketTimeoutException(), InterruptedIOException(), javax.net.ssl.SSLHandshakeException("after headers"))) {
            assertFalse(phoneRequestDefinitelyNotSent(failure))
            var recovered = false
            assertSame(failure, assertThrows(IOException::class.java) {
                recoverPhoneRequest(false, { throw failure }) { recovered = true }
            })
            assertFalse(recovered)
        }
    }
}
