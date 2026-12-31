package local.deskduo.app

import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Future
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** The probe must register its transport cancellation before executing a blocking call. */
internal class PhoneRouteProbe(private val publishPinFailure: (IOException) -> Unit) {
    private val cancellation = mutableListOf<() -> Unit>()
    private var cancelled = false

    fun isCancelled(): Boolean = synchronized(this) { cancelled }

    fun onCancel(action: () -> Unit) {
        val cancelNow = synchronized(this) {
            if (cancelled) true else {
                cancellation.add(action)
                false
            }
        }
        if (cancelNow) action()
    }

    fun reportPinFailure(failure: Throwable): Boolean {
        if (!phonePinMismatch(failure)) return false
        publishPinFailure(failure as? IOException ?: IOException(failure))
        return true
    }

    internal fun cancel() {
        val actions = synchronized(this) {
            cancelled = true
            cancellation.toList().also { cancellation.clear() }
        }
        for (action in actions) runCatching(action)
    }
}

private class RouteAttempt(val probe: PhoneRouteProbe) {
    var job: Future<*>? = null
    var finished = false
    var error: IOException? = null
}

private object RouteRaceClosed

/**
 * Probe in priority order on a pool independent of the caller. False means the
 * endpoint was reachable but rejected authentication. Only a pinned, accepted
 * response wins. Publishing probe results and committing the winner share a
 * lock, so a reported pin failure cannot be replaced by a competing success.
 */
internal fun <T : Any> racePhoneRoutes(
    candidates: List<T>,
    executor: ExecutorService,
    isLan: (T) -> Boolean,
    probe: (T, PhoneRouteProbe) -> Boolean,
    onProbeFinished: (T, Boolean?, IOException?, Long) -> Unit = { _, _, _, _ -> },
    staggerMs: Long = 300L,
    startFirstPairTogether: Boolean = false,
): T? {
    require(staggerMs in 0..10_000)
    val lock = ReentrantLock()
    val changed = lock.newCondition()
    val attempts = mutableListOf<RouteAttempt>()
    val stagger = TimeUnit.MILLISECONDS.toNanos(staggerMs)
    val firstLaunch = System.nanoTime()
    var closed = false
    var firstSuccess: Int? = null
    var preferredLan: Int? = null
    var selected: Int? = null
    // A worker reports a TLS failure before waiting for the completion lock.
    // The winner's commit and that report contend for the same atomic gate.
    val pinGate = AtomicReference<Any?>()
    var unexpectedFailure: Throwable? = null
    var rejected = false

    fun start(index: Int) {
        val attempt = RouteAttempt(PhoneRouteProbe { pinGate.compareAndSet(null, it) })
        attempts.add(attempt)
        val route = candidates[index]
        try {
            attempt.job = executor.submit {
                val beganAt = System.nanoTime()
                val result = runCatching { probe(route, attempt.probe) }
                val completedAt = System.nanoTime()
                val failure = result.exceptionOrNull()
                val mismatch = failure?.let(attempt.probe::reportPinFailure) == true
                val relayUnauthorized = !mismatch && failure != null && relayAuthUnauthorized(failure)
                lock.withLock {
                    if (closed) return@withLock
                    attempt.finished = true
                    val accepted = result.getOrNull()
                    when {
                        mismatch -> Unit
                        relayUnauthorized -> attempt.error = failure as? IOException ?: IOException(failure)
                        failure is IOException -> attempt.error = failure
                        failure != null -> if (unexpectedFailure == null) unexpectedFailure = failure
                        accepted == true -> {
                            if (firstSuccess == null) firstSuccess = index
                            if (isLan(route) && completedAt - firstLaunch <= stagger && preferredLan == null) {
                                preferredLan = index
                            }
                        }
                        else -> rejected = true
                    }
                    runCatching {
                        onProbeFinished(route, accepted, failure as? IOException,
                            TimeUnit.NANOSECONDS.toMillis(completedAt - beganAt))
                    }
                    changed.signalAll()
                }
            }
        } catch (failure: RejectedExecutionException) {
            throw IOException("Route probe executor unavailable", failure)
        }
    }

    try {
        lock.withLock {
            try {
                while (true) {
                    (pinGate.get() as? IOException)?.let { throw it }
                    unexpectedFailure?.let { throw it }
                    val elapsed = System.nanoTime() - firstLaunch
                    val winner = preferredLan ?: firstSuccess
                    if (winner != null) {
                        val waitForLan = !isLan(candidates[winner]) && elapsed < stagger &&
                            attempts.indices.any { !attempts[it].finished && isLan(candidates[it]) }
                        if (!waitForLan) {
                            (pinGate.getAndSet(RouteRaceClosed) as? IOException)?.let { throw it }
                            selected = winner
                            return candidates[winner]
                        }
                        changed.awaitNanos(stagger - elapsed)
                        continue
                    }
                    val next = attempts.size
                    if (next < candidates.size) {
                        // Further LAN addresses share the third wave. Their number
                        // must not extend the stagger beyond the main three routes.
                        val wave = if (startFirstPairTogether) maxOf(0, next - 1) else next
                        val untilLaunch = minOf(wave, 2) * stagger - elapsed
                        if (untilLaunch <= 0) start(next) else changed.awaitNanos(untilLaunch)
                    } else if (attempts.all { it.finished }) {
                        if (rejected) return null
                        val authError = attempts.firstOrNull { it.error?.let(::relayAuthUnauthorized) == true }?.error
                        throw authError ?: attempts.lastOrNull { it.error != null }?.error ?: IOException("No reachable route")
                    } else {
                        changed.await()
                    }
                }
            } finally {
                closed = true
                pinGate.set(RouteRaceClosed)
            }
        }
    } catch (failure: InterruptedException) {
        Thread.currentThread().interrupt()
        throw InterruptedIOException("Route probe interrupted").apply { initCause(failure) }
    } finally {
        for ((index, attempt) in attempts.withIndex()) {
            if (index != selected && !attempt.finished) {
                attempt.probe.cancel()
                attempt.job?.cancel(true)
            }
        }
    }
}
