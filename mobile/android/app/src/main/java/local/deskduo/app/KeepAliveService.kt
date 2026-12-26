package local.deskduo.app

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper

/**
 * Pure Android foreground service lifecycle shell.
 * All networking, WebSocket ownership, and background task watching live in GatewayConnectionEngine.
 */
class KeepAliveService : Service() {
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var started = false
    @Volatile private var promotedAsPersistent = false
    @Volatile private var lastStartId = 0
    private var idleScheduled = false
    private val stopIdle = Runnable {
        idleScheduled = false
        if (!BackgroundMonitor.needsService(this)) stopSelfResult(lastStartId)
    }
    private var lastNotice: String? = null
    private val monitorChanged: () -> Unit = {
        updateIdleTimer()
        if (started && promotedAsPersistent && BackgroundMonitor.persistentConnection(this)) {
            val text = BackgroundMonitor.link.notice
            if (text != lastNotice && BackgroundMonitor.hasPermission(this)) {
                runCatching {
                    getSystemService(NotificationManager::class.java).notify(LOCAL_ID, ongoingNotification(text))
                    lastNotice = text
                }
            }
        }
    }

    private fun ongoingNotification(text: String): Notification =
        notification(TaskNotifications.CONNECTION_CHANNEL, getString(R.string.notification_connection), text)
            .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false).build()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        val initialize = !started
        val persistent = BackgroundMonitor.persistentConnection(this)
        val upgrade = !initialize && persistent && !promotedAsPersistent
        val request = if (intent == null && initialize) {
            BackgroundMonitor.restoreMessagingService(this) ?: run {
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
        } else intent?.getLongExtra(KeepAliveStartState.REQUEST_EXTRA, 0L) ?: 0L
        if (initialize || upgrade || request != 0L) {
            try {
                TaskNotifications.registerChannels(this)
                val text = if (persistent) BackgroundMonitor.link.notice else "正在关注 Codex 和 Claude 的任务与审批。"
                val foreground = ongoingNotification(text)
                lastNotice = text
                if (Build.VERSION.SDK_INT >= 29) {
                    val type = if (persistent && Build.VERSION.SDK_INT >= 34) {
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
                    } else {
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                    }
                    startForeground(LOCAL_ID, foreground, type)
                } else {
                    startForeground(LOCAL_ID, foreground)
                }
            } catch (_: SecurityException) {
                BackgroundMonitor.keepAliveStartFailed(this, request, "PERMISSION_REQUIRED")
                stopSelfResult(startId)
                return START_NOT_STICKY
            } catch (_: IllegalStateException) {
                BackgroundMonitor.keepAliveStartFailed(this, request, "START_REJECTED")
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
        }
        val launch = BackgroundMonitor.keepAlivePromoted(this, request)
        if (launch == KeepAliveStartState.StartResult.STALE) {
            // A newer Android start may already be queued for this same service instance.
            if (initialize && stopSelfResult(startId)) stopForeground(STOP_FOREGROUND_REMOVE)
            return START_NOT_STICKY
        }
        if (launch == KeepAliveStartState.StartResult.STOP || !BackgroundMonitor.needsService(this)) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelfResult(startId)
            return START_NOT_STICKY
        }
        if (initialize) {
            started = true
            promotedAsPersistent = persistent
            BackgroundMonitor.listen(monitorChanged)
            BackgroundMonitor.keepAliveRunning(this, persistent)
            GatewayConnectionEngine.get(this).setBackgroundServiceActive(true, persistent)
            updateIdleTimer()
        } else if (upgrade) {
            promotedAsPersistent = true
            BackgroundMonitor.keepAliveRunning(this, true)
            GatewayConnectionEngine.get(this).setBackgroundServiceActive(true, true)
            updateIdleTimer()
        }
        return if (persistent) START_STICKY else START_NOT_STICKY
    }

    private fun updateIdleTimer() {
        if (!started) return
        if (BackgroundMonitor.needsService(this)) {
            main.removeCallbacks(stopIdle)
            idleScheduled = false
        } else if (!idleScheduled) {
            idleScheduled = true
            main.postDelayed(stopIdle, IDLE_STOP_MS)
        }
    }

    private fun notification(channel: String, title: String, body: String): Notification.Builder {
        val resume = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, channel)
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentIntent(resume)
            .setContentTitle(title).setContentText(body).setVisibility(Notification.VISIBILITY_PRIVATE)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        BackgroundMonitor.blockUntilForeground(this, "TIME_LIMIT")
        stopSelf()
    }

    override fun onDestroy() {
        val wasStarted = started
        started = false
        promotedAsPersistent = false
        BackgroundMonitor.unlisten(monitorChanged)
        main.removeCallbacksAndMessages(null)
        if (wasStarted) GatewayConnectionEngine.get(this).setBackgroundServiceActive(false, false)
        stopForeground(STOP_FOREGROUND_REMOVE)
        BackgroundMonitor.keepAliveDestroyed(this)
        super.onDestroy()
    }

    companion object {
        private const val LOCAL_ID = 415
        private const val IDLE_STOP_MS = 10_000L
    }
}
