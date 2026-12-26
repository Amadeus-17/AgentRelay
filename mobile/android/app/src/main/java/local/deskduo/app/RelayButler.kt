package local.deskduo.app

import android.Manifest
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

@CapacitorPlugin(name="RelayButler", permissions=[Permission(alias="mic",strings=[Manifest.permission.RECORD_AUDIO])])
class RelayButler : Plugin() {
    private val voice = Executors.newSingleThreadExecutor()
    private var model: Model? = null
    private class Capture(val id:String) {
        @Volatile var stop=false
        @Volatile var cancel=false
    }
    private val current = AtomicReference<Capture?>()
    @Volatile private var background=false

    @PluginMethod fun ask(call:PluginCall) = GatewayConnectionEngine.get(context.applicationContext).butlerCall(call)

    private fun loadModel():Model {
        model?.let {return it}
        val root=File(context.filesDir,"vosk-cn-022")
        val marker=File(root,".complete")
        fun unpack(asset:String, out:File) {
            val names=context.assets.list(asset) ?: error("assets")
            if(names.isEmpty()) context.assets.open(asset).use { src -> out.outputStream().use { src.copyTo(it) } }
            else {out.mkdirs(); names.forEach { unpack("$asset/$it",File(out,it)) }}
        }
        if(!marker.exists()) unpack("voicecn",root)
        return Model(root.absolutePath).also {model=it;marker.createNewFile()}
    }
    @PluginMethod fun release(call:PluginCall){
        current.get()?.apply{cancel=true;stop=true}
        voice.execute { model?.close();model=null;call.resolve() }
    }
    @PluginMethod fun prepare(call:PluginCall){
        if(getPermissionState("mic")!=PermissionState.GRANTED){call.resolve();return}
        voice.execute {
            try {loadModel();call.resolve()} catch(_:Exception){call.reject("中文识别包加载失败，请检查手机存储。")}
            catch(_:LinkageError){call.reject("此设备不支持离线识别。")}
        }
    }
    @PermissionCallback private fun permitted(call:PluginCall){
        if(getPermissionState("mic")!=PermissionState.GRANTED){
            call.reject("请在应用权限里允许使用麦克风，也可以打字。");return
        }
        voice.execute {
            try { loadModel(); call.reject("麦克风已就绪，请再按住说话。") }
            catch(_:Exception){call.reject("中文识别包加载失败，请检查手机存储。")}
            catch(_:LinkageError){call.reject("此设备不支持离线识别。")}
        }
    }
    @PluginMethod fun listen(call:PluginCall){
        if(getPermissionState("mic")!=PermissionState.GRANTED) {
            requestPermissionForAlias("mic",call,"permitted");return
        }
        val state=Capture(call.getString("id") ?: return call.reject("录音编号无效"))
        if(background || !current.compareAndSet(null,state)) {call.reject("请回到管家页面再试。");return}
        voice.execute {
            try {
                val m=loadModel()
                val result=StringBuilder()
                if(!state.stop && !background) {
                    val channel=AudioFormat.CHANNEL_IN_MONO
                    val fmt=AudioFormat.ENCODING_PCM_16BIT
                    val min=AudioRecord.getMinBufferSize(16000,channel,fmt)
                    require(min>0)
                    val mic=AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,16000,channel,fmt,maxOf(16384,min*2))
                    try {
                        if(!state.stop && !background) {
                            mic.startRecording()
                            require(mic.recordingState==AudioRecord.RECORDSTATE_RECORDING)
                            Recognizer(m,16000f).use { rec ->
                                val chunk=ShortArray(800)
                                var total=0
                                while(!state.stop && !background && total<16000*60){
                                    val n=mic.read(chunk,0,chunk.size)
                                    require(n>0)
                                    total+=n
                                    if(rec.acceptWaveForm(chunk,n)) result.append(JSONObject(rec.result).optString("text"))
                                }
                                mic.stop()
                                if(!state.cancel) result.append(JSONObject(rec.finalResult).optString("text"))
                            }
                        }
                    } finally {mic.release()}
                }
                call.resolve(JSObject().put("text",if(state.cancel) "" else result.toString().replace(" ","")))
            } catch(_:Exception){call.reject("无法录音，请检查麦克风权限和占用情况。")}
            catch(_:LinkageError){call.reject("此设备不支持离线识别。")}
            finally {current.compareAndSet(state,null)}
        }
    }
    @PluginMethod fun finish(call:PluginCall){
        current.get()?.takeIf { it.id==call.getString("id") }?.let {
            if(call.getBoolean("cancel",false)==true) it.cancel=true
            it.stop=true
        }
        call.resolve()
    }
    override fun handleOnPause(){background=true;current.get()?.apply{cancel=true;stop=true}}
    override fun handleOnResume(){background=false}
    override fun handleOnDestroy(){
        handleOnPause()
        voice.execute { model?.close();model=null }
        voice.shutdown()
    }
}
