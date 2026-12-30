package local.deskduo.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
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

internal data class GatewaySession(
    val name: String,
    val origin: String,
    val cookie: String,
    val issuedAt: Long,
    val fallbackIp: String? = null,
    val useFallback: Boolean = false,
    val certSha256: String? = null,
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

    fun session(): GatewaySession? = synchronized(lock) {
        val stored = prefs.getString("session", null) ?: return@synchronized null
        if (stored == cachedCiphertext) return@synchronized cachedSession
        val plaintext = decryptRecoverable("session") ?: return@synchronized null
        val parsed = try {
            val json = JSONObject(plaintext)
            GatewaySession(
                json.getString("name"),
                json.getString("origin"),
                json.getString("cookie"),
                json.getLong("issuedAt"),
                json.optString("fallbackIp").takeIf { it.isNotEmpty() },
                json.optBoolean("useFallback"),
                json.optString("certSha256").takeIf { it.isNotEmpty() },
            )
        } catch (_: JSONException) {
            recoverUnreadable()
            return@synchronized null
        }
        cachedCiphertext = stored
        cachedSession = parsed
        parsed
    }

    fun saveSession(session: GatewaySession) = synchronized(lock) {
        save(
            "session",
            JSONObject()
                .put("name", session.name)
                .put("origin", session.origin)
                .put("cookie", session.cookie)
                .put("issuedAt", session.issuedAt)
                .put("fallbackIp", session.fallbackIp)
                .put("useFallback", session.useFallback)
                .put("certSha256", session.certSha256)
                .toString(),
        )
        cachedCiphertext = prefs.getString("session", null)
        cachedSession = session
    }

    fun clearSession() = synchronized(lock) {
        check(prefs.edit().remove("session").commit())
        cachedCiphertext = null
        cachedSession = null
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
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        val cipherText = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        require(cipher.iv.size == 12) { "Invalid AES-GCM IV" }
        val encoded = Base64.encodeToString(cipher.iv + cipherText, Base64.NO_WRAP)
        check(prefs.edit().putString(field, encoded).commit())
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
            recoverUnreadable()
            null
        } catch (_: ProviderException) {
            recoverUnreadable()
            null
        } catch (_: IllegalArgumentException) {
            recoverUnreadable()
            null
        }
    }

    private fun recoverUnreadable() {
        cachedCiphertext = null
        cachedSession = null
        runCatching {
            prefs.edit().remove("session").remove("installation").commit()
        }
        runCatching {
            val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            keyStore.deleteEntry(keyAlias)
        }
    }

    companion object {
        private val lock = Any()
        private var cachedCiphertext: String? = null
        private var cachedSession: GatewaySession? = null
    }
}
