package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

class PhoneRouteMemoryTest {
    @Test fun cachedProcessSocketLossDoesNotPenalizeTheLastWorkingRoute() {
        assertFalse(shouldMarkFailedRoute("io", parked = true, established = true))
        assertTrue(shouldMarkFailedRoute("io", parked = true, established = false))
        assertTrue(shouldMarkFailedRoute("io", parked = false, established = true))
        assertTrue(shouldMarkFailedRoute("unreachable", parked = true, established = true))
    }

    private val lan = "https://192.168.1.7:4547/"
    private val extraLan = "https://10.23.0.7:4547/"
    private val tailnet = GatewaySession("fixture", "https://host.example.ts.net:4546/", "synthetic-cookie", 0,
        fallbackIp = "100.64.55.7")
    private val candidates = listOf(tailnet.copy(lanRoute = extraLan), tailnet,
        tailnet.copy(useFallback = true), tailnet.copy(lanRoute = lan))

    private fun link(host: String, prefix: Int) = InetAddress.getByName(host) to prefix

    @Test fun networkKeyIsStableAcrossWifiDhcpChangesAndLinkOrder() {
        val home = link("192.168.1.4", 24)
        val other = link("10.20.12.90", 15)
        val expected = "local:10.20.0.0/15,192.168.1.0/24"
        assertEquals(expected, phoneRouteNetworkKey(listOf(home, other, home)))
        assertEquals(expected, phoneRouteNetworkKey(listOf(link("10.21.17.44", 15), link("192.168.1.190", 24))))
        assertEquals("local:192.168.10.0/24", phoneRouteNetworkKey(listOf(link("192.168.10.7", 24))))
    }

    @Test fun onlyCellularUsesOneKeyAndNeverUsesAnAddressLease() {
        assertEquals("cellular", phoneRouteNetworkKey(emptyList()))
        assertEquals("cellular", phoneRouteNetworkKey(listOf(link("100.78.2.4", 8), link("169.254.1.2", 16))))
    }

    @Test fun ipv6WifiAddressesAreMaskedToTheirSubnet() {
        val original = phoneRouteNetworkKey(listOf(link("2001:db8:1:2::99", 64)))
        assertTrue(original.startsWith("local:"))
        assertEquals(original, phoneRouteNetworkKey(listOf(link("2001:db8:1:2::7", 64))))
        assertFalse(original == phoneRouteNetworkKey(listOf(link("2001:db8:1:3::7", 64))))
    }

    @Test fun nearbyLanBeatsRememberedTailnetButDnsStillPrecedesNumericFallback() {
        val ordered = orderPhoneRoutes(candidates, "tailnet:false", null, null) { it == lan }
        assertEquals(listOf(lan, "tailnet:false", "tailnet:true", extraLan), ordered.map(::phoneRouteKey))
    }

    @Test fun staleLanCannotDisplaceTheVirtualNetworkWhenNoAddressIsNearby() {
        val ordered = orderPhoneRoutes(candidates, extraLan, extraLan, null) { false }
        assertTrue(ordered.take(2).all { it.lanRoute == null })
        assertEquals(lan, orderPhoneRoutes(candidates, extraLan, extraLan, null) { it == lan }.first().lanRoute)
    }

    @Test fun firstProbePrefersNearbyLanThenTailnetIpThenDns() {
        val ordered = orderPhoneRoutes(candidates, null, extraLan, null) { it == lan }
        assertEquals(listOf(lan, "tailnet:true", "tailnet:false", extraLan), ordered.map(::phoneRouteKey))
    }

    @Test fun aFailedRouteIsSavedForLastDuringRecovery() {
        val ordered = orderPhoneRoutes(candidates, "tailnet:false", null, tailnet) { it == lan }
        assertEquals(listOf(lan, "tailnet:true", extraLan, "tailnet:false"), ordered.map(::phoneRouteKey))
    }

    @Test fun cellularSkipsLanCandidatesWhenTailnetRoutesExist() {
        val defaultCellular = orderPhoneRoutes(candidates, null, lan, null, onCellular = true) { it == lan }
        assertEquals(listOf("tailnet:true", "tailnet:false"), defaultCellular.map(::phoneRouteKey))

        val rememberedDns = orderPhoneRoutes(candidates, "tailnet:false", lan, null, onCellular = true) { it == lan }
        assertEquals(listOf("tailnet:false", "tailnet:true"), rememberedDns.map(::phoneRouteKey))

        val staleLanRemembered = orderPhoneRoutes(candidates, lan, lan, null, onCellular = true) { it == lan }
        assertEquals(listOf("tailnet:true", "tailnet:false"), staleLanRemembered.map(::phoneRouteKey))

        val avoidedIp = orderPhoneRoutes(candidates, "tailnet:true", lan, tailnet.copy(useFallback = true), onCellular = true) { it == lan }
        assertEquals(listOf("tailnet:false", "tailnet:true"), avoidedIp.map(::phoneRouteKey))
    }

    @Test fun cellularKeepsLanCandidatesWhenPairingHasNoTailnetRoutes() {
        val lanOnly = listOf(tailnet.copy(lanRoute = extraLan), tailnet.copy(lanRoute = lan))
        val ordered = orderPhoneRoutes(lanOnly, null, extraLan, null, onCellular = true) { it == lan }
        assertEquals(listOf(lan, extraLan), ordered.map(::phoneRouteKey))
    }

    @Test fun freshCellularSocketUsesThePairedIpWithoutAProbeAndNeverChoosesLan() {
        val routes = orderPhoneRoutes(candidates, "tailnet:false", lan, null, onCellular = true) { false }
        assertEquals("tailnet:true", directTailnetRoute(routes)?.let(::phoneRouteKey))
        assertEquals(tailnet, directTailnetRoute(listOf(tailnet.copy(lanRoute = lan), tailnet)))
        assertNull(directTailnetRoute(listOf(tailnet.copy(lanRoute = lan))))
    }

    @Test fun directRememberedRouteAllowsCellularTailnetAndSameSubnetLanOnly() {
        val cellularOrder = orderPhoneRoutes(candidates, "tailnet:true", null, null, onCellular = true) { false }
        assertEquals("tailnet:true", directRememberedRoute(cellularOrder, CELLULAR_NETWORK_KEY, "tailnet:true") { false }?.let(::phoneRouteKey))
        assertNull(directRememberedRoute(candidates, CELLULAR_NETWORK_KEY, lan) { true })

        val wifiKey = phoneRouteNetworkKey(listOf(link("192.168.1.11", 24)))
        assertEquals(lan, directRememberedRoute(candidates, wifiKey, lan) { it == lan }?.let(::phoneRouteKey))
        assertNull(directRememberedRoute(candidates, wifiKey, lan) { false })
        assertNull(directRememberedRoute(candidates, wifiKey, "tailnet:true") { it == lan })
    }

    @Test fun idleAndSleepDropsDoNotMarkRouteAsFailed() {
        for (reason in listOf("heartbeat", "background", "resume_reselect", "closed", "timeout")) {
            assertFalse("Expected $reason not to demote route", shouldMarkFailedRoute(reason))
        }
        for (reason in listOf("unreachable", "dns", "io", "send_rejected", "pin")) {
            assertTrue("Expected $reason to demote route", shouldMarkFailedRoute(reason))
        }
    }

    @Test fun routePreferencesRoundTripAndAreClearedWithPairing() {
        var disk: String? = null
        val memory = PhoneRouteMemory({ disk }, { disk = it })
        val key = phoneRouteNetworkKey(listOf(link("192.168.1.11", 24)))
        memory.remember(key, "tailnet:false")
        memory.remember("cellular", lan)
        val reopened = PhoneRouteMemory({ disk }, { disk = it })
        assertEquals("tailnet:false", reopened.remembered(key))
        assertEquals(lan, reopened.remembered("cellular"))
        reopened.clear()
        assertNull(disk)
        assertNull(reopened.remembered(key))
        assertNull(PhoneRouteMemory({ disk }, { disk = it }).remembered("cellular"))
    }

    @Test fun noMoreThanTwelveNetworksAreRetainedAcrossRestarts() {
        var disk: String? = null
        val memory = PhoneRouteMemory({ disk }, { disk = it })
        val keys = (1..13).map { phoneRouteNetworkKey(listOf(link("192.168.$it.1", 24))) }
        keys.take(12).forEach { memory.remember(it, "tailnet:true") }
        memory.remember(keys.first(), "tailnet:false")
        memory.remember(keys.last(), lan)
        val reopened = PhoneRouteMemory({ disk }, { disk = it })
        assertEquals("tailnet:false", reopened.remembered(keys.first()))
        assertNull(reopened.remembered(keys[1]))
        assertEquals(lan, reopened.remembered(keys.last()))
    }

    @Test fun routeMemoryNeverWritesCredentialsOrUnknownAddressTypes() {
        val malformed = "https://user:secret@192.168.1.7:4547/?token=private"
        var disk: String? = """[["cellular","$malformed"],["secret-key","tailnet:true"]]"""
        val memory = PhoneRouteMemory({ disk }, { disk = it })
        assertNull(memory.remembered("cellular"))
        assertNull(memory.remembered("secret-key"))
        memory.remember("cellular", malformed)
        memory.remember("cellular", "http://192.168.1.7:4547/")
        memory.remember("cellular", "https://192.168.1.7:4547/secret/../")
        assertNull(memory.remembered("cellular"))
        memory.remember("cellular", "tailnet:true")
        assertEquals("""[["cellular","tailnet:true"]]""", disk)
        assertFalse(disk.orEmpty().contains("secret"))
    }
}
