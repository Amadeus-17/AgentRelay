package local.deskduo.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle state) {
        registerPlugin(GatewayClientPlugin.class);
        registerPlugin(BackgroundNotificationsPlugin.class);
        registerPlugin(VoiceRecorderPlugin.class);
        registerPlugin(ButlerSpeechPlugin.class);
        super.onCreate(state);
        getBridge().getWebView().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return intercept(request.getUrl().toString()) || super.shouldOverrideUrlLoading(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return intercept(url) || super.shouldOverrideUrlLoading(view, url);
            }

            private boolean intercept(String url) {
                NavigationRoute route = NavigationRoute.resolve(url, getBridge().getLocalUrl(), getBridge().getServerUrl());
                if (route == NavigationRoute.LOCAL) return false;
                if (route == NavigationRoute.EXTERNAL) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url).normalizeScheme()));
                    } catch (ActivityNotFoundException ignored) {
                        // Keep the app visible when no browser is installed.
                    }
                }
                return true;
            }
        });
    }
}
