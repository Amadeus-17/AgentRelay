package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject

/** State only: never stores prompts, tool inputs, tokens or approval responses for notifications. */
internal class ClaudeWork {
    private data class State(var name: String, var status: String, var updatedAt: String, var revision: String)
    private val conversations = linkedMapOf<String, State>()
    val activeCount get() = conversations.count { it.value.status == "running" }
    val approvalCount get() = conversations.count { it.value.status == "waiting" }
    val targets: Set<String> get() = conversations.filterValues { it.status in setOf("running", "waiting") }.keys.toSet()
    fun title(id: String) = conversations[id]?.name.orEmpty()
    fun clear() = conversations.clear()
    fun remove(id: String) { conversations.remove(id) }
    fun applyPayload(payload: JSONObject): List<BackgroundEvent> {
        if (payload.optString("provider") != "claude") return emptyList()
        val row = payload.optJSONObject("conversation")
        if (row != null) return applyConversation(row)
        val rows = payload.optJSONArray("data") ?: return emptyList()
        return (0 until rows.length()).flatMap { index -> rows.optJSONObject(index)?.let(::applyConversation) ?: emptyList() }
    }
    fun applyConversation(row: JSONObject): List<BackgroundEvent> {
        val id = row.optString("id")
        val state = row.optString("status")
        if (!id.matches(claudeId) || state !in setOf("idle", "running", "waiting", "error")) return emptyList()
        val updated = row.optString("updatedAt")
        val revision = row.optString("revision")
        val previous = conversations[id]
        if (previous != null && updated < previous.updatedAt) return emptyList()
        val events = mutableListOf<BackgroundEvent>()
        if (state == "waiting" && previous?.status != "waiting") events.add(BackgroundEvent("approval", revision, id))
        if (state == "idle" && previous?.status in setOf("running", "waiting")) events.add(BackgroundEvent("complete", revision, id))
        conversations[id] = State(row.optString("title").take(100), state, updated, revision)
        // Keep bounded idle metadata, but never evict a running task to make room.
        while (conversations.size > 200) {
            val removable = conversations.entries.firstOrNull { it.value.status !in setOf("running", "waiting") } ?: break
            conversations.remove(removable.key)
        }
        return events
    }
}
