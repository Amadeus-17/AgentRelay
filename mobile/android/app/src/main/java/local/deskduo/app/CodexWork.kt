package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject

private val collabTitle = Regex(
    """^Swarm\s+|^\[(?:Claude|Antigravity|Codex)\b|^\[来自\s*(?:Claude|Antigravity|Codex)|\(Verifier\s+|（(?:Carbon核验|Neon|Claude审计|6 Pro终检)）""",
    RegexOption.IGNORE_CASE,
)

internal fun mutedNotification(p: JSONObject) = p.optBoolean("suppressNotification", false) ||
    collabTitle.containsMatchIn(p.optString("title").trim())

internal data class BackgroundEvent(val kind: String, val identity: String, val threadId: String)

internal fun notificationKey(provider: String, conversationId: String, revision: String) =
    "$provider:$conversationId:$revision"

internal fun BackgroundEvent.notificationKey() =
    notificationKey(if (kind == "approval") "approval" else "codex", threadId, identity)

internal class CodexWork(private val now: () -> Long = { System.nanoTime() / 1_000_000 }) {
    private class ThreadState {
        var revision = 0L
        var main: Boolean? = null
        var name = ""
        var active = false
        var turnId: String? = null
        var settleUntil: Long? = null
        var deferredCompletion: BackgroundEvent? = null
        val busy get() = active || settleUntil != null
    }

    private val threads = linkedMapOf<String, ThreadState>()
    private val approvals = linkedMapOf<String, String>()
    private val terminalTurns = linkedSetOf<Pair<String, String>>()
    private val resolvedApprovals = linkedSetOf<String>()
    private val frameNumbers = linkedMapOf<String, Long>()
    private val oldEpochs = linkedSetOf<String>()
    private var epoch: String? = null
    var revision = 0L
        private set
    val activeThreads: Set<String> get() = threads.filterValues { it.main == true && it.busy }.keys
    val activeCount get() = activeThreads.size
    val approvalCount get() = approvals.values.count { threads[it]?.main == true }
    val targets: Set<String> get() = (activeThreads + approvals.values.filter { threads[it]?.main == true }).takeLastSet(100)
    val settling: Set<String> get() = threads.filterValues { it.main == true && it.settleUntil != null }.keys
    val unknown: Set<String> get() = threads.filter { (id, t) ->
        t.main == null && (t.busy || t.deferredCompletion != null || id in approvals.values)
    }.keys.takeLastSet(100)

    private val mutedThreads = linkedSetOf<String>()
    private val approvalMutedThreads = linkedSetOf<String>()

    private fun rememberMuted(id: String) {
        if (!id.matches(threadIdPattern)) return
        mutedThreads.remove(id)
        mutedThreads.add(id)
        if (mutedThreads.size > 512) mutedThreads.remove(mutedThreads.first())
    }

    private fun rememberApprovalMuted(id: String) {
        if (!id.matches(threadIdPattern)) return
        approvalMutedThreads.remove(id)
        approvalMutedThreads.add(id)
        if (approvalMutedThreads.size > 512) approvalMutedThreads.remove(approvalMutedThreads.first())
    }

    fun markMuted(id: String) = rememberMuted(id)

    fun muted(id: String) = threads[id]?.main == false || id in mutedThreads || collabTitle.containsMatchIn(title(id))

    fun approvalMuted(id: String) = threads[id]?.main == false || id in approvalMutedThreads || collabTitle.containsMatchIn(title(id))

    fun title(id: String): String = threads[id]?.name.orEmpty()

    fun clear() {
        mutedThreads.clear()
        approvalMutedThreads.clear()
        threads.clear(); approvals.clear(); terminalTurns.clear(); resolvedApprovals.clear()
        frameNumbers.clear(); oldEpochs.clear(); epoch = null
    }

    private fun state(id: String): ThreadState? {
        if (!id.matches(threadIdPattern)) return null
        val t = threads[id] ?: ThreadState().also { threads[id] = it }
        return t.takeUnless { it.main == false }
    }

    fun applyThread(thread: JSONObject, observed: Long = revision, partial: Boolean = false): List<BackgroundEvent> {
        val id = thread.optString("id")
        if (!id.matches(threadIdPattern)) return emptyList()
        val t = threads.getOrPut(id) { ThreadState() }
        val titleText = thread.optString("name").ifBlank { thread.optString("preview") }.trim()
        val hardMuted = thread.optString("source") == "exec" || collabTitle.containsMatchIn(titleText)
        if (mutedNotification(thread) || hardMuted) rememberMuted(id)
        if (hardMuted) rememberApprovalMuted(id)
        val wasUnknown = t.main == null
        if (!isMainThread(thread)) {
            t.main = false
            end(t)
            t.deferredCompletion = null
            approvals.entries.removeAll { it.value == id }
            return emptyList()
        }
        // Side/subagent provenance is immutable; a later shortened row cannot change it.
        if (t.main == false) return emptyList()
        if (!partial || !thread.isNull("source") || !thread.isNull("threadSource")) t.main = true
        val name = thread.optString("name").takeUnless { it == "null" }.orEmpty().trim()
        if (name.isNotEmpty()) t.name = name.take(100)
        if (t.revision <= observed) applyStatus(id, thread.optJSONObject("status"))
        if (!wasUnknown || t.main != true) return emptyList()
        val events = approvals.filterValues { it == id }.keys.map { BackgroundEvent("approval", it, id) }.toMutableList()
        t.deferredCompletion?.let { if (!t.active) events.add(it) }
        t.deferredCompletion = null
        return events
    }

    fun applyList(rows: JSONArray, observed: Long = revision): List<BackgroundEvent> {
        val events = mutableListOf<BackgroundEvent>()
        for (i in 0 until rows.length()) rows.optJSONObject(i)?.let { events += applyThread(it, observed) }
        trim()
        return events
    }

    fun applyStatus(id: String, status: JSONObject?, observed: Long = revision) {
        val type = status?.optString("type") ?: return
        // An idle broadcast alone doesn't introduce an interesting thread.
        val t = (if (type == "active") state(id) else threads[id]) ?: return
        if (t.main == false || t.revision > observed) return
        when (type) {
            "active" -> if (!t.active) {
                t.revision = ++revision
                t.active = true; t.settleUntil = null; t.deferredCompletion = null
            }
            "idle", "notLoaded", "systemError" -> {
                // Desktop may publish idle before the turn's final event. Keep the subscription
                // while its terminal status is checked, without treating idle as completion.
                if (t.active) {
                    t.revision = ++revision
                    t.settleUntil = now() + SETTLE_MS
                }
                t.active = false
            }
        }
    }

    private fun trim() {
        if (threads.size > 4000) {
            val disposable = threads.entries.iterator()
            while (disposable.hasNext() && threads.size > 4000) {
                val (id, t) = disposable.next()
                if (!t.busy && t.deferredCompletion == null && id !in approvals.values) disposable.remove()
            }
        }
    }

    // Time alone cannot cancel a completion owed while the radio is offline.
    fun finishVerifiedIdle(id: String, observed: Long) {
        val t = threads[id] ?: return
        if (observed >= t.revision && !t.active && (t.settleUntil ?: Long.MAX_VALUE) <= now()) end(t)
    }

    fun applyTurns(id: String, rows: JSONArray, observed: Long = revision): BackgroundEvent? {
        val t = threads[id]?.takeIf { it.main == true && it.busy } ?: return null
        if (t.revision > observed) return null
        var current: String? = null
        var trackedStatus: String? = null
        var terminalSeen = false
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val turnId = row.optString("id").takeIf { it.isNotBlank() } ?: continue
            val status = row.optString("status")
            if (status == "inProgress" && current == null && (id to turnId) !in terminalTurns) current = turnId
            if (turnId == t.turnId) trackedStatus = status
            if (status in terminal) terminalSeen = true
        }
        if (current != null) {
            observeActiveTurn(id, current, observed)
        } else if (trackedStatus in terminal) {
            val previous = t.turnId!!
            rememberEnd(id, previous)
            end(t)
            if (trackedStatus == "completed") return BackgroundEvent("completed", previous, id)
        } else if (terminalSeen && t.active) {
            // Only old history was returned. Never announce a guessed last completion.
            applyStatus(id, JSONObject().put("type", "idle"), observed)
        } else if (terminalSeen && t.settleUntil != null) {
            finishVerifiedIdle(id, observed)
        }
        return null
    }

    fun observeActiveTurn(id: String, turnId: String, observed: Long = revision) {
        val t = state(id) ?: return
        if (t.revision > observed || turnId.isBlank() || turnId == "null" || (id to turnId) in terminalTurns) return
        if (t.active && t.turnId == turnId) return
        t.revision = ++revision
        t.active = true; t.turnId = turnId; t.settleUntil = null; t.deferredCompletion = null
    }

    private fun end(t: ThreadState) {
        t.revision = ++revision
        t.active = false; t.turnId = null; t.settleUntil = null
    }

    private fun rememberEnd(id: String, turn: String) {
        terminalTurns.add(id to turn)
        if (terminalTurns.size > 1024) terminalTurns.remove(terminalTurns.first())
    }

    private fun approval(message: JSONObject): Pair<String, String>? {
        observeMute(message)
        val method = message.optString("method")
        val params = message.optJSONObject("params") ?: return null
        val isInteractiveMethod = method.endsWith("/requestApproval") ||
            method.endsWith("/elicitation/request") ||
            method == "execCommandApproval" ||
            method == "applyPatchApproval" ||
            (method.startsWith("item/tool/request") && method != "item/tool/requestSetupCodexContextPicker") ||
            (method == "item/tool/call" && (params.optString("tool") in interactiveDynamicTools || params.optString("tool").startsWith("request_")))
        if (!isInteractiveMethod) return null
        val key = message.optString("requestId").takeIf { it.isNotBlank() && it.length <= 512 } ?: return null
        val id = params.optString("threadId").takeIf { it.isNotBlank() } ?: return null
        state(id) ?: return null
        return key to id
    }

    fun applyApprovalSnapshot(rows: JSONArray): List<BackgroundEvent> {
        val next = linkedMapOf<String, String>()
        for (i in 0 until rows.length()) {
            val (request, id) = approval(rows.optJSONObject(i) ?: continue) ?: continue
            if (request !in resolvedApprovals) next[request] = id
        }
        val events = next.mapNotNull { (request, id) ->
            if (approvals[request] != id && threads[id]?.main == true) BackgroundEvent("approval", request, id) else null
        }
        approvals.clear(); approvals.putAll(next)
        return events
    }

    private fun observeMute(message: JSONObject) {
        val p = message.optJSONObject("params") ?: return
        val threadId = p.optString("threadId").ifBlank { p.optJSONObject("thread")?.optString("id").orEmpty() }
        if (message.optBoolean("suppressNotification") || mutedNotification(p)) {
            rememberMuted(threadId)
            if (message.optString("type") == "server.request") rememberApprovalMuted(threadId)
        }
    }

    fun applyFrame(message: JSONObject): List<BackgroundEvent> {
        val nextEpoch = message.opt("epoch") as? String
        if (nextEpoch != null && nextEpoch != epoch) {
            if (nextEpoch in oldEpochs) return emptyList()
            epoch?.let { oldEpochs.add(it) }
            if (oldEpochs.size > 8) oldEpochs.remove(oldEpochs.first())
            epoch = nextEpoch
            frameNumbers.clear(); resolvedApprovals.clear()
        }
        when (message.optString("type")) {
            "server.request.snapshot" -> return message.optJSONArray("requests")?.let(::applyApprovalSnapshot).orEmpty()
            "server.request" -> {
                val (request, id) = approval(message) ?: return emptyList()
                if (request in resolvedApprovals) return emptyList()
                if (approvals.put(request, id) != id && threads[id]?.main == true) return listOf(BackgroundEvent("approval", request, id))
            }
            "server.request.resolved" -> {
                val id = message.optString("requestId")
                approvals.remove(id)
                resolvedApprovals.add(id)
                if (resolvedApprovals.size > 1024) resolvedApprovals.remove(resolvedApprovals.first())
            }
            "event" -> {
                observeMute(message)
                val params = message.optJSONObject("params") ?: return emptyList()
                val id = params.optString("threadId")
                val turn = params.optJSONObject("turn")
                val turnId = turn?.optString("id")?.takeIf { it.isNotBlank() && it != "null" }
                val method = message.optString("method")
                if (method == "thread/status/changed" || method == "turn/started" || method == "turn/completed") {
                    val sequence = message.optLong("sequence", -1)
                    // A newer status can arrive on another socket ahead of the actual turn completion.
                    val stream = if (method == "thread/status/changed") "status/$id" else "turn/$id"
                    if (sequence >= 0) {
                        if (sequence <= (frameNumbers[stream] ?: -1L)) return emptyList()
                        frameNumbers[stream] = sequence
                        if (frameNumbers.size > 4000) frameNumbers.remove(frameNumbers.keys.first())
                    }
                }
                when (method) {
                    "thread/started" -> return params.optJSONObject("thread")?.let { applyThread(it, partial = true) }.orEmpty()
                    "thread/status/changed" -> applyStatus(id, params.optJSONObject("status"))
                    "thread/deleted", "thread/archived" -> {
                        threads.remove(id); approvals.entries.removeAll { it.value == id }
                    }
                    "turn/started" -> if (turnId != null) observeActiveTurn(id, turnId)
                    "turn/completed" -> {
                        val t = threads[id] ?: return emptyList()
                        val status = turn?.optString("status")
                        if (!t.busy || status !in terminal || turnId == null ||
                            (id to turnId) in terminalTurns || (t.turnId != null && t.turnId != turnId)) return emptyList()
                        rememberEnd(id, turnId)
                        end(t)
                        if (status == "completed") {
                            val event = BackgroundEvent("completed", turnId, id)
                            if (t.main == true) return listOf(event)
                            if (t.main == null) t.deferredCompletion = event
                        }
                    }
                }
            }
        }
        return emptyList()
    }

    private fun Collection<String>.takeLastSet(limit: Int): Set<String> = toList().takeLast(limit).toSet()

    private companion object {
        val threadIdPattern = Regex("[A-Za-z0-9_-]{1,180}")
        val terminal = setOf("completed", "failed", "interrupted")
        val interactiveDynamicTools = setOf("request_option_picker", "request_onboarding_input", "setup_codex_step")
        const val SETTLE_MS = 25_000L
        fun isMainThread(thread: JSONObject): Boolean {
            if (thread.optBoolean("ephemeral") || thread.optBoolean("isSide")) return false
            val source = thread.opt("source")
            if (listOfNotNull(thread.optString("threadSource"), source as? String).any {
                it.startsWith("subagent", ignoreCase = true) || it.startsWith("guardian", ignoreCase = true)
            }) return false
            val sides = setOf("side_chat", "queued_side_chat")
            if (thread.optString("threadSource") in sides || source in sides) return false
            if (source is JSONObject) {
                if (source.has("subAgent")) return false
                if (source.keys().asSequence().any { source.opt(it) in sides }) return false
            }
            return true
        }
    }
}

