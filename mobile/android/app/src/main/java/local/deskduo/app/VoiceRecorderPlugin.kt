package local.deskduo.app

import android.Manifest
import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.math.sqrt

internal object VoicePcm {
    const val RATE = 16000
    const val BLOCK = RATE * 80 / 1000

    fun level(pcm: ShortArray, start: Int, size: Int): Double {
        if (size <= 0) return 0.0
        var energy = 0.0
        for (i in start until start + size) {
            val sample = pcm[i].toDouble() / 32768
            energy += sample * sample
        }
        return sqrt(energy / size).coerceIn(0.0, 1.0)
    }

    fun wavHeader(dataBytes: Int): ByteArray {
        val bytes = dataBytes.coerceAtLeast(0)
        val buffer = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        buffer.put("RIFF".toByteArray()).putInt(36 + bytes).put("WAVEfmt ".toByteArray())
        buffer.putInt(16).putShort(1).putShort(1).putInt(RATE).putInt(RATE * 2)
        buffer.putShort(2).putShort(16).put("data".toByteArray()).putInt(bytes)
        return buffer.array()
    }

    fun wav(samples: ShortArray, count: Int): ByteArray {
        val size = count.coerceIn(0, samples.size)
        val bytes = size * 2
        val buffer = ByteBuffer.allocate(44 + bytes).order(ByteOrder.LITTLE_ENDIAN)
        buffer.put(wavHeader(bytes))
        buffer.asShortBuffer().put(samples, 0, size)
        return buffer.array()
    }
}

@CapacitorPlugin(name = "VoiceRecorder", permissions = [
    Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO])
])
class VoiceRecorderPlugin : Plugin() {
    private class Recording(val file: File) {
        val effects = JSObject()
        var samplesWritten = 0L
        var failed = false
        @Volatile var stopping = false
    }

    private val worker = Executors.newSingleThreadExecutor()
    @Volatile private var recording: Recording? = null

    private fun recordingsDir(): File = File(context.cacheDir, "voice-recordings").apply { mkdirs() }

    private fun pruneOldRecordings(dir: File) {
        val cutoff = System.currentTimeMillis() - 60 * 60_000L
        dir.listFiles()?.forEach { file ->
            if (file.isFile && file.lastModified() < cutoff) runCatching { file.delete() }
        }
    }

    @PluginMethod
    @PermissionCallback
    override fun checkPermissions(call: PluginCall) = super.checkPermissions(call)

    @PluginMethod
    override fun requestPermissions(call: PluginCall) = super.requestPermissions(call)

    @PluginMethod
    @Synchronized
    fun start(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("请允许麦克风权限。")
            return
        }
        if (recording != null) {
            call.reject("正在录音。")
            return
        }
        val dir = recordingsDir()
        pruneOldRecordings(dir)
        val file = File(dir, "rec-${UUID.randomUUID()}.wav")
        val state = Recording(file)
        recording = state
        worker.execute { capture(state, call) }
    }

    @SuppressLint("MissingPermission")
    private fun capture(state: Recording, call: PluginCall) {
        var recorder: AudioRecord? = null
        val effects = mutableListOf<AudioEffect>()
        var output: BufferedOutputStream? = null
        var started = false
        try {
            val channel = AudioFormat.CHANNEL_IN_MONO
            val format = AudioFormat.ENCODING_PCM_16BIT
            val minimum = AudioRecord.getMinBufferSize(VoicePcm.RATE, channel, format)
            check(minimum > 0 && !state.stopping)
            val audio = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, VoicePcm.RATE,
                channel, format, maxOf(minimum, VoicePcm.BLOCK * 4))
            recorder = audio
            check(audio.state == AudioRecord.STATE_INITIALIZED)
            val id = audio.audioSessionId
            fun attach(name: String, factory: () -> AudioEffect?) {
                val enabled = runCatching {
                    val effect = factory() ?: return@runCatching false
                    effects.add(effect)
                    effect.setEnabled(true)
                    effect.enabled
                }.getOrDefault(false)
                state.effects.put(name, enabled)
            }
            attach("noiseSuppressor") { if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(id) else null }
            attach("echoCanceler") { if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(id) else null }
            attach("gainControl") { if (AutomaticGainControl.isAvailable()) AutomaticGainControl.create(id) else null }
            check(!state.stopping)
            output = BufferedOutputStream(FileOutputStream(state.file), 16 * 1024)
            output.write(VoicePcm.wavHeader(0))
            audio.startRecording()
            check(audio.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            started = true
            call.resolve()
            val pcmBlock = ShortArray(VoicePcm.BLOCK)
            val byteBlock = ByteArray(VoicePcm.BLOCK * 2)
            val byteBuf = ByteBuffer.wrap(byteBlock).order(ByteOrder.LITTLE_ENDIAN)
            // Stream directly to disk with no duration limit (capped only at 256 MB WAV ceiling).
            val maxSamples = (256L * 1024 * 1024 - 44L) / 2L
            while (!state.stopping && state.samplesWritten < maxSamples) {
                val n = audio.read(pcmBlock, 0, pcmBlock.size)
                check(n > 0)
                val level = VoicePcm.level(pcmBlock, 0, n)
                byteBuf.clear()
                for (i in 0 until n) byteBuf.putShort(pcmBlock[i])
                output.write(byteBlock, 0, n * 2)
                state.samplesWritten += n
                if (!state.stopping) notifyListeners("voiceLevel", JSObject().apply { put("level", level) })
            }
            output.flush()
            output.close()
            output = null
            if (state.samplesWritten >= 16) {
                RandomAccessFile(state.file, "rw").use { raf ->
                    raf.seek(0)
                    raf.write(VoicePcm.wavHeader((state.samplesWritten * 2L).toInt()))
                }
            }
        } catch (_: Exception) {
            state.failed = true
            runCatching { output?.close() }
            runCatching { state.file.delete() }
            if (!started) {
                synchronized(this) { if (recording === state) recording = null }
                call.reject("无法打开麦克风，请检查权限或其他录音应用。")
            }
        } finally {
            runCatching { output?.close() }
            runCatching { recorder?.stop() }
            effects.forEach { runCatching { it.release() } }
            runCatching { recorder?.release() }
            if (started && !state.stopping) notifyListeners("voiceLimit", JSObject())
        }
    }

    @Synchronized
    private fun detach(): Recording? {
        val state = recording ?: return null
        state.stopping = true
        recording = null
        return state
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        val state = detach()
        if (state == null) {
            call.reject("当前没有录音。")
            return
        }
        // The executor finishes the blocking read and patches the WAV header before returning.
        worker.execute {
            if (state.failed || state.samplesWritten < 16 || !state.file.isFile) {
                runCatching { state.file.delete() }
                call.reject("未录到声音，请重试。")
            } else {
                call.resolve(JSObject().apply {
                    put("audioFilePath", state.file.absolutePath)
                    put("mimeType", "audio/wav")
                    put("durationMs", state.samplesWritten * 1000L / VoicePcm.RATE)
                    put("sampleRate", VoicePcm.RATE)
                    put("hardwareEffects", state.effects)
                })
            }
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        val state = detach()
        worker.execute {
            state?.let { runCatching { it.file.delete() } }
            call.resolve()
        }
    }

    override fun handleOnPause() {
        val state = detach()
        if (state != null) {
            worker.execute { runCatching { state.file.delete() } }
            notifyListeners("voiceCancelled", JSObject())
        }
    }

    override fun handleOnDestroy() {
        val state = detach()
        state?.let { runCatching { it.file.delete() } }
        worker.shutdown()
    }
}
