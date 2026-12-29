package local.deskduo.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int APP_BG_COLOR = Color.rgb(11, 11, 14); // #0B0B0E
    private static final String COMPOSITOR_TICK_JS =
        "(function(){var r=document.getElementById('root');if(!r)return;" +
        "r.style.opacity='0.9999';requestAnimationFrame(function(){r.style.opacity='';});})();";

    private final Runnable repaintKick = () -> {
        if (isFinishing() || isDestroyed() || getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        webView.requestLayout();
        webView.invalidate();
        webView.evaluateJavascript(COMPOSITOR_TICK_JS, null);
    };

    @Override
    public void onCreate(Bundle state) {
        registerPlugin(GatewayClientPlugin.class);
        registerPlugin(BackgroundNotificationsPlugin.class);
        registerPlugin(VoiceRecorderPlugin.class);
        registerPlugin(ButlerSpeechPlugin.class);
        super.onCreate(state);
        if (getWindow() != null) {
            getWindow().getDecorView().setBackgroundColor(APP_BG_COLOR);
        }
        WebView webView = getBridge().getWebView();
        webView.setBackgroundColor(APP_BG_COLOR);
        webView.setWebViewClient(new BridgeWebViewClient(getBridge()) {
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

    @Override
    public void onResume() {
        super.onResume();
        kickWebViewRepaint();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) kickWebViewRepaint();
    }

    @Override
    public void onPause() {
        cancelRepaintKick();
        super.onPause();
    }

    @Override
    public void onDestroy() {
        cancelRepaintKick();
        super.onDestroy();
    }

    private void kickWebViewRepaint() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        webView.onResume();
        webView.resumeTimers();
        webView.invalidate();
        webView.removeCallbacks(repaintKick);
        webView.postDelayed(repaintKick, 32L);
    }

    private void cancelRepaintKick() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView != null) webView.removeCallbacks(repaintKick);
    }
}
