package local.deskduo.app

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.net.ConnectException
import java.net.Proxy
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

class GatewayConnectionEngineTest {
    @Test fun lateReplyAfterSlowSyncCannotAcknowledgeItsReplacement() {
        val gate = SyncWatchGate()
        assertTrue(gate.send(false) { true })
        assertTrue(gate.send(false) { true })
        assertTrue(gate.holdJournal())
        assertTrue(gate.backgroundReply())
        assertFalse(gate.holdJournal())
        assertFalse(gate.backgroundReply())
    }

    @Test fun rapidPauseParksOnlyAnOutstandingSyncAndDoesNotConsumeTheNewReply() {
        val gate = SyncWatchGate()
        gate.parkPendingSync()
        assertFalse(gate.needsForegroundSync)
        assertTrue(gate.send(false) { true })
        gate.parkPendingSync()
        assertTrue(gate.needsForegroundSync)
        assertTrue(gate.send(false) { true })
        assertTrue(gate.holdJournal())
        assertTrue(gate.backgroundReply())
        assertFalse(gate.holdJournal())
        assertFalse(gate.backgroundReply())
    }

    private val pin = "a".repeat(64)

    @Test fun syncWatchGateHoldsJournalUntilForegroundSyncAndPassesOnlyKnownReceipts() {
        val gate = SyncWatchGate()
        gate.sent(JSONObject("""{"type":"server.request.respond","requestId":12}"""))
        gate.sent(JSONObject("""{"type":"rpc","id":"own"}"""))
        gate.park()
        assertTrue(gate.holdJournal())
        assertFalse(gate.consumeReceipt(JSONObject("""{"type":"event","sequence":99}""")))
        assertFalse(gate.consumeReceipt(JSONObject("""{"type":"server.request.resolved","requestId":13}""")))
        assertTrue(gate.consumeReceipt(JSONObject("""{"type":"server.request.failed","requestId":12}""")))
        assertTrue(gate.consumeReceipt(JSONObject("""{"type":"rpc.result","id":"own"}""")))
        assertTrue(gate.send(true) { true })
        assertFalse(gate.send(false) { false })
        assertTrue(gate.needsForegroundSync)
        gate.clear()
        assertTrue(gate.holdJournal())
        assertTrue(gate.send(true) { true })
        assertTrue(gate.send(false) { true })
        assertFalse(gate.needsForegroundSync)
        assertTrue(gate.holdJournal())
        assertTrue(gate.backgroundReply())
        assertFalse(gate.holdJournal()) // foreground replay arrives before its sync.ready
        assertFalse(gate.backgroundReply())
    }

    @Test fun syncWatchGateRepliesFollowSendOrderIncludingFailedSends() {
        val gate = SyncWatchGate()
        assertTrue(gate.send(false) { true })
        assertFalse(gate.send(true) { false })
        assertTrue(gate.send(true) { true })
        assertFalse(gate.backgroundReply())
        assertTrue(gate.backgroundReply())
        assertFalse(gate.backgroundReply())
        assertTrue(gate.send(true) { true })
        gate.clear()
        assertFalse(gate.backgroundReply())
    }

    @Test fun syncWatchGateUnsolicitedFrameTooLargeSyncReadyDoesNotPopBackgroundRequests() {
        val gate = SyncWatchGate()
        assertTrue(gate.send(true) { true })
        assertTrue(gate.send(false) { true })
        assertTrue(gate.holdJournal())

        // Server emits FRAME_TOO_LARGE followed by an unsolicited sync.ready.
        gate.expectUnsolicitedSyncReady()
        assertFalse(gate.backgroundReply())
        // The queued background sync.resume must still be at the head of the queue!
        assertTrue(gate.holdJournal())
        assertTrue(gate.backgroundReply())
        assertFalse(gate.holdJournal())
        assertFalse(gate.backgroundReply())

        // Clearing a closed transport also clears pending unsolicited expectations.
        gate.expectUnsolicitedSyncReady()
        gate.clear()
        assertTrue(gate.send(true) { true })
        assertTrue(gate.backgroundReply())
    }

    @Test fun syncWatchGateSynchronizesReceiptsAndPairingResetUnderConcurrency() {
        val gate = SyncWatchGate()
        val failure = AtomicReference<Throwable?>()
        val pool = Executors.newFixedThreadPool(4)
        try {
            val done = CountDownLatch(4)
            repeat(4) { worker ->
                pool.execute {
                    try {
                        for (index in 0 until 500) {
                            val id = "w$worker-$index"
                            gate.sent(JSONObject("""{"type":"rpc","id":"$id"}"""))
                            gate.consumeReceipt(JSONObject("""{"type":"rpc.result","id":"$id"}"""))
                            if (index % 50 == 0) {
                                gate.park()
                                gate.expectUnsolicitedSyncReady()
                                gate.backgroundReply()
                                gate.needsForegroundSync
                                gate.clear()
                                gate.resetPairing()
                            }
                        }
                    } catch (error: Throwable) {
                        failure.compareAndSet(null, error)
                    } finally {
                        done.countDown()
                    }
                }
            }
            assertTrue(done.await(10, TimeUnit.SECONDS))
            assertNull(failure.get())
            gate.resetPairing()
            assertFalse(gate.needsForegroundSync)
            assertFalse(gate.holdJournal())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun asyncPreSendFailureRetriesWriteSafely() {
        val certificate = HeldCertificate.Builder().commonName("untrusted").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val client = newGatewayHttpClient()
        try {
            MockWebServer().use { badServer ->
                MockWebServer().use { goodServer ->
                    badServer.useHttps(tls.sslSocketFactory(), false)
                    badServer.start()
                    goodServer.enqueue(MockResponse().setBody("delivered"))
                    goodServer.start()

                    val badUrl = badServer.url("/send")
                    val goodUrl = goodServer.url("/send").newBuilder().host("127.0.0.1").build()
                    val result = CompletableFuture<String>()
                    val recoveries = AtomicInteger(0)

                    fun enqueueAttempt(url: okhttp3.HttpUrl, ok: (String) -> Unit, fail: (Throwable) -> Unit) {
                        val req = Request.Builder().url(url).post("payload".toRequestBody()).build()
                        PhoneHttpAttempt(client, req).enqueue(
                            onResponse = { response ->
                                try {
                                    ok(response.use { it.body!!.string() })
                                } catch (e: Throwable) {
                                    fail(e)
                                }
                            },
                            onFailure = fail,
                        )
                    }

                    recoverPhoneRequestAsync(
                        readOnly = false,
                        scheduler = scheduler,
                        pairingStillCurrent = { true },
                        initialAttempt = { ok, fail -> enqueueAttempt(badUrl, ok, fail) },
                        recoverRoute = {
                            recoveries.incrementAndGet()
                            CompletableFuture.completedFuture(goodUrl)
                        },
                        retryAttempt = { route, ok, fail -> enqueueAttempt(route, ok, fail) },
                        onResult = result::complete,
                        onFailure = result::completeExceptionally,
                    )

                    assertEquals("delivered", result.get(5, TimeUnit.SECONDS))
                    assertEquals(1, recoveries.get())
                    assertEquals(0, badServer.requestCount)
                    assertEquals(1, goodServer.requestCount)
                    assertEquals("payload", goodServer.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8())
                }
            }
        } finally {
            scheduler.shutdownNow()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }

    @Test fun asyncPostHeaderFailureDoesNotRetryWrite() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).retryOnConnectionFailure(false).build()
        try {
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
                server.enqueue(MockResponse().setBody("must not execute"))
                server.start()

                val url = server.url("/api/providers/claude/conversations/test/send").newBuilder().host("127.0.0.1").build()
                val req = Request.Builder().url(url).post("once-only".toRequestBody()).build()
                val recoveries = AtomicInteger(0)
                val failed = CompletableFuture<Throwable>()

                recoverPhoneRequestAsync(
                    readOnly = false,
                    scheduler = scheduler,
                    pairingStillCurrent = { true },
                    initialAttempt = { ok, fail ->
                        PhoneHttpAttempt(client, req).enqueue(
                            onResponse = { response ->
                                try { ok(response.use { it.body!!.string() }) } catch (e: Throwable) { fail(e) }
                            },
                            onFailure = fail,
                        )
                    },
                    recoverRoute = {
                        recoveries.incrementAndGet()
                        CompletableFuture.completedFuture(url)
                    },
                    retryAttempt = { _, _, _ -> error("Write must never retry after request headers started") },
                    onResult = { failed.completeExceptionally(AssertionError("Expected failure, got $it")) },
                    onFailure = failed::complete,
                )

                val observed = failed.get(5, TimeUnit.SECONDS)
                assertTrue(observed is IOException)
                assertFalse(phoneRequestDefinitelyNotSent(observed as IOException))
                assertEquals(0, recoveries.get())
                assertEquals(1, server.requestCount)
                assertEquals("once-only", server.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8())
            }
        } finally {
            scheduler.shutdownNow()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }

    @Test fun asyncRecoverNeverRetriesOnCertificateMismatchAndPropagatesRecoveryPinError() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        try {
            val mismatch = IOException(LanCertificateMismatch())
            val recoveries = AtomicInteger(0)
            for (readOnly in listOf(true, false)) {
                val failed = CompletableFuture<Throwable>()
                recoverPhoneRequestAsync<String, String>(
                    readOnly = readOnly,
                    scheduler = scheduler,
                    pairingStillCurrent = { true },
                    initialAttempt = { _, fail -> fail(mismatch) },
                    recoverRoute = {
                        recoveries.incrementAndGet()
                        CompletableFuture.completedFuture("route")
                    },
                    retryAttempt = { _, _, _ -> error("Must not retry on pin mismatch") },
                    onResult = { failed.completeExceptionally(AssertionError("Expected failure")) },
                    onFailure = failed::complete,
                )
                assertSame(mismatch, failed.get(3, TimeUnit.SECONDS))
            }
            assertEquals(0, recoveries.get())

            // Recovery itself throwing LanCertificateMismatch propagates pin cause instead of original IO error.
            val recoveryPin = IllegalStateException(IOException(LanCertificateMismatch()))
            val failedRecovery = CompletableFuture<String?>().apply { completeExceptionally(recoveryPin) }
            val propagated = CompletableFuture<Throwable>()
            recoverPhoneRequestAsync<String, String>(
                readOnly = true,
                scheduler = scheduler,
                pairingStillCurrent = { true },
                initialAttempt = { _, fail -> fail(ConnectException("initial")) },
                recoverRoute = { failedRecovery },
                retryAttempt = { _, _, _ -> error("Must not retry rejected pin route") },
                onResult = { propagated.completeExceptionally(AssertionError("Expected pin error")) },
                onFailure = propagated::complete,
            )
            val observed = propagated.get(3, TimeUnit.SECONDS)
            assertTrue(observed is IOException)
            assertTrue(phonePinMismatch(observed))
            assertSame(recoveryPin, observed.cause)
        } finally {
            scheduler.shutdownNow()
        }
    }

    @Test fun asyncRecoverInvalidatesPendingRecoveryWhenPairingChanges() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        try {
            val generation = AtomicInteger(1)
            val pendingRoute = CompletableFuture<String?>()
            val originalFailure = ConnectException("old route down")
            val observed = CompletableFuture<Throwable>()

            recoverPhoneRequestAsync<String, String>(
                readOnly = true,
                scheduler = scheduler,
                pairingStillCurrent = { generation.get() == 1 },
                initialAttempt = { _, fail -> fail(originalFailure) },
                recoverRoute = { pendingRoute },
                retryAttempt = { _, _, _ -> error("Stale pairing must never execute retry") },
                onResult = { observed.completeExceptionally(AssertionError("Expected failure")) },
                onFailure = observed::complete,
            )

            // Re-pair happens before recovery resolves.
            generation.set(2)
            pendingRoute.complete("new-pairing-route")
            assertSame(originalFailure, observed.get(3, TimeUnit.SECONDS))
        } finally {
            scheduler.shutdownNow()
        }
    }

    @Test fun asyncRecoverTimesOutNonBlockinglyWhenRecoveryStalls() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        try {
            val stalled = CompletableFuture<String?>()
            val originalFailure = ConnectException("down")
            val observed = CompletableFuture<Throwable>()

            recoverPhoneRequestAsync<String, String>(
                readOnly = true,
                scheduler = scheduler,
                pairingStillCurrent = { true },
                initialAttempt = { _, fail -> fail(originalFailure) },
                recoverRoute = { stalled },
                retryAttempt = { _, _, _ -> error("Timed-out recovery must not retry") },
                onResult = { observed.completeExceptionally(AssertionError("Expected timeout")) },
                onFailure = observed::complete,
                timeoutMs = 80L,
            )

            assertSame(originalFailure, observed.get(3, TimeUnit.SECONDS))
            // Late completion after timeout must be ignored without throwing or retrying.
            stalled.complete("late-route")
        } finally {
            scheduler.shutdownNow()
        }
    }

    @Test fun recoveryCoalescerDeduplicatesSlowConcurrentProbesAndAppliesPostCompletionCooldown() {
        val now = AtomicLong(10_000L)
        val coalescer = RecoveryCoalescer<String>(cooldownMs = 1_500L) { now.get() }
        val recoveryStarts = AtomicInteger(0)
        val completionHook = AtomicReference<((String?, Throwable?) -> Unit)?>(null)

        // First failure at t=10_000 launches the single recovery probe.
        val first = coalescer.request("old-route", shouldReuseWithoutRecovery = { false }) { done ->
            recoveryStarts.incrementAndGet()
            completionHook.set(done)
        }
        assertEquals(1, recoveryStarts.get())
        assertFalse(first.isDone)

        // Concurrent failures arrive at t=10_100 and t=12_000 (>1500ms while probe is STILL running!).
        // Both must coalesce onto the exact same in-flight future without launching a 2nd probe.
        now.set(10_100L)
        val second = coalescer.request("old-route", shouldReuseWithoutRecovery = { false }) { _ ->
            error("Must coalesce while recovery is in flight")
        }
        now.set(12_000L)
        val third = coalescer.request("old-route", shouldReuseWithoutRecovery = { false }) { _ ->
            error("Must not stampede even after >1500ms while recovery is still in flight")
        }
        assertSame(first, second)
        assertSame(first, third)
        assertEquals(1, recoveryStarts.get())

        // Probe completes at t=12_500 -> lastCompletedAt is recorded AFTER completion!
        now.set(12_500L)
        completionHook.get()!!.invoke("new-route", null)
        assertEquals("new-route", first.get(1, TimeUnit.SECONDS))
        assertEquals("new-route", second.get(1, TimeUnit.SECONDS))
        assertEquals("new-route", third.get(1, TimeUnit.SECONDS))

        // Another failure at t=13_500 (1000ms after completion < 1500ms cooldown) reuses current route with 0 probes.
        now.set(13_500L)
        val withinCooldown = coalescer.request("new-route", shouldReuseWithoutRecovery = { false }) { _ ->
            error("Post-completion cooldown must prevent sequential stampede")
        }
        assertEquals("new-route", withinCooldown.get(1, TimeUnit.SECONDS))
        assertEquals(1, recoveryStarts.get())

        // After cooldown expires at t=14_000, a new failure with offline socket may start recovery #2.
        now.set(14_000L)
        val afterCooldown = coalescer.request("new-route", shouldReuseWithoutRecovery = { false }) { done ->
            recoveryStarts.incrementAndGet()
            done("route-3", null)
        }
        assertEquals("route-3", afterCooldown.get(1, TimeUnit.SECONDS))
        assertEquals(2, recoveryStarts.get())
    }

    @Test fun recoveryCoalescerPropagatesPinMismatchToAllWaitingCallers() {
        val now = AtomicLong(1_000L)
        val coalescer = RecoveryCoalescer<String>(cooldownMs = 1_500L) { now.get() }
        val pinError = IOException(LanCertificateMismatch())
        val hook = AtomicReference<((String?, Throwable?) -> Unit)?>(null)

        val f1 = coalescer.request("old", shouldReuseWithoutRecovery = { false }) { hook.set(it) }
        val f2 = coalescer.request("old", shouldReuseWithoutRecovery = { false }) { error("Should coalesce") }
        assertSame(f1, f2)
        hook.get()!!.invoke(null, pinError)

        for (future in listOf(f1, f2)) {
            val thrown = assertThrows(java.util.concurrent.ExecutionException::class.java) {
                future.get(1, TimeUnit.SECONDS)
            }
            assertSame(pinError, thrown.cause)
            assertTrue(phonePinMismatch(thrown.cause!!))
        }
    }

    @Test fun phoneNetworkCachesDerivedClientsAndSharesRootPoolAndDispatcher() {
        val root = newGatewayHttpClient()
        val network = PhoneNetwork(root)
        try {
            val paired = readPhoneRoutes(
                JSONObject(
                    """{"urls":["https://fixture.ts.net:4546","https://100.64.0.9:4546"],"lanUrls":["https://192.168.1.9:4547"],"fingerprint":"$pin"}""",
                ),
            )
            val lanRoute = paired.copy(lanRoute = "https://192.168.1.9:4547/")
            val tailnetRoute = paired.copy(lanRoute = null, useFallback = true)

            val writeLan1 = network.forRoute(lanRoute, readOnly = false)
            val writeLan2 = network.forRoute(lanRoute, readOnly = false)
            val readLan1 = network.forRoute(lanRoute, readOnly = true)
            val readLan2 = network.forRoute(lanRoute, readOnly = true)
            val probeLan = network.forRoute(lanRoute, probe = true)
            val readTailnet = network.forRoute(tailnetRoute, readOnly = true)
            val writeTailnet = network.forRoute(tailnetRoute, readOnly = false)

            // Identical route tuples return the exact cached client instance (zero rebuild allocation).
            assertSame(writeLan1, writeLan2)
            assertSame(readLan1, readLan2)
            assertNotSame(writeLan1, readLan1)
            assertNotSame(writeLan1, probeLan)

            // Retry policy is strictly enforced per readOnly flag.
            assertFalse(writeLan1.retryOnConnectionFailure)
            assertTrue(readLan1.retryOnConnectionFailure)
            assertFalse(writeTailnet.retryOnConnectionFailure)
            assertTrue(readTailnet.retryOnConnectionFailure)
            assertEquals(1500, probeLan.callTimeoutMillis)

            // Every derived client shares the ONE root ConnectionPool and Dispatcher.
            for (derived in listOf(writeLan1, readLan1, probeLan, readTailnet, writeTailnet)) {
                assertSame(root.connectionPool, derived.connectionPool)
                assertSame(root.dispatcher, derived.dispatcher)
            }
        } finally {
            network.close()
            root.dispatcher.executorService.shutdownNow()
        }
    }

    @Test fun antigravityOperationChangedPassesWhileBackgroundedAndHeldWithoutAdvancingCursorOrDroppingSync() {
        val gate = SyncWatchGate()
        assertFalse(gate.needsForegroundSync)
        assertFalse(gate.holdJournal())

        // Ordinary streaming frames in background park the gate and are dropped.
        val conversationFrame = JSONObject(
            """{"type":"event","provider":"antigravity","method":"provider/antigravity/conversation/changed","params":{"conversationId":"ag-1"},"epoch":"e1","sequence":9}""",
        )
        assertEquals(
            GatedFrameDisposition.DROP,
            routeGatedSocketFrame(gate, conversationFrame, uiForeground = false),
        )
        assertTrue(gate.needsForegroundSync)
        assertTrue(gate.holdJournal())

        // First non-terminal Antigravity operation receipt in background is forwarded without cursor fields,
        // while parked background handler still observes epoch/sequence before stripping.
        val gateFromFreshPause = SyncWatchGate()
        var parkedEpoch = ""
        var parkedSeq = -1L
        val acceptedOp = JSONObject(
            """{"type":"event","provider":"antigravity","method":"provider/antigravity/operation/changed","params":{"provider":"antigravity","opId":"op-1","status":"accepted"},"epoch":"e1","sequence":10}""",
        )
        assertEquals(
            GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
            routeGatedSocketFrame(gateFromFreshPause, acceptedOp, uiForeground = false) { parked ->
                parkedEpoch = parked.optString("epoch")
                parkedSeq = parked.optLong("sequence")
            },
        )
        assertEquals("e1", parkedEpoch)
        assertEquals(10L, parkedSeq)
        assertTrue(gateFromFreshPause.needsForegroundSync)
        assertTrue(gateFromFreshPause.holdJournal())
        val strippedAccepted = JSONObject(stripJournalCursor(acceptedOp))
        assertFalse(strippedAccepted.has("epoch"))
        assertFalse(strippedAccepted.has("sequence"))
        assertEquals("provider/antigravity/operation/changed", strippedAccepted.getString("method"))
        assertEquals("accepted", strippedAccepted.getJSONObject("params").getString("status"))

        // Subsequent terminal "applied" receipt for the SAME opId while still backgrounded also passes through.
        val appliedOp = JSONObject(
            """{"type":"event","provider":"antigravity","method":"provider/antigravity/operation/changed","params":{"provider":"antigravity","opId":"op-1","status":"applied"},"epoch":"e1","sequence":11}""",
        )
        assertEquals(
            GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
            routeGatedSocketFrame(gateFromFreshPause, appliedOp, uiForeground = false),
        )
        val strippedApplied = JSONObject(stripJournalCursor(appliedOp))
        assertFalse(strippedApplied.has("epoch"))
        assertFalse(strippedApplied.has("sequence"))
        assertEquals("applied", strippedApplied.getJSONObject("params").getString("status"))
        assertTrue(gateFromFreshPause.needsForegroundSync)

        // Upon returning to foreground BEFORE sync.resume completes (holdJournal() == true),
        // ordinary journal events stay held while operation/changed receipts still pass without cursor.
        val heldCodexDelta = JSONObject("""{"type":"event","method":"item/agentMessage/delta","epoch":"e1","sequence":12}""")
        assertEquals(
            GatedFrameDisposition.DROP,
            routeGatedSocketFrame(gateFromFreshPause, heldCodexDelta, uiForeground = true),
        )
        val heldOpReceipt = JSONObject(
            """{"type":"event","provider":"antigravity","method":"provider/antigravity/operation/changed","params":{"provider":"antigravity","opId":"op-2","status":"applied"},"epoch":"e1","sequence":13}""",
        )
        assertEquals(
            GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
            routeGatedSocketFrame(gateFromFreshPause, heldOpReceipt, uiForeground = true),
        )
        assertTrue(gateFromFreshPause.needsForegroundSync)

        // Once foreground sync.resume is sent, journal hold clears and live frames forward in full.
        assertTrue(gateFromFreshPause.send(false) { true })
        assertFalse(gateFromFreshPause.needsForegroundSync)
        assertFalse(gateFromFreshPause.holdJournal())
        val liveOp = JSONObject(
            """{"type":"event","provider":"antigravity","method":"provider/antigravity/operation/changed","params":{"provider":"antigravity","opId":"op-3","status":"applied"},"epoch":"e1","sequence":14}""",
        )
        assertEquals(
            GatedFrameDisposition.FORWARD_FULL,
            routeGatedSocketFrame(gateFromFreshPause, liveOp, uiForeground = true),
        )
        assertFalse(gateFromFreshPause.backgroundReply())
    }

    @Test fun syncWatchGateForwardsAllThreeProviderOperationReceiptsWhileParkedAndDropsConversationChanges() {
        val receiptMethods = listOf(
            SyncWatchGate.ANTIGRAVITY_OPERATION_CHANGED,
            SyncWatchGate.ANTIGRAVITY_CONTROL_OPERATION_CHANGED,
            SyncWatchGate.CLAUDE_OPERATION_CHANGED,
        )
        val nonReceiptMethods = listOf(
            "provider/antigravity/conversation/changed",
            "provider/claude/conversation/changed",
            "item/agentMessage/delta",
        )

        val gate = SyncWatchGate()
        gate.park()
        assertTrue(gate.holdJournal())

        for ((index, method) in receiptMethods.withIndex()) {
            val provider = if (method.startsWith("provider/claude/")) "claude" else "antigravity"
            val frame = JSONObject()
                .put("type", "event")
                .put("provider", provider)
                .put("method", method)
                .put("params", JSONObject().put("opId", "op-$index").put("status", "applied"))
                .put("epoch", "e1")
                .put("sequence", 20L + index)
            assertTrue("Expected consumeReceipt true for $method", gate.consumeReceipt(frame))
            assertEquals(
                GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
                routeGatedSocketFrame(gate, frame, uiForeground = false),
            )
            assertEquals(
                GatedFrameDisposition.FORWARD_RECEIPT_WITHOUT_CURSOR,
                routeGatedSocketFrame(gate, frame, uiForeground = true),
            )
            val stripped = JSONObject(stripJournalCursor(JSONObject(frame.toString())))
            assertFalse(stripped.has("epoch"))
            assertFalse(stripped.has("sequence"))
            assertEquals(method, stripped.getString("method"))
        }

        for ((index, method) in nonReceiptMethods.withIndex()) {
            val frame = JSONObject()
                .put("type", "event")
                .put("method", method)
                .put("params", JSONObject().put("conversationId", "c-$index"))
                .put("epoch", "e1")
                .put("sequence", 50L + index)
            assertFalse("Expected consumeReceipt false for $method", gate.consumeReceipt(frame))
            assertEquals(
                GatedFrameDisposition.DROP,
                routeGatedSocketFrame(gate, frame, uiForeground = false),
            )
            assertEquals(
                GatedFrameDisposition.DROP,
                routeGatedSocketFrame(gate, frame, uiForeground = true),
            )
        }
    }

    private fun paddedRpcFrame(method: String, targetLength: Int): String {
        val prefix = """{"type":"rpc","id":"rpc-1","method":"$method","params":{"text":""""
        val suffix = """"}}"""
        val padLength = targetLength - prefix.length - suffix.length
        require(padLength >= 0) { "Target length $targetLength too small for $method" }
        return prefix + "a".repeat(padLength) + suffix
    }

    @Test fun validateChatFrameAllowsAllProviderRpcMethodsRejectsUnknownAndEnforcesExactSizeBounds() {
        val antigravityMethods = listOf(
            "provider/antigravity/send",
            "provider/antigravity/queue/update",
            "provider/antigravity/stopNext",
            "provider/antigravity/create",
            "provider/antigravity/control/submit",
            "provider/antigravity/operation/get",
            "provider/antigravity/control/operation/get",
        )
        val claudeTextMethods = listOf(
            "provider/claude/create",
            "provider/claude/send",
            "provider/claude/respond",
        )
        val claudeControlMethods = listOf(
            "provider/claude/stop",
            "provider/claude/release",
            "provider/claude/operation/get",
        )
        val allProviderMethods = antigravityMethods + claudeTextMethods + claudeControlMethods
        assertEquals(13, allProviderMethods.size)

        // All listed provider WS RPC methods pass validation and register pending RPC receipts in SyncWatchGate.
        val gate = SyncWatchGate()
        gate.park()
        for ((index, method) in allProviderMethods.withIndex()) {
            val id = "provider-rpc-$index"
            val parsed = validateChatFrame("""{"type":"rpc","id":"$id","method":"$method","params":{"opId":"op-$index"}}""")
            assertEquals(method, parsed.getString("method"))
            gate.sent(parsed)
            assertTrue(gate.consumeReceipt(JSONObject("""{"type":"rpc.result","id":"$id","result":{}}""")))
        }

        // Existing control frames and bounded RPC checks remain intact.
        assertEquals("thread.watch", validateChatFrame("""{"type":"thread.watch","threadId":"t1"}""").getString("type"))
        assertEquals("sync.resume", validateChatFrame("""{"type":"sync.resume","epoch":"e1","after":0}""").getString("type"))
        assertEquals("server.request.respond", validateChatFrame("""{"type":"server.request.respond","requestId":1,"result":{}}""").getString("type"))
        assertEquals("thread/read", validateChatFrame("""{"type":"rpc","id":"r1","method":"thread/read","params":{"threadId":"t1","includeTurns":false}}""").getString("method"))
        assertEquals("getAuthStatus", validateChatFrame("""{"type":"rpc","id":"r2","method":"getAuthStatus","params":{"includeToken":false,"refreshToken":false}}""").getString("method"))

        // Unknown provider methods, disallowed RPCs, and malformed frames are rejected with INVALID_FRAME.
        val disallowedFrames = listOf(
            """{"type":"rpc","id":"1","method":"provider/antigravity/status","params":{}}""",
            """{"type":"rpc","id":"1","method":"provider/antigravity/history","params":{}}""",
            """{"type":"rpc","id":"1","method":"provider/antigravity/uploadImage","params":{}}""",
            """{"type":"rpc","id":"1","method":"provider/claude/status","params":{}}""",
            """{"type":"rpc","id":"1","method":"provider/claude/history","params":{}}""",
            """{"type":"rpc","id":"1","method":"provider/unknown/send","params":{}}""",
            """{"type":"rpc","id":"1","method":"thread/read","params":{"threadId":"t1","includeTurns":true}}""",
            """{"type":"rpc","id":"1","method":"getAuthStatus","params":{"includeToken":true,"refreshToken":false}}""",
            """{"type":"ping"}""",
            "{malformed",
            "",
            "x",
            "x".repeat(MAX_IMAGE_FRAME + 1),
        )
        for (bad in disallowedFrames) {
            val error = assertThrows(GatewayError::class.java) { validateChatFrame(bad) }
            assertEquals("INVALID_FRAME", error.kind)
        }

        // Antigravity RPCs and non-text Claude RPCs allow up to 65,536 chars and block > 65,536 chars.
        for (method in antigravityMethods + claudeControlMethods) {
            val exact64k = paddedRpcFrame(method, 65_536)
            assertEquals(65_536, exact64k.length)
            assertEquals(method, validateChatFrame(exact64k).getString("method"))

            val over64k = paddedRpcFrame(method, 65_537)
            val error = assertThrows(GatewayError::class.java) { validateChatFrame(over64k) }
            assertEquals("INVALID_FRAME", error.kind)
            assertEquals("图片或消息过大，请减少图片或文字。", error.message)
        }

        // Claude text methods allow up to 98,304 chars and 131,072 UTF-8 bytes (including 32,000 Chinese chars),
        // and reject > 98,304 chars or > 131,072 UTF-8 bytes.
        for (method in claudeTextMethods) {
            val exact96kChars = paddedRpcFrame(method, 98_304)
            assertEquals(98_304, exact96kChars.length)
            assertEquals(method, validateChatFrame(exact96kChars).getString("method"))

            val over96kChars = paddedRpcFrame(method, 98_305)
            val charError = assertThrows(GatewayError::class.java) { validateChatFrame(over96kChars) }
            assertEquals("INVALID_FRAME", charError.kind)
            assertEquals("图片或消息过大，请减少图片或文字。", charError.message)

            val over128kAscii = paddedRpcFrame(method, 131_073)
            val asciiError = assertThrows(GatewayError::class.java) { validateChatFrame(over128kAscii) }
            assertEquals("INVALID_FRAME", asciiError.kind)

            val maxChinesePrompt = """{"type":"rpc","id":"c1","method":"$method","params":{"text":"${"中".repeat(32_000)}"}}"""
            assertTrue(maxChinesePrompt.toByteArray(Charsets.UTF_8).size in 96_000..131_072)
            assertEquals(method, validateChatFrame(maxChinesePrompt).getString("method"))

            // Exact 131,072 UTF-8 byte boundary while length <= 98,304.
            val prefix = """{"type":"rpc","id":"c2","method":"$method","params":{"text":""""
            val suffix = """"}}"""
            val asciiFill = 131_072 - 120_000 - prefix.length - suffix.length
            val exact128kBytes = prefix + "中".repeat(40_000) + "a".repeat(asciiFill) + suffix
            assertTrue(exact128kBytes.length <= 98_304)
            assertEquals(131_072, exact128kBytes.toByteArray(Charsets.UTF_8).size)
            assertEquals(method, validateChatFrame(exact128kBytes).getString("method"))

            val over128kBytes = prefix + "中".repeat(40_000) + "a".repeat(asciiFill + 1) + suffix
            assertTrue(over128kBytes.length <= 98_304)
            assertEquals(131_073, over128kBytes.toByteArray(Charsets.UTF_8).size)
            val utf8Error = assertThrows(GatewayError::class.java) { validateChatFrame(over128kBytes) }
            assertEquals("INVALID_FRAME", utf8Error.kind)
            assertEquals("图片或消息过大，请减少图片或文字。", utf8Error.message)
        }
    }

    @Test fun stalePooledConnectionIsEvictedBeforeWriteAttemptWhileFreshWriteReusesWarmPool() {
        val now = AtomicLong(1_000L)
        val lastSuccess = AtomicLong(0L)
        assertFalse(shouldEvictStaleWritePool(readOnly = false, lastHttpSuccessAt = 0L, now = 50_000L))
        assertFalse(shouldEvictStaleWritePool(readOnly = true, lastHttpSuccessAt = 1_000L, now = 50_000L))
        assertFalse(shouldEvictStaleWritePool(readOnly = false, lastHttpSuccessAt = 1_000L, now = 13_000L))
        assertTrue(shouldEvictStaleWritePool(readOnly = false, lastHttpSuccessAt = 1_000L, now = 13_001L))

        val client = newGatewayHttpClient()
        try {
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setBody("read-ok"))
                server.enqueue(MockResponse().setBody("write-warm"))
                server.enqueue(MockResponse().setBody("write-fresh"))
                server.start()

                val baseUrl = server.url("/api").newBuilder().host("127.0.0.1").build()

                fun executeAttempt(readOnly: Boolean, request: Request): String {
                    val done = CompletableFuture<String>()
                    enqueuePoolGuardedAttempt(
                        transport = client,
                        pool = client.connectionPool,
                        httpRequest = request,
                        readOnly = readOnly,
                        evictIfStaleBeforeSend = true,
                        lastHttpSuccessAt = lastSuccess::get,
                        recordHttpSuccessAt = lastSuccess::set,
                        clock = now::get,
                        consume = { it.body!!.string() },
                        ok = done::complete,
                        fail = done::completeExceptionally,
                    )
                    return done.get(5, TimeUnit.SECONDS)
                }

                // 1) Initial read at t=1_000 warms the connection pool and records lastHttpSuccessAt.
                assertEquals("read-ok", executeAttempt(true, Request.Builder().url(baseUrl).get().build()))
                assertEquals(1_000L, lastSuccess.get())
                assertEquals(0, server.takeRequest(1, TimeUnit.SECONDS)!!.sequenceNumber)
                assertEquals(1, client.connectionPool.idleConnectionCount())

                // 2) Write within 12s (t=13_000, idle = 12_000ms) reuses the warm pooled connection (sequenceNumber == 1).
                now.set(13_000L)
                assertEquals("write-warm", executeAttempt(false, Request.Builder().url(baseUrl).post("w1".toRequestBody()).build()))
                assertEquals(13_000L, lastSuccess.get())
                assertEquals(1, server.takeRequest(1, TimeUnit.SECONDS)!!.sequenceNumber)
                assertEquals(1, client.connectionPool.idleConnectionCount())

                // 3) Write after >12s idle (t=25_001, idle = 12_001ms) evicts stale pool first and opens a fresh socket (sequenceNumber == 0).
                now.set(25_001L)
                assertEquals("write-fresh", executeAttempt(false, Request.Builder().url(baseUrl).post("w2".toRequestBody()).build()))
                assertEquals(25_001L, lastSuccess.get())
                assertEquals(0, server.takeRequest(1, TimeUnit.SECONDS)!!.sequenceNumber)
            }
        } finally {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }

    @Test fun writeIoFailureEvictsConnectionPoolBeforeNotifyingCallerForFollowUpLookup() {
        val now = AtomicLong(5_000L)
        val lastSuccess = AtomicLong(0L)
        val client = newGatewayHttpClient()
        try {
            MockWebServer().use { warmServer ->
                MockWebServer().use { failingWriteServer ->
                    warmServer.enqueue(MockResponse().setBody("warm"))
                    warmServer.enqueue(MockResponse().setBody("operation-status"))
                    warmServer.start()

                    failingWriteServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
                    failingWriteServer.start()

                    val warmUrl = warmServer.url("/operations/op-1").newBuilder().host("127.0.0.1").build()
                    val writeUrl = failingWriteServer.url("/send").newBuilder().host("127.0.0.1").build()

                    // Put an idle connection into the shared pool at t=5_000.
                    val warmDone = CompletableFuture<String>()
                    enqueuePoolGuardedAttempt(
                        transport = client,
                        pool = client.connectionPool,
                        httpRequest = Request.Builder().url(warmUrl).get().build(),
                        readOnly = true,
                        lastHttpSuccessAt = lastSuccess::get,
                        recordHttpSuccessAt = lastSuccess::set,
                        clock = now::get,
                        consume = { it.body!!.string() },
                        ok = warmDone::complete,
                        fail = warmDone::completeExceptionally,
                    )
                    assertEquals("warm", warmDone.get(5, TimeUnit.SECONDS))
                    assertEquals(0, warmServer.takeRequest(1, TimeUnit.SECONDS)!!.sequenceNumber)
                    assertEquals(1, client.connectionPool.idleConnectionCount())

                    // Write at t=6_000 (<12s, so not stale-evicted before send) fails mid-exchange with IOException.
                    now.set(6_000L)
                    val idleCountObservedInFailCallback = AtomicInteger(-1)
                    val writeFailed = CompletableFuture<Throwable>()
                    enqueuePoolGuardedAttempt(
                        transport = client,
                        pool = client.connectionPool,
                        httpRequest = Request.Builder().url(writeUrl).post("payload".toRequestBody()).build(),
                        readOnly = false,
                        lastHttpSuccessAt = lastSuccess::get,
                        recordHttpSuccessAt = lastSuccess::set,
                        clock = now::get,
                        consume = { it.body!!.string() },
                        ok = { writeFailed.completeExceptionally(AssertionError("Expected IOException")) },
                        fail = { err ->
                            idleCountObservedInFailCallback.set(client.connectionPool.idleConnectionCount())
                            writeFailed.complete(err)
                        },
                    )
                    assertTrue(writeFailed.get(5, TimeUnit.SECONDS) is IOException)
                    // Pool was already evicted BEFORE fail callback ran, and lastHttpSuccessAt was not advanced.
                    assertEquals(0, idleCountObservedInFailCallback.get())
                    assertEquals(5_000L, lastSuccess.get())

                    // Immediate follow-up GET /operations/op-1 uses a brand-new connection (sequenceNumber == 0).
                    val opLookupDone = CompletableFuture<String>()
                    enqueuePoolGuardedAttempt(
                        transport = client,
                        pool = client.connectionPool,
                        httpRequest = Request.Builder().url(warmUrl).get().build(),
                        readOnly = true,
                        lastHttpSuccessAt = lastSuccess::get,
                        recordHttpSuccessAt = lastSuccess::set,
                        clock = now::get,
                        consume = { it.body!!.string() },
                        ok = opLookupDone::complete,
                        fail = opLookupDone::completeExceptionally,
                    )
                    assertEquals("operation-status", opLookupDone.get(5, TimeUnit.SECONDS))
                    assertEquals(0, warmServer.takeRequest(1, TimeUnit.SECONDS)!!.sequenceNumber)
                }
            }
        } finally {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }

    @Test fun butlerProgressForwardsOnlyInForegroundWithoutTouchingSyncGateOrCursor() {
        val gate = SyncWatchGate()
        gate.sent(JSONObject("""{"type":"rpc","id":"rpc-keep"}"""))
        assertFalse(gate.needsForegroundSync)
        assertFalse(gate.holdJournal())

        val progressInBackground = JSONObject(
            """{"type":"butler.progress","requestId":"req_12345678","stage":"recall","label":"已检索 8 条线程","count":8,"elapsedMs":42}""",
        )
        assertEquals(
            DirectButlerFrameDisposition.DROP,
            routeDirectButlerSocketFrame(progressInBackground, uiForeground = false),
        )
        // Dropped before routeGatedSocketFrame -> SyncWatchGate stays completely untouched.
        assertFalse(gate.needsForegroundSync)
        assertFalse(gate.holdJournal())

        // Even while the gate is parked/holding journal after returning to foreground,
        // butler.progress forwards immediately when uiForeground == true without modifying cursor or gate.
        gate.park()
        assertTrue(gate.needsForegroundSync)
        assertTrue(gate.holdJournal())

        val progressWithStrayCursor = JSONObject(
            """{"type":"butler.progress","requestId":"req_87654321","stage":"summarize","label":"正在整理…","matchedTitle":"IB_NSAR","elapsedMs":310,"epoch":"e-stray","sequence":99}""",
        )
        assertEquals(
            DirectButlerFrameDisposition.FORWARD_FOREGROUND_ONLY,
            routeDirectButlerSocketFrame(progressWithStrayCursor, uiForeground = true),
        )
        val forwarded = JSONObject(stripJournalCursor(progressWithStrayCursor))
        assertFalse(forwarded.has("epoch"))
        assertFalse(forwarded.has("sequence"))
        assertEquals("butler.progress", forwarded.getString("type"))
        assertEquals("req_87654321", forwarded.getString("requestId"))
        assertEquals("summarize", forwarded.getString("stage"))
        assertEquals("正在整理…", forwarded.getString("label"))
        assertEquals("IB_NSAR", forwarded.getString("matchedTitle"))
        assertEquals(310, forwarded.getInt("elapsedMs"))

        // Gate state and pending RPC receipts remain completely unchanged.
        assertTrue(gate.needsForegroundSync)
        assertTrue(gate.holdJournal())
        assertTrue(gate.consumeReceipt(JSONObject("""{"type":"rpc.result","id":"rpc-keep","result":{}}""")))

        // Non-progress frames are NOT intercepted and continue to routeGatedSocketFrame as before.
        val ordinaryEvent = JSONObject("""{"type":"event","method":"item/agentMessage/delta","epoch":"e1","sequence":1}""")
        assertEquals(
            DirectButlerFrameDisposition.NOT_APPLICABLE,
            routeDirectButlerSocketFrame(ordinaryEvent, uiForeground = true),
        )
        assertEquals(
            DirectButlerFrameDisposition.NOT_APPLICABLE,
            routeDirectButlerSocketFrame(ordinaryEvent, uiForeground = false),
        )
        assertEquals(
            DirectButlerFrameDisposition.NOT_APPLICABLE,
            routeDirectButlerSocketFrame(JSONObject("""{"type":"sync.ready","epoch":"e1","sequence":1}"""), uiForeground = true),
        )
    }

    @Test fun setVisibleThreadSanitizerAcceptsAntigravityAndSuppressesForegroundWatchAlerts() {
        val agId = "30000000-0000-4000-8000-0000000000ab"
        val otherAgId = "30000000-0000-4000-8000-0000000000cd"
        val claudeUuid = "20000000-0000-4000-8000-0000000000ef"

        assertEquals(agId, sanitizeVisibleThreadId("antigravity", agId))
        assertEquals(claudeUuid, sanitizeVisibleThreadId("claude", claudeUuid))
        assertEquals("codex_thread-1", sanitizeVisibleThreadId("codex", "codex_thread-1"))

        assertNull(sanitizeVisibleThreadId("antigravity", null))
        assertNull(sanitizeVisibleThreadId("antigravity", "../bad"))
        assertNull(sanitizeVisibleThreadId("antigravity", "not-a-uuid"))
        assertNull(sanitizeVisibleThreadId("claude", "not-a-uuid"))
        assertNull(sanitizeVisibleThreadId("codex", "bad/id"))
        assertNull(sanitizeVisibleThreadId("unknown", agId))

        // Foreground Antigravity chat suppresses Butler watch notifications for the visible thread only.
        var now = 10_000_000L
        val coordinator = BackgroundAlertCoordinator(clock = { now })
        coordinator.switchSession("https://test.ts.net:4546/")
        val visibleId = sanitizeVisibleThreadId("antigravity", agId)
        assertNotNull(visibleId)

        val isVisible: (String, String) -> Boolean = { provider, threadId ->
            provider == "antigravity" && threadId == visibleId
        }

        val visibleEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-ag-visible")
            .put("agent", "antigravity")
            .put("threadId", agId)
            .put("title", "Active Foreground AG Chat")
            .put("reportKind", "result")
            .put("alertKey", "w-ag-visible:result:1")
            .put("notify", true)
        val (handledVisible, actionsVisible) = coordinator.handleButlerWatchFrame(
            frame = visibleEvent,
            notificationsAllowed = true,
            isThreadVisible = isVisible,
            now = now,
        )
        assertTrue(handledVisible)
        assertTrue("Visible foreground Antigravity chat must not buzz", actionsVisible.isEmpty())

        val backgroundEvent = JSONObject()
            .put("type", "butler.watch.event")
            .put("watchId", "w-ag-bg")
            .put("agent", "antigravity")
            .put("threadId", otherAgId)
            .put("title", "Other Background AG Chat")
            .put("reportKind", "result")
            .put("alertKey", "w-ag-bg:result:1")
            .put("notify", true)
        val (handledBg, actionsBg) = coordinator.handleButlerWatchFrame(
            frame = backgroundEvent,
            notificationsAllowed = true,
            isThreadVisible = isVisible,
            now = now,
        )
        assertTrue(handledBg)
        assertEquals(1, actionsBg.size)
        assertTrue(actionsBg[0] is BackgroundAlertAction.PostButlerWatch)
    }
}
