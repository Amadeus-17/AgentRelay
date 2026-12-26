package local.deskduo.app

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.PowerManager
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger

internal fun matchesNotificationExtras(
    extrasProvider: String?,
    extrasConversationId: String?,
    extrasParentId: String?,
    provider: String,
    conversationId: String,
): Boolean {
    if (extrasProvider != provider) return false
    return extrasConversationId == conversationId ||
        (provider == "antigravity" && !extrasParentId.isNullOrBlank() && extrasParentId == conversationId)
}

internal object TaskNotifications {
    internal const val TASK_CHANNEL = "deskduo-updates-v3"
    internal const val EXTRA_PROVIDER = "deskduo.provider"
    internal const val EXTRA_CONVERSATION_ID = "deskduo.conversationId"
    internal const val EXTRA_PARENT_ID = "deskduo.parentId"
    internal val vibrationPattern get() = longArrayOf(0L, 220L, 120L, 220L)
    private val nextId = AtomicInteger(1)
    private val lastIds = mutableMapOf<String, Int>()

    internal fun nextNotificationId(): Int = nextId.getAndUpdate {
        if (it == Int.MAX_VALUE) 1 else it + 1
    }

    const val CONNECTION_CHANNEL = "deskduo-background"

    fun registerChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.deleteNotificationChannel("deskduo-updates-v2")
        val channels = listOf(
            NotificationChannel(CONNECTION_CHANNEL, context.getString(R.string.notification_connection), NotificationManager.IMPORTANCE_LOW).apply {
                enableVibration(false)
            },
            NotificationChannel(TASK_CHANNEL, context.getString(R.string.notification_task_channel), NotificationManager.IMPORTANCE_HIGH).apply {
                enableVibration(true)
                vibrationPattern = TaskNotifications.vibrationPattern
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            },
        )
        manager.createNotificationChannels(channels)
    }

    fun visible(context: Context): Boolean =
        context.getSystemService(PowerManager::class.java).isInteractive &&
            !context.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    @Synchronized
    fun post(
        context: Context,
        event: BackgroundEvent,
        name: String,
        gateway: String,
        provider: String = "codex",
        parentId: String? = null,
    ) {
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
        val app = when (provider) { "antigravity" -> "Antigravity"; "claude" -> "Claude"; "chatgpt" -> "ChatGPT"; else -> "Codex" }
        val hint = if (event.kind == "failed") "$app 执行失败" else if (event.kind == "stopped") "$app 已停止" else context.getString(if (approval) R.string.notification_approval_hint else R.string.notification_complete_hint, app)
        val extras = Bundle().apply {
            putString(EXTRA_PROVIDER, provider)
            putString(EXTRA_CONVERSATION_ID, event.threadId)
            if (!parentId.isNullOrBlank()) putString(EXTRA_PARENT_ID, parentId)
        }
        val notification = Notification.Builder(context, TASK_CHANNEL)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setLocalOnly(false)
            .setOnlyAlertOnce(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setExtras(extras)
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentIntent(content)
            .setContentTitle(if (provider != "codex") "[$app] $name" else context.getString(if (approval) R.string.notification_approval else R.string.notification_complete))
            .setContentText(if (provider == "codex") name.ifBlank { hint } else hint)
            .setAutoCancel(true).build()
        val tag = "deskduo-task:" + key
        // The system snapshot can lag a rapid second post or be unavailable.
        val previous = mutableSetOf<Int>()
        lastIds[tag]?.let { previous.add(it) }
        runCatching { manager.activeNotifications }.getOrNull()?.forEach {
            if (it.tag == tag) previous.add(it.id)
        }
        previous.forEach { manager.cancel(tag, it) }
        if (provider == "codex") manager.cancel("deskduo-task:" + event.threadId, 1)
        var id = nextNotificationId()
        // A process restart resets the counter while notifications can survive.
        while (id in previous) id = nextNotificationId()
        manager.notify(tag, id, notification)
        lastIds[tag] = id
    }

    @Synchronized
    fun dismiss(context: Context, gateway: String, provider: String, conversationId: String) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val targets = mutableListOf<Pair<String?, Int>>()
        val exactTag = if (gateway.isNotBlank()) {
            "deskduo-task:" + notificationKey(NotificationConversation(gateway, provider, conversationId))
        } else null
        if (exactTag != null) {
            lastIds.remove(exactTag)?.let { targets.add(exactTag to it) }
        }
        runCatching { manager.activeNotifications }.getOrNull()?.forEach { active ->
            val extras = active.notification?.extras
            val matchesTag = exactTag != null && active.tag == exactTag
            val matchesMeta = extras != null && matchesNotificationExtras(
                extras.getString(EXTRA_PROVIDER),
                extras.getString(EXTRA_CONVERSATION_ID),
                extras.getString(EXTRA_PARENT_ID),
                provider,
                conversationId,
            )
            if (matchesTag || matchesMeta) {
                targets.add(active.tag to active.id)
                active.tag?.let { lastIds.remove(it) }
            }
        }
        for ((tag, id) in targets.distinct()) {
            if (tag != null) manager.cancel(tag, id) else manager.cancel(id)
        }
        if (provider == "codex") manager.cancel("deskduo-task:" + conversationId, 1)
    }

    private fun notificationKey(ref: NotificationConversation): String =
        MessageDigest.getInstance("SHA-256")
            .digest((ref.gateway + "\u0000" + ref.provider + "\u0000" + ref.conversationId).toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
}
