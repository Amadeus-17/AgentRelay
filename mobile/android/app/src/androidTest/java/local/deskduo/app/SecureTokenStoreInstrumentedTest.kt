package local.deskduo.app

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Uses unique preference files and aliases; never changes the installed app's pairing. */
@RunWith(AndroidJUnit4::class)
class SecureTokenStoreInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun identity() = "agentrelay.security.test." + UUID.randomUUID()
    private fun cleanup(name: String) {
        context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear().commit()
        KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(name) }
    }

    @Test fun concurrentInstancesCreateOnlyOneInstallationAndUsableKey() {
        val name = identity()
        val workers = Executors.newFixedThreadPool(8)
        try {
            val tasks = (1..32).map { workers.submit<String> { SecureTokenStore(context, name, name).installId() } }
            val ids = tasks.map { it.get(20, TimeUnit.SECONDS) }.toSet()
            assertEquals(1, ids.size)
            val session = GatewaySession("Synthetic", "https://fixture.ts.net:4546/", "id=synthetic", 1,
                fingerprint = "a".repeat(64))
            SecureTokenStore(context, name, name).saveSession(session)
            assertEquals(session, SecureTokenStore(context, name, name).session())
        } finally { workers.shutdownNow(); cleanup(name) }
    }

    @Test fun phonePreferencesFollowThePairedCertificateAndClearWithExplicitForget() {
        val name = identity()
        try {
            val first = "a".repeat(64)
            val second = "b".repeat(64)
            val store = SecureTokenStore(context, name, name)
            val saved = store.savePairedSession(GatewaySession("Synthetic", "https://fixture.ts.net:4546/",
                "id=synthetic", 1, fingerprint = first, routeMode = PhoneRouteMode.TAILSCALE_ONLY,
                routePolicy = ComputerRoutePolicy(1, true, true, "auto")))
            assertEquals(saved, SecureTokenStore(context, name, name).session())
            assertEquals(PhoneRouteMode.FOLLOW, store.routeModeFor(second))
            store.savePairedSession(saved.copy(fingerprint = second, routeMode = PhoneRouteMode.LAN_ONLY))
            assertEquals(PhoneRouteMode.TAILSCALE_ONLY, store.routeModeFor(first))
            store.clearSession()
            assertEquals(PhoneRouteMode.LAN_ONLY, store.routeModeFor(second))
            store.clearSession(forgetPairing = true)
            assertEquals(PhoneRouteMode.FOLLOW, store.routeModeFor(second))
            assertEquals(PhoneRouteMode.FOLLOW, store.routeModeFor(first))
        } finally { cleanup(name) }
    }

    @Test fun copiedCiphertextWithoutItsHardwareKeyRecoversAndCanPairAgain() {
        val old = identity(); val restored = identity()
        try {
            val session = GatewaySession("Synthetic", "https://fixture.ts.net:4546/", "id=synthetic", 1,
                fingerprint = "a".repeat(64))
            SecureTokenStore(context, old, old).apply { installId(); saveSession(session) }
            val ciphertext = context.getSharedPreferences(old, Context.MODE_PRIVATE).getString("session", null)
            context.getSharedPreferences(restored, Context.MODE_PRIVATE).edit().putString("session", ciphertext).commit()
            val recovered = SecureTokenStore(context, restored, restored)
            assertNull(recovered.session())
            assertEquals("PAIRING_UNREADABLE", recovered.recoveryReason())
            recovered.clearSession()
            assertNull(recovered.session())
            assertNotNull(recovered.installId())
            recovered.saveSession(session.copy(cookie = "id=new-synthetic"))
            assertEquals("id=new-synthetic", recovered.session()?.cookie)
        } finally { cleanup(old); cleanup(restored) }
    }
}
