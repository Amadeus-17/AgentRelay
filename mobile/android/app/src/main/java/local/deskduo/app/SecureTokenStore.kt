package local.deskduo.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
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
    val certSha256: String? = null,
)

internal class SecureTokenStore(context: Context) {
    private val prefs = context.getSharedPreferences("deskduo_gateway", Context.MODE_PRIVATE)
    private val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun installId(): String {
        load("installation")?.let { return it }
        val bytes = ByteArray(32).also(SecureRandom()::nextBytes)
        val id = Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
        save("installation", id)
        return id
    }

    fun session(): GatewaySession? {
        val value = load("session") ?: return null
        val json = JSONObject(value)
        return GatewaySession(
            json.getString("name"), json.getString("origin"), json.getString("cookie"), json.getLong("issuedAt"),
            json.optString("fallbackIp").takeIf { it.isNotEmpty() }, json.optBoolean("useFallback"),
            json.optString("certSha256").takeIf { it.isNotEmpty() },
        )
    }

    fun saveSession(session: GatewaySession) {
        save("session", JSONObject()
            .put("name", session.name)
            .put("origin", session.origin)
            .put("cookie", session.cookie)
            .put("issuedAt", session.issuedAt)
            .put("fallbackIp", session.fallbackIp)
            .put("useFallback", session.useFallback)
            .put("certSha256", session.certSha256)
            .toString())
    }

    fun clearSession() {
        check(prefs.edit().remove("session").commit())
    }

    private fun key(): SecretKey {
        val alias = "deskduo.gateway.v1"
        (keyStore.getKey(alias, null) as? SecretKey)?.let { return it }
        val parameters = KeyGenParameterSpec.Builder(
            alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(parameters)
        return generator.generateKey()
    }

    private fun save(field: String, value: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        val cipherText = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val encoded = Base64.encodeToString(cipher.iv + cipherText, Base64.NO_WRAP)
        check(prefs.edit().putString(field, encoded).commit())
    }

    private fun load(field: String): String? {
        val stored = prefs.getString(field, null) ?: return null
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        require(bytes.size > 12)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD(field.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8)
    }
}
