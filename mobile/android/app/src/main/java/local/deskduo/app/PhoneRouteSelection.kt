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
    val allowed = ordered.filter { it.allowsRoute(it.routeKind) }
    val targets = allowed.map { Candidate(it) }.toMutableList()
    val preferred = allowed.firstOrNull()?.preferredRoute
    val tailFirst = preferred == "tailscale" && allowed.firstOrNull()?.routeKind == RouteKind.TAILSCALE
    val relayFirst = preferred == "relay" && allowed.firstOrNull()?.routeKind == RouteKind.RELAY
    val remoteFirst = tailFirst || relayFirst
    val firstSession = ordered.firstOrNull()
    val canDiscover = discover != null &&
        firstSession?.allowsRoute(RouteKind.LAN) != false &&
        firstSession?.routeMode != PhoneRouteMode.RELAY_ONLY &&
        firstSession?.routeMode != PhoneRouteMode.TAILSCALE_ONLY
    val preferDiscovery = canDiscover && !remoteFirst && allowed.none(nearby)
    if (canDiscover) {
        val index = when {
            tailFirst -> allowed.takeWhile { it.routeKind == RouteKind.TAILSCALE }.size
            relayFirst -> allowed.takeWhile { it.routeKind == RouteKind.RELAY }.size
            preferDiscovery -> 0
            else -> minOf(1, targets.size)
        }
        targets.add(index, Candidate(null))
    }
    val winner = racePhoneRoutes(
        targets, executor,
        isLan = { candidate -> when (preferred) {
            "tailscale" -> !candidate.discovery && candidate.session?.routeKind == RouteKind.TAILSCALE
            "relay" -> !candidate.discovery && candidate.session?.routeKind == RouteKind.RELAY
            "lan" -> candidate.discovery || candidate.session?.routeKind == RouteKind.LAN
            else -> candidate.discovery || candidate.session?.let(nearby) == true
        } },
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
                    if (route.routeKind != RouteKind.LAN || !route.allowsRoute(RouteKind.LAN)) return@firstOrNull false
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
        startFirstPairTogether = canDiscover && !remoteFirst,
    )
    return winner?.session
}

/**
 * Unified route selection wrapper that treats untrusted private RFC1918 LAN certificate mismatches
 * on foreign Wi-Fi (same subnet + same private IP belonging to another host) as non-paired hosts
 * when remote fallback routes (Relay / Tailscale) are enabled.
 *
 * Security invariants preserved strictly:
 * - Pinned TLS rejects any colliding LAN certificate before any session cookie is ever transmitted.
 * - A colliding LAN host is NEVER trusted or connected to.
 * - Any pin mismatch on `TAILSCALE` or `RELAY`, or in `LAN_ONLY` / LAN-only pairings, STILL fails
 *   closed immediately with `LanCertificateMismatch`.
 */
internal fun selectVerifiedPairedRoute(
    ordered: List<GatewaySession>,
    executor: ExecutorService,
    nearby: (GatewaySession) -> Boolean,
    discover: (() -> List<GatewaySession>)?,
    allowRemoteFallbackOnLanPinMismatch: Boolean,
    check: (GatewaySession, PhoneRouteProbe) -> Boolean,
    observe: (GatewaySession, Boolean?, IOException?, Long) -> Unit = { _, _, _, _ -> },
    onForeignLanPinMismatch: (GatewaySession, IOException) -> Unit = { _, _ -> },
): GatewaySession? {
    val canIsolateForeignLanPin = allowRemoteFallbackOnLanPinMismatch &&
        ordered.any { it.routeKind != RouteKind.LAN }
    if (!canIsolateForeignLanPin) {
        return selectPairedRoute(ordered, executor, nearby, discover, check, observe)
    }
    return selectPairedRoute(
        ordered = ordered,
        executor = executor,
        nearby = nearby,
        discover = discover,
        check = { candidate, raceProbe ->
            if (candidate.routeKind != RouteKind.LAN) {
                check(candidate, raceProbe)
            } else {
                val lanProbe = PhoneRouteProbe { /* Never poison global race pinGate for a colliding RFC1918 host. */ }
                raceProbe.onCancel { lanProbe.cancel() }
                try {
                    check(candidate, lanProbe)
                } catch (error: Throwable) {
                    if (phonePinMismatch(error)) {
                        val ioError = error as? IOException ?: IOException(error)
                        onForeignLanPinMismatch(candidate, ioError)
                        throw IOException("Foreign LAN host certificate rejected")
                    }
                    throw error
                }
            }
        },
        observe = observe,
    )
}
