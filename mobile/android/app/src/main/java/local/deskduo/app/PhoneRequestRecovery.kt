package local.deskduo.app

import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.UnknownHostException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

internal fun phonePinMismatch(error: Throwable): Boolean =
    generateSequence(error) { it.cause }.any { it is LanCertificateMismatch || it is RelayPinMismatchException }

internal fun phoneRequestDefinitelyNotSent(error: IOException): Boolean =
    !phonePinMismatch(error) && !relayAuthUnauthorized(error) &&
        (error is UnknownHostException || error is ConnectException ||
            error is NoRouteToHostException || error is PhonePreSendFailure || error is RelayAuthException)

/** The socket owner decides whether to reselect. A read error alone never invalidates a live link. */
internal fun <T> recoverPhoneRoute(current: T, reuse: Boolean, reconnect: () -> T?, onFailure: (Exception) -> Unit): T? {
    if (reuse) return current
    return try { reconnect() } catch (failure: Exception) {
        onFailure(failure)
        if (phonePinMismatch(failure) || relayAuthUnauthorized(failure)) throw failure
        null
    }
}

/** Only an unchanged pairing may use the selected route, and a pin failure must never become offline. */
internal fun <Route, Result> retryRecoveredPhoneRequest(
    recovery: CompletableFuture<Route?>,
    originalFailure: IOException,
    pairingStillCurrent: () -> Boolean,
    attempt: (Route) -> Result,
): Result {
    val route = try { recovery.get(18, TimeUnit.SECONDS) }
        catch (failure: ExecutionException) {
            val cause = failure.cause
            if (cause != null && pairingStillCurrent() && phonePinMismatch(cause)) throw IOException(cause)
            throw originalFailure
        } catch (_: TimeoutException) { throw originalFailure }
        catch (_: InterruptedException) { Thread.currentThread().interrupt(); throw originalFailure }
    if (route == null || !pairingStillCurrent()) throw originalFailure
    return attempt(route)
}

/** A lost response is not permission to repeat a model action or an approval. */
internal fun <T> recoverPhoneRequest(
    readOnly: Boolean,
    attempt: () -> T,
    recover: (IOException) -> T,
): T = try {
    attempt()
} catch (failure: IOException) {
    if (phonePinMismatch(failure) || relayAuthUnauthorized(failure)) throw failure
    if (!readOnly && !phoneRequestDefinitelyNotSent(failure)) throw failure
    recover(failure)
}

/**
 * Coalesces concurrent route recovery requests into a single in-flight probe and
 * starts the post-recovery cooldown AFTER completion so slow (>1.5s) probes never stampede.
 */
internal class RecoveryCoalescer<Route>(
    private val cooldownMs: Long = 1_500L,
    private val clock: () -> Long,
) {
    private var inFlight: CompletableFuture<Route?>? = null
    private var lastCompletedAt: Long = UNSET

    fun request(
        current: Route,
        shouldReuseWithoutRecovery: () -> Boolean,
        startRecovery: (onComplete: (Route?, Throwable?) -> Unit) -> Unit,
    ): CompletableFuture<Route?> {
        val created: CompletableFuture<Route?>
        synchronized(this) {
            inFlight?.let { return it }
            val now = clock()
            val recent = lastCompletedAt != UNSET && (now - lastCompletedAt) in 0 until cooldownMs
            if (recent || shouldReuseWithoutRecovery()) {
                return CompletableFuture.completedFuture(current)
            }
            created = CompletableFuture()
            inFlight = created
        }
        val finish: (Route?, Throwable?) -> Unit = { route, error ->
            synchronized(this) {
                lastCompletedAt = clock()
                if (inFlight === created) inFlight = null
            }
            if (error != null) created.completeExceptionally(error) else created.complete(route)
        }
        try {
            startRecovery(finish)
        } catch (error: Throwable) {
            finish(null, error)
        }
        return created
    }

    @Synchronized fun reset() {
        val pending = inFlight
        inFlight = null
        lastCompletedAt = UNSET
        pending?.complete(null)
    }

    private companion object {
        const val UNSET = Long.MIN_VALUE / 2
    }
}

/**
 * Non-blocking counterpart to [recoverPhoneRequest] + [retryRecoveredPhoneRequest].
 * Never blocks any thread on CompletableFuture.get(); enforces the exact same
 * pin-mismatch non-retry and write non-replay security invariants.
 */
internal fun <Route, Result> recoverPhoneRequestAsync(
    readOnly: Boolean,
    scheduler: ScheduledExecutorService,
    pairingStillCurrent: () -> Boolean,
    initialAttempt: (onSuccess: (Result) -> Unit, onFailure: (Throwable) -> Unit) -> Unit,
    recoverRoute: () -> CompletableFuture<Route?>,
    retryAttempt: (Route, onSuccess: (Result) -> Unit, onFailure: (Throwable) -> Unit) -> Unit,
    onResult: (Result) -> Unit,
    onFailure: (Throwable) -> Unit,
    timeoutMs: Long = 18_000L,
) {
    fun handleInitialFailure(failure: Throwable) {
        if (failure !is IOException) {
            onFailure(failure)
            return
        }
        if (phonePinMismatch(failure) || relayAuthUnauthorized(failure)) {
            onFailure(failure)
            return
        }
        if (!readOnly && !phoneRequestDefinitelyNotSent(failure)) {
            onFailure(failure)
            return
        }
        val recovery = try {
            recoverRoute()
        } catch (error: Throwable) {
            if (pairingStillCurrent() && phonePinMismatch(error)) onFailure(IOException(error)) else onFailure(failure)
            return
        }
        val settled = AtomicBoolean(false)
        val timeoutTask = try {
            scheduler.schedule({
                if (settled.compareAndSet(false, true)) onFailure(failure)
            }, timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: RejectedExecutionException) {
            if (settled.compareAndSet(false, true)) onFailure(failure)
            return
        }
        recovery.whenComplete { route, error ->
            timeoutTask.cancel(false)
            if (!settled.compareAndSet(false, true)) return@whenComplete
            if (error != null) {
                val cause = if (error is CompletionException || error is ExecutionException) error.cause ?: error else error
                if (pairingStillCurrent() && phonePinMismatch(cause)) {
                    onFailure(IOException(cause))
                } else {
                    onFailure(failure)
                }
                return@whenComplete
            }
            if (route == null || !pairingStillCurrent()) {
                onFailure(failure)
                return@whenComplete
            }
            try {
                retryAttempt(route, onResult, onFailure)
            } catch (retryError: Throwable) {
                onFailure(retryError)
            }
        }
    }

    try {
        initialAttempt(onResult, ::handleInitialFailure)
    } catch (error: Throwable) {
        handleInitialFailure(error)
    }
}
