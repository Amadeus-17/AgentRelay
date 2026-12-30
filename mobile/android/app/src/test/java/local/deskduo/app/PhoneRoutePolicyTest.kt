package local.deskduo.app

import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.Protocol
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class PhoneRoutePolicyTest {
    private val pin = "1".repeat(64)
    private val lan = "https://192.168.20.9:4547/"
    private val tailscale = "https://desktop.example.ts.net:4546/"
    private val pc = ComputerRoutePolicy(12L, true, true, "tailscale")

    private fun payload() = JSONObject("""{"urls":["$tailscale","https://100.64.33.44:4546/"],
        "lanUrls":["$lan"],"fingerprint":"$pin"}""")

    private fun paired(policy: ComputerRoutePolicy? = pc) =
        readPhoneRoutes(payload().put("routePolicy", policy?.json())).copy(cookie = "test-only")

    @Test fun legacyAndQrPoliciesNeverReplaceThePinnedIdentity() {
        val old = paired(null)
        assertEquals("auto", old.preferredRoute)
        assertEquals(PhoneRouteMode.FOLLOW, old.routeMode)
        assertEquals(pc, ComputerRoutePolicy.from(JSONObject().put("routePolicy", pc.json())))
        val strict = old.copy(routeMode = PhoneRouteMode.LAN_ONLY)
        val refreshed = readPhoneRoutes(payload().put("routePolicy", pc.json()), strict)
        assertEquals(PhoneRouteMode.LAN_ONLY, refreshed.routeMode)
        assertEquals("lan", refreshed.preferredRoute)
        assertEquals(strict.cookie, refreshed.cookie)
        assertEquals(displayedGateway(strict), displayedGateway(refreshed))
        assertThrows(IllegalArgumentException::class.java) {
            readPhoneRoutes(payload().put("fingerprint", "2".repeat(64)), strict)
        }
        assertThrows(IllegalArgumentException::class.java) {
            readPhoneRoutes(payload().put("routePolicy", pc.json().put("lanEnabled", "true")), strict)
        }
        assertThrows(PairingUpgradeRequired::class.java) {
            phoneCandidates(strict.copy(lanUrls = listOf("http://192.168.20.9:4547/")))
        }
    }

    @Test fun sixModesControlOrderingAndDoNotLetRememberedAddressesEscapeRestrictions() {
        val expected = mapOf(
            PhoneRouteMode.FOLLOW to listOf("tailnet:true", "tailnet:false", lan),
            PhoneRouteMode.AUTO to listOf(lan, "tailnet:true", "tailnet:false"),
            PhoneRouteMode.LAN_ONLY to listOf(lan),
            PhoneRouteMode.TAILSCALE_ONLY to listOf("tailnet:true", "tailnet:false"),
            PhoneRouteMode.LAN_FIRST to listOf(lan, "tailnet:true", "tailnet:false"),
            PhoneRouteMode.TAILSCALE_FIRST to listOf("tailnet:true", "tailnet:false", lan),
        )
        for ((mode, keys) in expected) {
            assertEquals(mode, PhoneRouteMode.parse(mode.wire))
            val saved = paired().copy(routeMode = mode, lanRoute = lan)
            val ordered = orderPhoneRoutes(phoneCandidates(saved), lan, lan, null) { true }
            assertEquals(mode.name, keys, ordered.map(::phoneRouteKey))
            val fast = directRememberedRoute(ordered, "local:test", lan) { true }
            if (keys.first() != lan) assertNull(fast)
            val cellular = orderPhoneRoutes(phoneCandidates(saved), lan, lan, null, onCellular = true) { true }
            assertTrue(cellular.none { it.lanRoute != null })
            if (mode == PhoneRouteMode.LAN_ONLY) assertNull(directTailnetRoute(cellular))
        }
        assertNull(PhoneRouteMode.parse("arbitrary"))
    }

    @Test fun disabledRoutesNeverCarryBusinessDataEvenIfCacheAndLanRouteStillExist() {
        val saved = paired().copy(lanRoute = lan)
        val reduced = readPhoneRoutes(payload().put("lanUrls", org.json.JSONArray())
            .put("routePolicy", pc.copy(lanEnabled = false).json()), saved)
        assertTrue(saved.needsPolicyReconnect(reduced))
        assertTrue(phoneCandidates(reduced).none { it.lanRoute != null })
        assertTrue(phoneCandidates(reduced.copy(routeMode = PhoneRouteMode.LAN_ONLY)).isEmpty())
        assertEquals(lan, policyRefreshCandidates(reduced).single().lanRoute)
        assertTrue(policyRefreshCandidates(reduced.copy(routeMode = PhoneRouteMode.TAILSCALE_ONLY)).isEmpty())
        val disabledTail = readPhoneRoutes(payload().put("urls", org.json.JSONArray())
            .put("routePolicy", pc.copy(tailscaleEnabled = false).json()), saved)
        assertEquals(lan, phoneCandidates(disabledTail).single().lanRoute)
        assertTrue(policyRefreshCandidates(disabledTail).all { it.lanRoute == null })
        assertTrue(policyRefreshCandidates(disabledTail.copy(routeMode = PhoneRouteMode.LAN_ONLY)).isEmpty())
    }

    @Test fun prohibitedRoutesFailBeforeDnsOrSocketCreationForReadWriteAndProbes() {
        val network = PhoneNetwork(OkHttpClient())
        val lanOnly = paired().copy(routeMode = PhoneRouteMode.LAN_ONLY)
        val tailOnly = paired().copy(routeMode = PhoneRouteMode.TAILSCALE_ONLY, lanRoute = lan)
        for (denied in listOf(lanOnly, tailOnly)) {
            assertThrows(IOException::class.java) { network.forRoute(denied) }
            assertThrows(IOException::class.java) { network.forRoute(denied, readOnly = true) }
            assertThrows(IOException::class.java) { network.forRoute(denied, probe = true) }
            assertThrows(IOException::class.java) { network.forRoute(denied, policyOnly = true) }
        }
        network.close()
    }

    @Test fun queuedClientRechecksPreferenceAndPolicyRefreshClientCannotSendOtherRequests() {
        val sent = AtomicInteger()
        val saved = paired().copy(lanRoute = lan)
        var active = saved
        val network = PhoneNetwork(OkHttpClient()) { active }
        fun intercepted(client: OkHttpClient) = client.newBuilder().addInterceptor { chain ->
            sent.incrementAndGet()
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("ok")
                .body("{}".toResponseBody()).build()
        }.build()
        val queued = intercepted(network.forRoute(saved, readOnly = true))
        active = saved.copy(routeMode = PhoneRouteMode.TAILSCALE_ONLY)
        val metadata = gatewayRequest(saved, "api/app/routes").build()
        assertThrows(IOException::class.java) { queued.newCall(metadata).execute() }
        active = saved.copy(routePolicy = pc.copy(lanEnabled = false))
        val recovery = intercepted(network.forRoute(active, policyOnly = true))
        val write = metadata.newBuilder().post("{}".toRequestBody()).build()
        assertThrows(IOException::class.java) { recovery.newCall(write).execute() }
        assertThrows(IOException::class.java) {
            recovery.newCall(gatewayRequest(saved, "api/auth/status").build()).execute()
        }
        assertEquals(0, sent.get())
        recovery.newCall(metadata).execute().use { assertTrue(it.isSuccessful) }
        assertEquals(1, sent.get())
        network.close()
    }

    @Test fun queuedLanOnlyRequestNeverLeavesAfterWifiLoss() {
        val session = paired().copy(lanRoute = lan, routeMode = PhoneRouteMode.LAN_ONLY)
        var wifi = true
        val network = PhoneNetwork(OkHttpClient(), localNetworkAvailable = { wifi }) { session }
        val client = network.forRoute(session).newBuilder().addInterceptor {
            throw AssertionError("Should not reach transport")
        }.build()
        val call = client.newCall(gatewayRequest(session, "api/auth/status").build())
        wifi = false
        assertThrows(IOException::class.java) { call.execute() }
        network.close()
    }

    @Test fun permissionRefusalsRequireAnExplicitDeviceSignalAndPreserveResponseBodies() {
        fun denied(code: String) = Response.Builder().request(gatewayRequest(paired(), "api/auth/status").build())
            .protocol(Protocol.HTTP_1_1).code(403).message("Forbidden")
            .body(JSONObject().put("code", code).toString().toResponseBody()).build()
        denied("device_paused").use {
            assertEquals("paused", phoneAccessNotice(it))
            assertEquals("device_paused", JSONObject(it.body!!.string()).getString("code"))
        }
        denied("device_readonly").use { assertEquals("readonly", phoneAccessNotice(it)) }
        denied("provider_forbidden").use { assertNull(phoneAccessNotice(it)) }
        val frame = JSONObject().put("type", "rpc.error")
            .put("error", JSONObject().put("code", -32003).put("message", "此设备仅可查看，无法执行操作。"))
        assertTrue(phoneReadOnlyRefusal(frame))
        frame.getJSONObject("error").put("message", "other failure")
        assertFalse(phoneReadOnlyRefusal(frame))
    }

    @Test fun strictTailscaleSkipsBothLanDiscoveryAndALegacyRememberedAddress() {
        val saved = paired().copy(routeMode = PhoneRouteMode.TAILSCALE_ONLY)
        val discovered = AtomicInteger()
        val pool = Executors.newFixedThreadPool(2)
        try {
            val result = selectPairedRoute(listOf(saved.copy(lanRoute = lan), saved), pool, { true },
                discover = { discovered.incrementAndGet(); emptyList() },
                check = { candidate, _ -> assertNull(candidate.lanRoute); true })
            assertEquals(saved, result)
            assertEquals(0, discovered.get())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun preferenceUsesAnAvailableBackupButPinFailureStillAborts() {
        val pool = Executors.newFixedThreadPool(4)
        try {
            val ordered = orderPhoneRoutes(phoneCandidates(paired()), lan, lan, null) { true }
            val selected = selectPairedRoute(ordered, pool, { true }, { emptyList() }, { candidate, _ ->
                if (candidate.lanRoute == null) throw IOException("Tailscale offline")
                true
            })
            assertEquals(lan, selected?.lanRoute)
            val error = assertThrows(IOException::class.java) {
                selectPairedRoute(ordered, pool, { true }, { emptyList() }, { _, _ ->
                    throw IOException(LanCertificateMismatch())
                })
            }
            assertTrue(phonePinMismatch(error))
        } finally {
            pool.shutdownNow()
        }
    }
}
