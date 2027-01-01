package local.deskduo.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.util.UUID
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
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
    val certSha256: String? = null,
    val computerId: String = "",
    val alias: String = "",
    val expired: Boolean = false,
    val connectionVersion: Long = 0,
    val migrated: Boolean = false,
)

/** One lock covers every store instance: Android Keystore aliases are process-wide. */
internal class SecureTokenStore(context: Context) {
    private val prefs = context.getSharedPreferences("deskduo_gateway", Context.MODE_PRIVATE)
    private val keyAlias = "deskduo.gateway.v1"

    fun installId(): String = synchronized(lock) {
        decryptRecoverable("installation")?.let { return@synchronized it }
        val bytes = ByteArray(32).also(SecureRandom()::nextBytes)
        val id = Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
        save("installation", id)
        id
    }

    // The encrypted computer.* records are the index. Only opaque ids are stored in clear.
    private fun migrate() {
        if (!prefs.contains("session")) return
        if (!prefs.contains(ACTIVE)) {
            val old = decryptRecoverable("session") ?: error("无法读取原配对，已保留原记录。")
            val id = UUID.randomUUID().toString()
            val migrated = decodeSession(old, id).copy(migrated = true)
            commitActive(migrated)
        }
        val id = prefs.getString(ACTIVE, null) ?: return
        val verified = decryptRecoverable(recordKey(id)) ?: error("无法核验迁移结果")
        decodeSession(verified, id)
        check(prefs.edit().remove("session").commit())
    }

    private fun load(id: String): GatewaySession? {
        val field = recordKey(id)
        val encrypted = prefs.getString(field, null) ?: return null
        cache[id]?.takeIf { it.first == encrypted }?.let { return it.second }
        val decoded = runCatching { decodeSession(decryptRecoverable(field) ?: return null, id) }.getOrNull()
            ?: return null
        cache[id] = encrypted to decoded
        return decoded
    }

    fun computers(): List<GatewaySession> = synchronized(lock) {
        migrate()
        prefs.all.keys.filter { it.startsWith(PREFIX) }.sorted().mapNotNull { load(it.removePrefix(PREFIX)) }
    }

    fun version(): Long = prefs.getLong(VERSION, 0L)

    fun active(): GatewaySession? = synchronized(lock) {
        migrate()
        prefs.getString(ACTIVE, null)?.let(::load)
    }

    fun session(): GatewaySession? = active()?.takeUnless { it.expired }

    private fun commitActive(value: GatewaySession): GatewaySession {
        val next = value.copy(connectionVersion = prefs.getLong(VERSION, 0L) + 1)
        val field = recordKey(next.computerId)
        check(prefs.edit().putString(field, encrypt(field, encodeSession(next)))
            .putString(ACTIVE, next.computerId).putLong(VERSION, next.connectionVersion).commit())
        return next
    }

    fun pair(value: GatewaySession): GatewaySession = synchronized(lock) {
        val previous = computers().find { it.origin == value.origin }
        commitActive(value.copy(computerId = previous?.computerId ?: UUID.randomUUID().toString(),
            alias = previous?.alias.orEmpty()))
    }

    fun select(id: String): GatewaySession = synchronized(lock) {
        migrate()
        commitActive(requireNotNull(load(id)))
    }

    fun rename(id: String, name: String) = synchronized(lock) {
        require(name.isNotBlank() && name.length <= 60 && name.none { it.isISOControl() })
        saveRecord(requireNotNull(load(id)).copy(alias = name))
    }

    fun saveSession(session: GatewaySession) = synchronized(lock) {
        val current = requireNotNull(active())
        check(current.sameConnection(session))
        saveRecord(session.copy(alias = current.alias))
    }

    private fun saveRecord(value: GatewaySession) = save(recordKey(value.computerId), encodeSession(value))

    fun expire() = synchronized(lock) {
        active()?.let { commitActive(it.copy(expired = true, cookie = "")) }
    }

    fun remove(id: String) = synchronized(lock) {
        val replacement = computers().filter { it.computerId != id }.minByOrNull { it.expired }
        val editor = prefs.edit().remove(recordKey(id))
        if (prefs.getString(ACTIVE, null) == id) {
            val version = prefs.getLong(VERSION, 0L) + 1
            editor.putLong(VERSION, version).putString(ACTIVE, replacement?.computerId)
            if (replacement != null) {
                val field = recordKey(replacement.computerId)
                editor.putString(field, encrypt(field, encodeSession(replacement.copy(connectionVersion = version))))
            }
        }
        check(editor.commit())
        cache.remove(id)
    }

    private fun key(create: Boolean): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        if (!create) throw java.security.UnrecoverableKeyException("Pairing key is missing")
        val parameters = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build()
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(parameters)
        return generator.generateKey()
    }

    private fun save(field: String, value: String) {
        check(prefs.edit().putString(field, encrypt(field, value)).commit())
    }

    private fun encrypt(field: String, value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        val cipherText = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        require(cipher.iv.size == 12) { "Invalid AES-GCM IV" }
        val encoded = Base64.encodeToString(cipher.iv + cipherText, Base64.NO_WRAP)
        return encoded
    }

    private fun decryptRecoverable(field: String): String? {
        val stored = prefs.getString(field, null) ?: return null
        return try {
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            require(bytes.size >= 28 && bytes.size <= 16 * 1024)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
            cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8)
        } catch (_: GeneralSecurityException) {
            null
        } catch (_: ProviderException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    companion object {
        private val lock = Any()
        private const val ACTIVE = "activeComputerId"
        private const val VERSION = "connectionVersion"
        private const val PREFIX = "computer."
        private fun recordKey(id: String) = PREFIX + id
        private val cache = mutableMapOf<String, Pair<String, GatewaySession>>()
    }
}

internal fun GatewaySession.sameConnection(other: GatewaySession?) =
    computerId == other?.computerId && connectionVersion == other.connectionVersion

internal fun decodeSession(raw: String, id: String): GatewaySession = JSONObject(raw).run {
    GatewaySession(getString("name"), getString("origin"), getString("cookie"), getLong("issuedAt"),
        optString("fallbackIp").ifBlank { null }, optBoolean("useFallback"),
        optString("certSha256").ifBlank { null }, id, optString("alias"), optBoolean("expired"),
        optLong("connectionVersion", 0), optBoolean("migrated"))
}

internal fun encodeSession(value: GatewaySession): String = with(value) {
    JSONObject().put("name", name).put("origin", origin).put("cookie", cookie).put("issuedAt", issuedAt)
        .put("fallbackIp", fallbackIp).put("useFallback", useFallback).put("certSha256", certSha256)
        .put("alias", alias).put("expired", expired).put("connectionVersion", connectionVersion).put("migrated", migrated).toString()
}
