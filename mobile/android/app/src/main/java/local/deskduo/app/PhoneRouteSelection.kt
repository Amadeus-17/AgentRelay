package local.deskduo.app

import java.io.IOException
import java.util.concurrent.ExecutorService

// One dynamic candidate participates in the same cancellable race as HTTPS
// probes. Never wait for mDNS before trying an existing Tailscale route.
private class Candidate(var session: GatewaySession?, val discovery: Boolean = session == null)

internal fun selectPairedRoute(
    ordered: List<GatewaySession>,
    executor: ExecutorService,
    nearby: (GatewaySession) -> Boolean,
    discover: (() -> List<GatewaySession>)?,
    check: (GatewaySession, PhoneRouteProbe) -> Boolean,
    observe: (GatewaySession, Boolean?, IOException?, Long) -> Unit = { _, _, _, _ -> },
): GatewaySession? {
    val targets = ordered.map { Candidate(it) }.toMutableList()
    val preferDiscovery = discover != null && ordered.none(nearby)
    if (discover != null) targets.add(if (preferDiscovery) 0 else minOf(1, targets.size), Candidate(null))
    val winner = racePhoneRoutes(
        targets, executor,
        isLan = { it.discovery || it.session?.let(nearby) == true },
        probe = { candidate, probe ->
            val known = candidate.session
            if (known != null) {
                check(known, probe)
            } else {
                val live = discover!!.invoke()
                var unavailable: IOException? = null
                var rejected = false
                val found = live.firstOrNull { route ->
                    if (Thread.currentThread().isInterrupted) throw IOException("Discovery cancelled")
                    try {
                        check(route, probe).also { if (!it) rejected = true }
                    } catch (failure: IOException) {
                        if (phonePinMismatch(failure)) throw failure
                        unavailable = failure
                        false
                    }
                }
                if (found == null && !rejected) throw unavailable ?: IOException("No nearby gateway discovered")
                candidate.session = found
                found != null
            }
        },
        onProbeFinished = { target, ok, error, elapsed -> target.session?.let { observe(it, ok, error, elapsed) } },
        startFirstPairTogether = discover != null,
    )
    return winner?.session
}
