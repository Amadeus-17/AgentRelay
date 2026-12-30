package local.deskduo.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import org.json.JSONArray
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class GatewaySession(
    val name: String,
    val origin: String,
    val cookie: String,
    val issuedAt: Long,
    val fallbackIp: String? = null,
    val useFallback: Boolean = false,
    val identityOrigin: String? = null,
    val tailnetOrigin: String? = null,
    val lanUrls: List<String> = emptyList(),
    val fingerprint: String? = null,
    val lanRoute: String? = null,
    val routeMode: PhoneRouteMode = PhoneRouteMode.FOLLOW,
    val routePolicy: ComputerRoutePolicy? = null,
)

/** One lock covers every store instance: Android Keystore aliases are process-wide. */
internal class SecureTokenStore(
    context: Context,
    private val preferencesName: String = "deskduo_gateway",
    private val keyAlias: String = "deskduo.gateway.v1",
) {
    private val prefs = context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE)
    private val cacheScope = preferencesName + ":" + keyAlias

    fun installId(): String = synchronized(lock) {
        val existing = recoverable { load("installation") }
        if (existing != null) return@synchronized existing
        val bytes = ByteArray(32).also(SecureRandom()::nextBytes)
        val id = Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
        save("installation", id)
        id
    }

    fun session(): GatewaySession? = synchronized(lock) {
        val stored = prefs.getString("session", null) ?: return@synchronized null
        if (cacheScope == cachedScope && stored == cachedCiphertext) return@synchronized cachedSession
        recoverable {
            val json = JSONObject(load("session") ?: return@recoverable null)
            GatewaySession(
                json.getString("name"), json.getString("origin"), json.getString("cookie"), json.getLong("issuedAt"),
                json.optString("fallbackIp").takeIf { it.isNotEmpty() }, json.optBoolean("useFallback"),
                json.optString("identityOrigin").takeIf { it.isNotEmpty() },
                json.optString("tailnetOrigin").takeIf { it.isNotEmpty() },
                json.optJSONArray("lanUrls")?.let { urls -> (0 until urls.length()).map(urls::getString) } ?: emptyList(),
                json.optString("fingerprint").takeIf { it.isNotEmpty() },
                json.optString("lanRoute").takeIf { it.isNotEmpty() },
                PhoneRouteMode.parse(json.optString("routeMode")) ?: PhoneRouteMode.FOLLOW,
                ComputerRoutePolicy.from(json),
            ).also { cachedScope = cacheScope; cachedCiphertext = stored; cachedSession = it }
        }
    }

    fun recoveryReason(): String? = synchronized(lock) { prefs.getString("recovery_reason", null) }

    // Store settings by paired certificate, never by an IP that may be recycled by DHCP.
    fun routeModeFor(pin: String): PhoneRouteMode = synchronized(lock) {
        session()?.takeIf { it.fingerprint == pin }?.routeMode
            ?: PhoneRouteMode.parse(knownModes().optString(pin)) ?: PhoneRouteMode.FOLLOW
    }

    private fun knownModes(): JSONObject =
        recoverable { load("pairing_route_modes")?.let(::JSONObject) } ?: JSONObject()

    private fun rememberMode(session: GatewaySession) {
        val pin = session.fingerprint ?: return
        val modes = knownModes()
        if (session.routeMode == PhoneRouteMode.FOLLOW) modes.remove(pin)
        else modes.put(pin, session.routeMode.wire)
        val known = knownPairings()
        val retained = JSONObject()
        (known.keys + pin).toList().takeLast(32).forEach { key ->
            if (modes.has(key)) retained.put(key, modes.getString(key))
        }
        save("pairing_route_modes", retained.toString())
    }

    private fun knownPairings(): LinkedHashMap<String, String> {
        val remembered = recoverable { load("pairing_namespaces")?.let(::JSONObject) } ?: JSONObject()
        val known = linkedMapOf<String, String>()
        remembered.keys().forEach { pin -> remembered.optString(pin).takeIf { it.isNotEmpty() }?.let { known[pin] = it } }
        return known
    }

    private fun rememberPairings(known: Map<String, String>) {
        save("pairing_namespaces", JSONObject(known.entries.toList().takeLast(32).associate { it.toPair() }).toString())
    }

    fun savePairedSession(redeemed: GatewaySession): GatewaySession = synchronized(lock) {
        val previousSession = session()
        val previous = pairingAssociation(previousSession)
        previousSession?.let(::rememberMode)
        val known = knownPairings()
        if (previous != null) known[previous.first] = previous.second
        val pin = requireNotNull(redeemed.fingerprint)
        val stable = pairingNamespace(pin, known)
        known.remove(pin)
        known[pin] = stable
        rememberPairings(known)
        // Drafts, image blobs, model preferences and dispatch markers use this
        // stable namespace. Adopting it in one save preserves all of them.
        redeemed.copy(identityOrigin = stable).also(::saveSession)
    }

    fun saveSession(session: GatewaySession) = synchronized(lock) {
        save("session", JSONObject()
            .put("name", session.name).put("origin", session.origin).put("cookie", session.cookie)
            .put("issuedAt", session.issuedAt).put("fallbackIp", session.fallbackIp).put("useFallback", session.useFallback)
            .put("identityOrigin", session.identityOrigin).put("tailnetOrigin", session.tailnetOrigin)
            .put("lanUrls", JSONArray(session.lanUrls)).put("fingerprint", session.fingerprint)
            .put("lanRoute", session.lanRoute)
            .put("routeMode", session.routeMode.wire).put("routePolicy", session.routePolicy?.json()).toString())
        check(prefs.edit().remove("recovery_reason").commit())
        cachedScope = cacheScope
        cachedCiphertext = prefs.getString("session", null)
        cachedSession = session
    }

    /** Reset is deliberately independent of decrypting any previous credential. */
    fun clearSession(forgetPairing: Boolean = false) = synchronized(lock) {
        if (!forgetPairing) pairingAssociation(session())?.let { (pin, stable) ->
            runCatching {
                session()?.let(::rememberMode)
                val known = knownPairings()
                known.remove(pin)
                known[pin] = stable
                rememberPairings(known)
            }
        }
        val change = prefs.edit().remove("session").remove("recovery_reason")
        if (forgetPairing) change.remove("pairing_namespaces").remove("pairing_route_modes")
        check(change.commit())
        cachedCiphertext = null
        cachedSession = null
    }

    private fun <T> recoverable(read: () -> T?): T? = try { read() } catch (_: java.security.GeneralSecurityException) {
        recoverUnreadable(); null
    } catch (_: java.security.ProviderException) {
        recoverUnreadable(); null
    } catch (_: IllegalArgumentException) {
        recoverUnreadable(); null
    } catch (_: org.json.JSONException) {
        recoverUnreadable(); null
    }

    private fun recoverUnreadable() {
        cachedCiphertext = null
        cachedSession = null
        // The hardware key may not have survived D2D transfer. Never leave reset behind decryption.
        check(prefs.edit().remove("session").remove("installation").remove("pairing_namespaces")
            .remove("pairing_route_modes").putString("recovery_reason", "PAIRING_UNREADABLE").commit())
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        runCatching { store.deleteEntry(keyAlias) }
    }

    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        if (!create) throw java.security.UnrecoverableKeyException("Pairing key is missing")
        val parameters = KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(parameters) }.generateKey()
    }

    private fun save(field: String, value: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        val cipherText = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        require(cipher.iv.size == 12) { "Invalid AES-GCM IV" }
        val encoded = Base64.encodeToString(cipher.iv + cipherText, Base64.NO_WRAP)
        check(prefs.edit().putString(field, encoded).commit())
    }

    private fun load(field: String): String? {
        val stored = prefs.getString(field, null) ?: return null
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        require(bytes.size >= 28 && bytes.size <= 16 * 1024)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8)
    }

    companion object {
        private var cachedScope: String? = null
        private val lock = Any()
        private var cachedCiphertext: String? = null
        private var cachedSession: GatewaySession? = null
    }
}
