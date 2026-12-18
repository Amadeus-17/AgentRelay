package local.deskduo.app

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import java.security.MessageDigest

internal object TaskNotifications {
    private const val TASK_CHANNEL = "deskduo-updates"
    const val CONNECTION_CHANNEL = "deskduo-background"

    fun registerChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val channels = listOf(
            NotificationChannel(CONNECTION_CHANNEL, context.getString(R.string.notification_connection), NotificationManager.IMPORTANCE_LOW),
            NotificationChannel(TASK_CHANNEL, context.getString(R.string.notification_task_channel), NotificationManager.IMPORTANCE_DEFAULT),
        )
        manager.createNotificationChannels(channels)
    }
    fun visible(context: Context): Boolean =
        context.getSystemService(PowerManager::class.java).isInteractive &&
            !context.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    fun post(context: Context, event: BackgroundEvent, name: String, gateway: String, provider: String = "codex") {
        val manager = context.getSystemService(NotificationManager::class.java)
        registerChannels(context)
        val key = notificationKey(NotificationConversation(gateway, provider, event.threadId))
        val launch = Intent(context, NotificationEntryActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .setData(Uri.Builder().scheme("deskduo-notification").authority("conversation").appendPath(key).build())
            .putExtra("gateway", gateway)
            .putExtra("provider", provider)
            .putExtra("conversationId", event.threadId)
        val content = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val approval = event.kind == "approval"
        val app = when (provider) { "antigravity" -> "Antigravity"; "claude" -> "Claude Code"; else -> "Codex" }
        val hint = context.getString(if (approval) R.string.notification_approval_hint else R.string.notification_complete_hint, app)
        val notification = Notification.Builder(context, TASK_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentIntent(content)
            .setContentTitle(context.getString(if (approval) R.string.notification_approval else R.string.notification_complete))
            .setContentText(name.ifBlank { hint }).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true).build()
        // Keep one slot per chat, even when a different approval or turn completes.
        if (provider == "codex") manager.cancel("deskduo-task:" + event.threadId, 1)
        manager.notify("deskduo-task:" + key, 1, notification)
    }

    private fun notificationKey(ref: NotificationConversation): String =
        MessageDigest.getInstance("SHA-256")
            .digest((ref.gateway + "\u0000" + ref.provider + "\u0000" + ref.conversationId).toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
}

