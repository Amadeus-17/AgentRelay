package local.deskduo.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import java.util.concurrent.CopyOnWriteArraySet

internal data class NotificationConversation(
    val gateway: String,
    val provider: String,
    val conversationId: String,
    val scope: String? = null,
) {
    fun isValid(): Boolean {
        if (scope != null && scope.length > 512) return false
        return when (provider) {
            "codex" -> conversationId.matches(codexId)
            "antigravity", "claude" -> conversationId.matches(antigravityId)
            else -> false
        }
    }

    private companion object {
        val codexId = Regex("[A-Za-z0-9_-]{1,180}")
    }
}

internal object NotificationTargets {
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private var pending: NotificationConversation? = null

    fun offer(target: NotificationConversation) {
        if (!target.isValid()) return
        synchronized(this) { pending = target }
        listeners.forEach { it() }
    }

    @Synchronized fun consume(): NotificationConversation? = pending.also { pending = null }

    fun listen(listener: () -> Unit) { listeners.add(listener) }
    fun unlisten(listener: () -> Unit) { listeners.remove(listener) }
}

/** Only our immutable notification PendingIntent can open this non-exported entry point. */
class NotificationEntryActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val gateway = intent.getStringExtra("gateway")
        val provider = intent.getStringExtra("provider")
        val id = intent.getStringExtra("conversationId")
        val scope = intent.getStringExtra("scope")?.takeIf { it.isNotEmpty() && it.length <= 512 }
        if (savedInstanceState == null && gateway != null && provider != null && id != null) {
            NotificationTargets.offer(NotificationConversation(gateway, provider, id, scope))
        }
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }
}
