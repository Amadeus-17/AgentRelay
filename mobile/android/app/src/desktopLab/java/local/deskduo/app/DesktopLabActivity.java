package local.deskduo.app;

import android.os.Bundle;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

public class DesktopLabActivity extends BridgeActivity {
    @Override public void onCreate(Bundle saved) {
        registerPlugin(UsbLab.class);
        super.onCreate(saved);
        android.view.View host = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(host, (v, insets) -> {
            var pad = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                    | WindowInsetsCompat.Type.ime());
            v.setPadding(pad.left, pad.top, pad.right, pad.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(host);
    }

    @CapacitorPlugin(name = "UsbLab")
    public static class UsbLab extends Plugin {
        @PluginMethod public void request(PluginCall call) {
            try (var input = getContext().openFileInput("usb-lab.json");
                 var sock = new LocalSocket(LocalSocket.SOCKET_STREAM)) {
                var config = new JSONObject(new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8)).readLine());
                String key = config.getString("secret");
                int port = config.getInt("port");
                if (!key.matches("[a-f0-9]{64}") || port < 1 || port > 65535) throw new IllegalStateException();
                sock.connect(new LocalSocketAddress("agentrelay.lab." + port, LocalSocketAddress.Namespace.ABSTRACT));
                sock.setSoTimeout(25000);
                var request = new JSONObject(call.getData().toString()).put("secret", key);
                sock.getOutputStream().write((request.toString() + "\n").getBytes(StandardCharsets.UTF_8));
                var reader = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
                call.resolve(new JSObject(reader.readLine()));
            } catch (Exception ignored) {
                call.reject("USB 测试连接中断，请核对原会话。");
            }
        }
    }
}
