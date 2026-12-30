package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.File
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Production-entrypoint Batch 1 tests for SecureTokenStore migration, legacy host quarantine,
 * all-routes-quarantined preservation, cryptographic key failure recovery, explicit unpair,
 * and shared relay-conformance-vectors.json validation.
 */
class RelayRefactorBatch1Test {

    private class InMemoryAesBackend : TokenStoreBackend {
        val raw = linkedMapOf<String, String>()
        var masterKey: SecretKey? = generateKey()
        var deleteKeyCalls = 0
        var failDecryptWith: Throwable? = null

        private fun generateKey(): SecretKey =
            KeyGenerator.getInstance("AES").apply { init(256, SecureRandom()) }.generateKey()

        override fun getRaw(key: String): String? = raw[key]

        override fun putRaw(key: String, value: String): Boolean {
            raw[key] = value
            return true
        }

        override fun removeAndPut(removeKeys: Collection<String>, putValues: Map<String, String>): Boolean {
            for (k in removeKeys) raw.remove(k)
            for ((k, v) in putValues) raw[k] = v
            return true
        }

        override fun encrypt(field: String, plaintext: String): String {
            val k = masterKey ?: generateKey().also { masterKey = it }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, k)
            cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
            val ct = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            return Base64.getEncoder().encodeToString(cipher.iv + ct)
        }

        override fun decrypt(field: String, encoded: String): String {
            failDecryptWith?.let { throw it }
            val k = masterKey ?: throw UnrecoverableKeyException("Master key lost")
            val bytes = Base64.getDecoder().decode(encoded)
            require(bytes.size >= 28)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, k, GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
            return cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8)
        }

        override fun deleteMasterKey() {
            deleteKeyCalls++
            masterKey = null
        }

        fun seedEncrypted(field: String, plaintext: String) {
            raw[field] = encrypt(field, plaintext)
        }
    }

    private val pin = "b".repeat(64)
    private val validRelay = RelayEndpoint(
        id = "live",
        name = "HK Relay",
        host = "relay.example.org",
        port = 443,
        fingerprint = "d".repeat(64),
        gatewayId = "a".repeat(32),
        deviceId = "e".repeat(32),
        deviceSecret = "C".repeat(43),
    )

    @Before
    fun setUp() {
        SecureTokenStore.resetCacheForTest()
    }

    @Test
    fun migrationFrom081PreservesPairingAndQuarantinesLegacyHosts() {
        val legacyHosts = listOf("169.254.4.3", "fe80::1", "127.0.0.1", "::1")
        for (host in listOf("192.0.2.34") + legacyHosts) {
            SecureTokenStore.resetCacheForTest()
            val backend = InMemoryAesBackend()
            backend.seedEncrypted("installation", "install-fixture-1")
            backend.seedEncrypted("pairing_namespaces", JSONObject().put(pin, "agentrelay:$pin").toString())
            backend.seedEncrypted("pairing_route_modes", JSONObject().put(pin, "relay").toString())

            val oldRelays = JSONArray()
                .put(validRelay.toJson())
                .put(validRelay.copy(id = "old").toJson().put("host", host))
            val oldKnown = JSONArray()
                .put(validRelay.copy(id = "old-known").toJson().put("host", host))
            val record = JSONObject()
                .put("name", "fixture-pc")
                .put("issuedAt", 1234L)
                .put("cookie", "codex_remote_session=TEST_COOKIE")
                .put("fingerprint", pin)
                .put("origin", "https://192.168.1.23:4547")
                .put("lanUrls", JSONArray().put("https://192.168.1.23:4547"))
                .put("relays", oldRelays)
                .put("knownRelays", oldKnown)
                .put("relayRouteId", "old")
            backend.seedEncrypted("session", record.toString())

            val store = SecureTokenStore(backend, "test-$host")
            val session = store.session()

            // Production entrypoint MUST preserve pairing and installation for all hosts!
            assertNotNull("Session must be preserved for legacy host $host", session)
            assertNull("recoveryReason must remain null for legacy host $host", store.recoveryReason())
            assertEquals("install-fixture-1", store.installId())
            assertEquals("codex_remote_session=TEST_COOKIE", session!!.cookie)
            assertEquals(pin, session.fingerprint)
            assertEquals(listOf("https://192.168.1.23:4547/"), session.lanUrls)
            assertTrue("installation key must remain intact", "installation" in backend.raw)
            assertTrue("pairing_namespaces must remain intact", "pairing_namespaces" in backend.raw)
            assertTrue("pairing_route_modes must remain intact", "pairing_route_modes" in backend.raw)
            assertEquals(0, backend.deleteKeyCalls)

            if (host == "192.0.2.34") {
                assertEquals(2, session.relays.size)
                assertEquals("old", session.relayRoute?.id)
                assertTrue(session.quarantinedRelays.isEmpty())
            } else {
                // Only the legacy disallowed host is isolated; active reference is cleared; valid sibling remains.
                assertEquals(listOf("live"), session.relays.map { it.id })
                assertNull("Active relayRoute pointing to quarantined id must be cleared", session.relayRoute)
                assertTrue("knownRelays must exclude legacy host", session.knownRelays.isEmpty())
                assertEquals(setOf("old", "old-known"), session.quarantinedRelays.map { it.id }.toSet())
                assertTrue(
                    "phoneCandidates must never dial quarantined legacy host",
                    phoneCandidates(session).none { it.relayRoute?.id == "old" },
                )
            }
        }
    }

    @Test
    fun allRoutesQuarantinedPreservesPairingAcrossRestartsAndRePair() {
        val backend = InMemoryAesBackend()
        backend.seedEncrypted("installation", "install-all-legacy")
        backend.seedEncrypted("pairing_namespaces", JSONObject().put(pin, "stable-ns-01").toString())

        val onlyLegacy = JSONArray().put(validRelay.copy(id = "only-old").toJson().put("host", "127.0.0.1"))
        val record = JSONObject()
            .put("name", "relay-only-pc")
            .put("issuedAt", 5678L)
            .put("cookie", "codex_remote_session=KEEP_ME")
            .put("fingerprint", pin)
            .put("origin", RELAY_SYNTHETIC_ORIGIN)
            .put("identityOrigin", "stable-ns-01")
            .put("lanUrls", JSONArray())
            .put("relays", onlyLegacy)
            .put("relayRouteId", "only-old")
            .put("routeMode", "relay")
        backend.seedEncrypted("session", record.toString())

        // Restart 1
        val store1 = SecureTokenStore(backend, "restart-1")
        val s1 = store1.session()
        assertNotNull(s1)
        requireSecurePhoneSession(s1!!)
        assertEquals("codex_remote_session=KEEP_ME", s1.cookie)
        assertTrue(s1.relays.isEmpty())
        assertNull(s1.relayRoute)
        assertEquals(1, s1.quarantinedRelays.size)
        assertTrue(phoneCandidates(s1).isEmpty())

        // Switch routeMode while offline & restart 2
        store1.saveSession(s1.copy(routeMode = PhoneRouteMode.AUTO))
        SecureTokenStore.resetCacheForTest()
        val store2 = SecureTokenStore(backend, "restart-2")
        val s2 = store2.session()
        assertNotNull(s2)
        assertEquals(PhoneRouteMode.AUTO, s2!!.routeMode)
        assertEquals("codex_remote_session=KEEP_ME", s2.cookie)
        assertEquals(1, s2.quarantinedRelays.size)

        // Re-pair with same PC certificate adopts existing stable namespace & clears quarantined list
        val updated = store2.savePairedSession(
            GatewaySession(
                name = "relay-only-pc",
                origin = RELAY_SYNTHETIC_ORIGIN,
                cookie = "codex_remote_session=NEW_COOKIE",
                issuedAt = 9999L,
                fingerprint = pin,
                relays = listOf(validRelay),
                relayRoute = validRelay,
            ),
        )
        assertEquals("stable-ns-01", updated.identityOrigin)
        assertTrue(updated.quarantinedRelays.isEmpty())
        assertEquals(listOf("live"), updated.relays.map { it.id })
    }

    @Test
    fun newQrValidationStillRejectsLegacyDisallowedHosts() {
        for (host in listOf("169.254.4.3", "fe80::1", "127.0.0.1", "::1")) {
            val payload = JSONObject()
                .put("fingerprint", pin)
                .put("urls", JSONArray())
                .put("lanUrls", JSONArray())
                .put("relays", JSONArray().put(validRelay.toJson().put("host", host)))
            val result = runCatching { readPhoneRoutes(payload, name = "pc") }
            assertTrue("New QR must still reject $host", result.isFailure)
        }
    }

    @Test
    fun realKeystoreDecryptionFailureStillTriggersPairingUnreadableRecovery() {
        val backend = InMemoryAesBackend()
        backend.seedEncrypted("installation", "install-lost-key")
        backend.seedEncrypted("pairing_namespaces", JSONObject().put(pin, "ns-1").toString())
        backend.seedEncrypted(
            "session",
            JSONObject()
                .put("name", "pc")
                .put("origin", "https://192.168.1.10:4547")
                .put("cookie", "codex_remote_session=ABC")
                .put("issuedAt", 100L)
                .put("fingerprint", pin)
                .toString(),
        )
        // Simulate hardware key lost after D2D backup restore
        backend.masterKey = null

        val store = SecureTokenStore(backend, "lost-key")
        assertNull(store.session())
        assertEquals("PAIRING_UNREADABLE", store.recoveryReason())
        assertEquals(setOf("recovery_reason"), backend.raw.keys)
        assertEquals(1, backend.deleteKeyCalls)
    }

    @Test
    fun explicitUserUnpairClearsSessionAndPairingNamespaces() {
        val backend = InMemoryAesBackend()
        val store = SecureTokenStore(backend, "user-forget")
        val installBefore = store.installId()
        store.savePairedSession(
            GatewaySession(
                name = "pc",
                origin = "https://192.168.1.10:4547",
                cookie = "codex_remote_session=XYZ",
                issuedAt = 200L,
                fingerprint = pin,
                lanUrls = listOf("https://192.168.1.10:4547"),
            ),
        )
        assertNotNull(store.session())

        store.clearSession(forgetPairing = true)
        assertNull(store.session())
        assertNull(store.recoveryReason())
        assertEquals(installBefore, store.installId())
        assertFalse("pairing_namespaces" in backend.raw)
        assertFalse("pairing_route_modes" in backend.raw)
    }

    @Test
    fun sharedConformanceVectorsMatchAndroidHostValidator() {
        val fixture = locateConformanceFixture()
        assertNotNull("relay-conformance-vectors.json must be discoverable", fixture)
        val json = JSONObject(fixture!!.readText(Charsets.UTF_8))
        val hosts = json.getJSONArray("hostValidation")
        assertTrue(hosts.length() >= 19)
        for (i in 0 until hosts.length()) {
            val row = hosts.getJSONObject(i)
            val host = row.getString("host")
            val expectedProd = row.getBoolean("expectedProd")
            val expectedLoopback = row.getBoolean("expectedAllowLoopback")
            assertEquals("prod host=$host", expectedProd, isValidRelayHost(host, allowLoopback = false))
            assertEquals("loopback host=$host", expectedLoopback, isValidRelayHost(host, allowLoopback = true))
        }
    }

    private fun locateConformanceFixture(): File? {
        val rel = "gateway/src/shared/__fixtures__/relay-conformance-vectors.json"
        var dir: File? = File(System.getProperty("user.dir")).canonicalFile
        repeat(8) {
            val candidate = dir?.let { File(it, rel) }
            if (candidate != null && candidate.isFile) return candidate
            dir = dir?.parentFile
        }
        return null
    }
}
