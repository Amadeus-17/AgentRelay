package local.deskduo.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle state) {
        registerPlugin(GatewayClientPlugin.class);
        registerPlugin(BackgroundNotificationsPlugin.class);
        super.onCreate(state);
    }
}
