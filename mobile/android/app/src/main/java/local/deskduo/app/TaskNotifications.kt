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

internal fun taskSlotKey(gateway: String, provider: String, threadId: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest((gateway + "\u0000" + provider + "\u0000" + threadId).toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }

internal fun taskSlotTag(gateway: String, provider: String, threadId: String): String =
    "deskduo-task:" + taskSlotKey(gateway, provider, threadId)

/**
 * 60-second per-slot coalesce guard so even a race between raw Codex/Claude notifications
 * and Butler watch notifications buzzes strictly <= 1 time via setOnlyAlertOnce(true).
 */
internal class NotificationAlertCoalescer(
    private val windowMs: Long = 60_000L,
) {
    private val lastAlertAt = linkedMapOf<String, Long>()

    @Synchronized
    fun shouldAlertOnlyOnce(slotTag: String, now: Long): Boolean {
        val last = lastAlertAt[slotTag]
        if (last != null && now >= last && now - last < windowMs) {
            return true
        }
        lastAlertAt.remove(slotTag)
        lastAlertAt[slotTag] = now
        while (lastAlertAt.size > 256) {
            lastAlertAt.remove(lastAlertAt.keys.first())
        }
        return false
    }

    @Synchronized
    fun resetSlot(slotTag: String) {
        lastAlertAt.remove(slotTag)
    }

    @Synchronized
    fun clear() {
        lastAlertAt.clear()
    }
}

/**
 * Safe notification title + status text ONLY.
 * Never includes raw prompts, tool inputs, approval bodies, or steer text.
 */
internal fun formatButlerWatchNotificationText(notification: ButlerWatchNotification): Pair<String, String> {
    val app = when (notification.provider) {
        "antigravity" -> "Antigravity"
        "claude" -> "Claude Code"
        else -> "Codex"
    }
    val contentTitle = when (notification.canonicalKind) {
        "waiting" -> when (notification.needsMeCategory) {
            "approval" -> "AgentRelay · 等待审批"
            "missing_info" -> "AgentRelay · 需要补充信息"
            "decision" -> "AgentRelay · 需要你决定"
            else -> "AgentRelay · 需要你处理"
        }
        "failed" -> "AgentRelay · 任务执行失败"
        "disconnected" -> "AgentRelay · 连接中断（未自动重发）"
        "completed", "background_finished" -> "AgentRelay · 任务完成"
        else -> "AgentRelay · 任务进展更新"
    }
    val safeThreadTitle = ButlerWatchWork.sanitizeSafeTitle(notification.title)
    val contentText = safeThreadTitle.ifBlank {
        when (notification.canonicalKind) {
            "waiting" -> "打开 AgentRelay 查看 $app 的待处理事项。"
            "failed" -> "打开 AgentRelay 查看 $app 的失败状态。"
            "disconnected" -> "电脑连接已中断，未自动重发，请打开 AgentRelay 核对。"
            else -> "打开 AgentRelay 查看 $app 的最新结果。"
        }
    }
    return contentTitle to contentText
}

internal object TaskNotifications {
    private const val TASK_CHANNEL = "deskduo-updates"
    const val CONNECTION_CHANNEL = "deskduo-background"
    internal val alertCoalescer = NotificationAlertCoalescer()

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

    fun post(
        context: Context,
        event: BackgroundEvent,
        name: String,
        gateway: String,
        provider: String = "codex",
        onlyAlertOnceOverride: Boolean? = null,
    ) {
        val manager = context.getSystemService(NotificationManager::class.java)
        registerChannels(context)
        val key = taskSlotKey(gateway, provider, event.threadId)
        val slotTag = "deskduo-task:$key"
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
        val onlyAlertOnce = onlyAlertOnceOverride ?: alertCoalescer.shouldAlertOnlyOnce(slotTag, System.currentTimeMillis())
        val notification = Notification.Builder(context, TASK_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentIntent(content)
            .setContentTitle(context.getString(if (approval) R.string.notification_approval else R.string.notification_complete))
            .setContentText(name.ifBlank { hint })
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(onlyAlertOnce)
            .setAutoCancel(true).build()
        // Keep one slot per chat, even when a different approval or turn completes.
        if (provider == "codex") manager.cancel("deskduo-task:" + event.threadId, 1)
        manager.notify(slotTag, 1, notification)
    }

    fun notifyButlerWatch(
        context: Context,
        gateway: String,
        notification: ButlerWatchNotification,
        onlyAlertOnceOverride: Boolean? = null,
    ) {
        val ref = NotificationConversation(gateway, notification.provider, notification.threadId, notification.scope)
        if (!ref.isValid()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        registerChannels(context)
        val key = taskSlotKey(gateway, notification.provider, notification.threadId)
        val slotTag = "deskduo-task:$key"
        val launch = Intent(context, NotificationEntryActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .setData(Uri.Builder().scheme("deskduo-notification").authority("conversation").appendPath(key).build())
            .putExtra("gateway", gateway)
            .putExtra("provider", notification.provider)
            .putExtra("conversationId", notification.threadId)
            .apply {
                notification.scope?.let { putExtra("scope", it) }
            }
        val content = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val (contentTitle, contentText) = formatButlerWatchNotificationText(notification)
        val onlyAlertOnce = onlyAlertOnceOverride ?: alertCoalescer.shouldAlertOnlyOnce(slotTag, System.currentTimeMillis())
        val built = Notification.Builder(context, TASK_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentIntent(content)
            .setContentTitle(contentTitle)
            .setContentText(contentText)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(onlyAlertOnce)
            .setAutoCancel(true)
            .build()
        if (notification.provider == "codex") manager.cancel("deskduo-task:" + notification.threadId, 1)
        manager.notify(slotTag, 1, built)
    }

    fun cancelTaskSlot(context: Context, gateway: String, provider: String, threadId: String) {
        val slotTag = taskSlotTag(gateway, provider, threadId)
        alertCoalescer.resetSlot(slotTag)
        val manager = context.getSystemService(NotificationManager::class.java)
        if (provider == "codex") manager.cancel("deskduo-task:$threadId", 1)
        manager.cancel(slotTag, 1)
    }

    fun clearAlertCoalescer() {
        alertCoalescer.clear()
    }
}
