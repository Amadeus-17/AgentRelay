package local.deskduo.app

/** Runs on the service handler. A short Doze block need not invalidate the socket. */
internal class KeepAliveNetworkPolicy(
    private val post: (Runnable, Long) -> Unit,
    private val remove: (Runnable) -> Unit,
    private val blockedClose: Runnable,
    private val open: () -> Unit,
    private val probe: (Long) -> Unit,
) {
    var waitingToOpen = false
        private set
    private val unblockOpen = Runnable {
        waitingToOpen = false
        open()
    }

    fun cancel() {
        remove(blockedClose)
        remove(unblockOpen)
        waitingToOpen = false
    }

    fun changed(blocked: Boolean, hasSocket: Boolean, synced: Boolean) {
        cancel()
        when {
            blocked -> post(blockedClose, 3_000L)
            !hasSocket -> {
                waitingToOpen = true
                post(unblockOpen, 600L)
            }
            synced -> probe(4_000L)
        }
    }
}

internal fun keepAliveRetryDelay(opened: Boolean, failures: Int): Long =
    if (!opened && failures == 0) 1_000L else (2_000L shl failures).coerceAtMost(30_000L)
