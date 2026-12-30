package local.deskduo.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class QuarantinedRelayEndpoint(
    val id: String,
    val name: String,
    val rawHost: String,
    val port: Int,
    val reason: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("name", name)
        .put("host", rawHost)
        .put("port", port)
        .put("reason", reason)

    companion object {
        fun fromStoredJson(json: JSONObject, fallbackIndex: Int, reason: String = "invalid_host"): QuarantinedRelayEndpoint {
            val id = json.optString("id").trim().ifEmpty { "legacy-$fallbackIndex" }
            val host = json.optString("host").trim()
            val name = json.optString("name").trim().ifEmpty { host.ifEmpty { id } }
            val port = json.optInt("port", 443)
            val storedReason = json.optString("reason").trim().ifEmpty { reason }
            return QuarantinedRelayEndpoint(
                id = id,
                name = name,
                rawHost = host,
                port = port,
                reason = storedReason,
            )
        }
    }
}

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
    val relays: List<RelayEndpoint> = emptyList(),
    val relayRoute: RelayEndpoint? = null,
    val knownRelays: List<RelayEndpoint> = emptyList(),
    val quarantinedRelays: List<QuarantinedRelayEndpoint> = emptyList(),
)

/**
 * Storage & encryption boundary so production uses SharedPreferences + AndroidKeyStore
 * while JVM unit tests can exercise the real SecureTokenStore parsing/recovery code paths.
 */
internal interface TokenStoreBackend {
    fun getRaw(key: String): String?
    fun putRaw(key: String, value: String): Boolean
    fun removeAndPut(removeKeys: Collection<String>, putValues: Map<String, String> = emptyMap()): Boolean
    fun encrypt(field: String, plaintext: String): String
    fun decrypt(field: String, encoded: String): String
    fun deleteMasterKey()
}

private class AndroidKeyStoreTokenBackend(
    context: Context,
    preferencesName: String,
    private val keyAlias: String,
) : TokenStoreBackend {
    private val prefs = context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE)

    override fun getRaw(key: String): String? = prefs.getString(key, null)

    override fun putRaw(key: String, value: String): Boolean =
        prefs.edit().putString(key, value).commit()

    override fun removeAndPut(removeKeys: Collection<String>, putValues: Map<String, String>): Boolean {
        val editor = prefs.edit()
        for (key in removeKeys) editor.remove(key)
        for ((k, v) in putValues) editor.putString(k, v)
        return editor.commit()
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

    override fun encrypt(field: String, plaintext: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        val cipherText = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        require(cipher.iv.size == 12) { "Invalid AES-GCM IV" }
        return Base64.encodeToString(cipher.iv + cipherText, Base64.NO_WRAP)
    }

    override fun decrypt(field: String, encoded: String): String {
        val bytes = Base64.decode(encoded, Base64.NO_WRAP)
        require(bytes.size >= 28 && bytes.size <= 16 * 1024)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8)
    }

    override fun deleteMasterKey() {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        runCatching { store.deleteEntry(keyAlias) }
    }
}

private fun parseSafeOrigin(raw: String?): okhttp3.HttpUrl? {
    val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val url = trimmed.toHttpUrlOrNull() ?: return null
    if (!url.isHttps) return null
    if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.encodedPath != "/" ||
        url.query != null || url.fragment != null
    ) return null
    return url
}

private fun parseStoredLanUrl(raw: String?): String? {
    val url = parseSafeOrigin(raw) ?: return null
    return if (isPrivateIp(url.host)) url.toString() else null
}

private fun parseStoredTailnetOrigin(raw: String?): String? {
    val url = parseSafeOrigin(raw) ?: return null
    return if (isMagicDns(url.host) || isTailnetIp(url.host)) url.toString() else null
}

private fun parseRelayListPerItem(
    array: JSONArray?,
    allowLoopback: Boolean,
    quarantinedOut: MutableList<QuarantinedRelayEndpoint>,
    quarantinedIds: MutableSet<String>,
): List<RelayEndpoint> {
    if (array == null) return emptyList()
    val valid = mutableListOf<RelayEndpoint>()
    val seenIds = mutableSetOf<String>()
    val count = minOf(array.length(), MAX_RELAYS)
    for (index in 0 until count) {
        val item = array.optJSONObject(index)
        if (item == null) {
            val id = "legacy-invalid-$index"
            if (quarantinedIds.add(id)) {
                quarantinedOut.add(QuarantinedRelayEndpoint(id, id, "", 0, "invalid_entry"))
            }
            continue
        }
        val parsed = try {
            RelayEndpoint.fromJson(item, allowLoopback = allowLoopback)
        } catch (_: IllegalArgumentException) {
            val q = QuarantinedRelayEndpoint.fromStoredJson(item, index, "invalid_host")
            if (quarantinedIds.add(q.id)) quarantinedOut.add(q)
            null
        } catch (_: JSONException) {
            val q = QuarantinedRelayEndpoint.fromStoredJson(item, index, "invalid_entry")
            if (quarantinedIds.add(q.id)) quarantinedOut.add(q)
            null
        }
        if (parsed != null && seenIds.add(parsed.id)) {
            valid.add(parsed)
        }
    }
    return valid
}

/**
 * Separates core pairing identity parsing from per-item candidate route validation.
 * Only structurally unreadable root JSON or missing core identity throws JSONException;
 * legacy/incompatible individual routes are quarantined without discarding pairing identity.
 */
internal fun parseStoredGatewaySession(
    json: JSONObject,
    allowLoopback: Boolean = false,
): GatewaySession {
    val name = json.getString("name")
    val origin = json.getString("origin")
    val cookie = json.getString("cookie")
    val issuedAt = json.getLong("issuedAt")
    val fingerprint = json.optString("fingerprint").takeIf { it.isNotEmpty() }
    val identityOrigin = json.optString("identityOrigin").takeIf { it.isNotEmpty() }

    val quarantined = mutableListOf<QuarantinedRelayEndpoint>()
    val quarantinedIds = mutableSetOf<String>()
    json.optJSONArray("quarantinedRelays")?.let { existing ->
        for (i in 0 until minOf(existing.length(), MAX_RELAYS)) {
            existing.optJSONObject(i)?.let { obj ->
                val q = QuarantinedRelayEndpoint.fromStoredJson(obj, i)
                if (quarantinedIds.add(q.id)) quarantined.add(q)
            }
        }
    }

    val relays = parseRelayListPerItem(json.optJSONArray("relays"), allowLoopback, quarantined, quarantinedIds)
    val knownRelays = parseRelayListPerItem(json.optJSONArray("knownRelays"), allowLoopback, quarantined, quarantinedIds)
    val relayRouteId = json.optString("relayRouteId").takeIf { it.isNotEmpty() }
    // Active reference is automatically cleared when the previously selected relay was quarantined.
    val relayRoute = relayRouteId?.let { id -> relays.firstOrNull { it.id == id } }

    val lanUrls = json.optJSONArray("lanUrls")?.let { urls ->
        (0 until minOf(urls.length(), 12))
            .mapNotNull { idx -> parseStoredLanUrl(urls.optString(idx)) }
            .distinct()
    } ?: emptyList()
    val lanRoute = parseStoredLanUrl(json.optString("lanRoute").takeIf { it.isNotEmpty() })
    val tailnetOrigin = parseStoredTailnetOrigin(json.optString("tailnetOrigin").takeIf { it.isNotEmpty() })
    val fallbackIp = json.optString("fallbackIp").takeIf { it.isNotEmpty() && isTailnetIp(it) }
    val useFallback = json.optBoolean("useFallback")
    val routeMode = PhoneRouteMode.parse(json.optString("routeMode")) ?: PhoneRouteMode.FOLLOW
    val routePolicy = runCatching { ComputerRoutePolicy.from(json) }.getOrNull()

    return GatewaySession(
        name = name,
        origin = origin,
        cookie = cookie,
        issuedAt = issuedAt,
        fallbackIp = fallbackIp,
        useFallback = useFallback,
        identityOrigin = identityOrigin,
        tailnetOrigin = tailnetOrigin,
        lanUrls = lanUrls,
        fingerprint = fingerprint,
        lanRoute = lanRoute,
        routeMode = routeMode,
        routePolicy = routePolicy,
        relays = relays,
        relayRoute = relayRoute,
        knownRelays = knownRelays,
        quarantinedRelays = quarantined,
    )
}

/** One lock covers every store instance: Android Keystore aliases are process-wide. */
internal class SecureTokenStore internal constructor(
    private val backend: TokenStoreBackend,
    private val cacheScope: String,
    private val allowLoopback: Boolean = false,
) {
    constructor(
        context: Context,
        preferencesName: String = "deskduo_gateway",
        keyAlias: String = "deskduo.gateway.v1",
    ) : this(
        backend = AndroidKeyStoreTokenBackend(context, preferencesName, keyAlias),
        cacheScope = "$preferencesName:$keyAlias",
        allowLoopback = false,
    )

    fun installId(): String = synchronized(lock) {
        val existing = decryptRecoverable("installation")
        if (existing != null) return@synchronized existing
        val bytes = ByteArray(32).also(SecureRandom()::nextBytes)
        val id = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        save("installation", id)
        id
    }

    fun session(): GatewaySession? = synchronized(lock) {
        val stored = backend.getRaw("session") ?: return@synchronized null
        if (cacheScope == cachedScope && stored == cachedCiphertext) return@synchronized cachedSession
        // Step 1: Decrypt ciphertext. Only cryptographic/envelope failure triggers PAIRING_UNREADABLE.
        val plaintext = decryptRecoverable("session") ?: return@synchronized null
        // Step 2: Parse root identity and migrate/quarantine candidate routes per item.
        val json = try {
            JSONObject(plaintext)
        } catch (_: JSONException) {
            recoverUnreadable()
            return@synchronized null
        }
        val parsed = try {
            parseStoredGatewaySession(json, allowLoopback = allowLoopback)
        } catch (_: JSONException) {
            recoverUnreadable()
            return@synchronized null
        }
        cachedScope = cacheScope
        cachedCiphertext = stored
        cachedSession = parsed
        parsed
    }

    fun recoveryReason(): String? = synchronized(lock) { backend.getRaw("recovery_reason") }

    // Store settings by paired certificate, never by an IP that may be recycled by DHCP.
    fun routeModeFor(pin: String): PhoneRouteMode = synchronized(lock) {
        session()?.takeIf { it.fingerprint == pin }?.routeMode
            ?: PhoneRouteMode.parse(knownModes().optString(pin)) ?: PhoneRouteMode.FOLLOW
    }

    private fun knownModes(): JSONObject =
        decryptRecoverable("pairing_route_modes")?.let { raw ->
            runCatching { JSONObject(raw) }.getOrNull()
        } ?: JSONObject()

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
        val remembered = decryptRecoverable("pairing_namespaces")?.let { raw ->
            runCatching { JSONObject(raw) }.getOrNull()
        } ?: JSONObject()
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
        redeemed.copy(identityOrigin = stable, quarantinedRelays = emptyList()).also(::saveSession)
    }

    fun saveSession(session: GatewaySession) = synchronized(lock) {
        val relaysJson = JSONArray().apply { session.relays.forEach { put(it.toJson()) } }
        val knownRelaysJson = JSONArray().apply { session.knownRelays.forEach { put(it.toJson()) } }
        val payload = JSONObject()
            .put("name", session.name).put("origin", session.origin).put("cookie", session.cookie)
            .put("issuedAt", session.issuedAt).put("fallbackIp", session.fallbackIp).put("useFallback", session.useFallback)
            .put("identityOrigin", session.identityOrigin).put("tailnetOrigin", session.tailnetOrigin)
            .put("lanUrls", JSONArray(session.lanUrls)).put("fingerprint", session.fingerprint)
            .put("lanRoute", session.lanRoute)
            .put("routeMode", session.routeMode.wire).put("routePolicy", session.routePolicy?.json())
            .put("relays", relaysJson)
            .put("knownRelays", knownRelaysJson)
            .put("relayRouteId", session.relayRoute?.id)
        if (session.quarantinedRelays.isNotEmpty()) {
            val quarantinedJson = JSONArray().apply { session.quarantinedRelays.forEach { put(it.toJson()) } }
            payload.put("quarantinedRelays", quarantinedJson)
        }
        save("session", payload.toString())
        check(backend.removeAndPut(listOf("recovery_reason")))
        cachedScope = cacheScope
        cachedCiphertext = backend.getRaw("session")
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
        val toRemove = mutableListOf("session", "recovery_reason")
        if (forgetPairing) {
            toRemove.add("pairing_namespaces")
            toRemove.add("pairing_route_modes")
        }
        check(backend.removeAndPut(toRemove))
        cachedCiphertext = null
        cachedSession = null
    }

    private fun decryptRecoverable(field: String): String? {
        val stored = backend.getRaw(field) ?: return null
        return try {
            backend.decrypt(field, stored)
        } catch (_: GeneralSecurityException) {
            recoverUnreadable(); null
        } catch (_: ProviderException) {
            recoverUnreadable(); null
        } catch (_: IllegalArgumentException) {
            recoverUnreadable(); null
        }
    }

    private fun recoverUnreadable() {
        cachedCiphertext = null
        cachedSession = null
        // The hardware key may not have survived D2D transfer. Never leave reset behind decryption.
        check(
            backend.removeAndPut(
                removeKeys = listOf("session", "installation", "pairing_namespaces", "pairing_route_modes"),
                putValues = mapOf("recovery_reason" to "PAIRING_UNREADABLE"),
            ),
        )
        backend.deleteMasterKey()
    }

    private fun save(field: String, value: String) {
        val encoded = backend.encrypt(field, value)
        check(backend.putRaw(field, encoded))
    }

    companion object {
        private var cachedScope: String? = null
        private val lock = Any()
        private var cachedCiphertext: String? = null
        private var cachedSession: GatewaySession? = null

        internal fun resetCacheForTest() = synchronized(lock) {
            cachedScope = null
            cachedCiphertext = null
            cachedSession = null
        }
    }
}
