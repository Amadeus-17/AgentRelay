package local.deskduo.app

import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.Locale
import java.util.UUID

@CapacitorPlugin(name = "ButlerSpeech")
class ButlerSpeechPlugin : Plugin(), TextToSpeech.OnInitListener {
    private var tts: TextToSpeech? = null
    @Volatile private var ready = false
    @Volatile private var offlineVoice = false
    @Volatile private var speaking = false
    @Volatile private var currentUtteranceId: String? = null

    override fun load() {
        super.load()
        try {
            tts = TextToSpeech(context.applicationContext, this)
        } catch (_: Throwable) {
            ready = false
        }
    }

    override fun onInit(status: Int) {
        val engine = tts ?: return
        if (status != TextToSpeech.SUCCESS) {
            ready = false
            return
        }
        val locale = Locale.CHINA
        val langResult = engine.setLanguage(locale)
        ready = langResult != TextToSpeech.LANG_MISSING_DATA && langResult != TextToSpeech.LANG_NOT_SUPPORTED
        if (ready) {
            // Prefer installed offline Chinese voices so speech works in airplane mode and zero-network latency.
            val voices = runCatching { engine.voices }.getOrNull().orEmpty()
            val offlineZh = voices.firstOrNull { v ->
                !v.isNetworkConnectionRequired &&
                    v.locale?.language?.equals("zh", ignoreCase = true) == true
            }
            if (offlineZh != null) {
                runCatching { engine.voice = offlineZh }
                offlineVoice = true
            } else {
                offlineVoice = voices.any { !it.isNetworkConnectionRequired }
            }
            engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    speaking = true
                    emitProgress("start", utteranceId)
                }

                override fun onDone(utteranceId: String?) {
                    if (currentUtteranceId == utteranceId) {
                        speaking = false
                        currentUtteranceId = null
                    }
                    emitProgress("done", utteranceId)
                }

                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    if (currentUtteranceId == utteranceId) {
                        speaking = false
                        currentUtteranceId = null
                    }
                    emitProgress("error", utteranceId)
                }

                override fun onError(utteranceId: String?, errorCode: Int) {
                    if (currentUtteranceId == utteranceId) {
                        speaking = false
                        currentUtteranceId = null
                    }
                    emitProgress("error", utteranceId)
                }

                override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
                    emitProgress("range", utteranceId, start, end)
                }
            })
        }
    }

    private fun emitProgress(state: String, utteranceId: String?, start: Int = -1, end: Int = -1) {
        val payload = JSObject().apply {
            put("state", state)
            if (utteranceId != null) put("utteranceId", utteranceId)
            if (start >= 0) put("start", start)
            if (end >= 0) put("end", end)
        }
        notifyListeners("speechProgress", payload)
    }

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(JSObject().apply {
            put("available", ready)
            put("offline", offlineVoice)
            put("speaking", speaking)
        })
    }

    @PluginMethod
    fun speak(call: PluginCall) {
        val engine = tts
        val text = call.getString("text").orEmpty().trim()
        if (!ready || engine == null || text.isEmpty()) {
            call.resolve(JSObject().apply { put("started", false) })
            return
        }
        val rate = call.getFloat("rate", 1.05f)?.coerceIn(0.6f, 1.8f) ?: 1.05f
        val pitch = call.getFloat("pitch", 1.04f)?.coerceIn(0.6f, 1.6f) ?: 1.04f
        val id = UUID.randomUUID().toString()
        currentUtteranceId = id
        engine.setSpeechRate(rate)
        engine.setPitch(pitch)
        val params = Bundle().apply {
            putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id)
        }
        val clipped = if (text.length > 1600) text.substring(0, 1600) else text
        val ok = engine.speak(clipped, TextToSpeech.QUEUE_FLUSH, params, id) == TextToSpeech.SUCCESS
        if (!ok) {
            speaking = false
            currentUtteranceId = null
        }
        call.resolve(JSObject().apply {
            put("started", ok)
            put("utteranceId", id)
        })
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        stopInternal()
        call.resolve(JSObject().apply { put("stopped", true) })
    }

    private fun stopInternal() {
        val previous = currentUtteranceId
        speaking = false
        currentUtteranceId = null
        runCatching { tts?.stop() }
        if (previous != null) emitProgress("done", previous)
    }

    override fun handleOnPause() {
        super.handleOnPause()
        stopInternal()
    }

    override fun handleOnDestroy() {
        stopInternal()
        runCatching { tts?.shutdown() }
        tts = null
        ready = false
        super.handleOnDestroy()
    }
}
