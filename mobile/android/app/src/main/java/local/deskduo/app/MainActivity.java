package local.deskduo.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    static final String APPEARANCE_PREFS = "agentrelay_appearance";
    private static final int DARK_BG_COLOR = Color.parseColor("#0B0B0E");
    private static final int LIGHT_BG_COLOR = Color.parseColor("#F7F3F6");
    private static final int SYSTEM_AND_CUTOUT_TYPES =
        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout();
    private static final String COMPOSITOR_TICK_JS =
        "(function(){var r=document.getElementById('root');if(!r)return;" +
        "r.style.opacity='0.9999';requestAnimationFrame(function(){r.style.opacity='';});})();";

    private View insetsParent;
    private View.OnLayoutChangeListener parentLayoutListener;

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
        registerPlugin(AppAppearancePlugin.class);
        registerPlugin(GatewayClientPlugin.class);
        registerPlugin(BackgroundNotificationsPlugin.class);
        registerPlugin(VoiceRecorderPlugin.class);
        registerPlugin(ButlerSpeechPlugin.class);
        registerPlugin(RelayClipboard.class);
        super.onCreate(state);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        String mode = appearanceMode();
        applyAppearance("system".equals(mode) ? systemDark(getResources().getConfiguration()) : !"light".equals(mode));
        WebView webView = getBridge().getWebView();
        clampWebViewTextZoom(getResources().getConfiguration().fontScale);
        installImeInsetsHandler();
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

    private String appearanceMode() {
        return getSharedPreferences(APPEARANCE_PREFS, MODE_PRIVATE).getString("mode", "dark");
    }

    private static boolean systemDark(Configuration config) {
        return (config.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    @SuppressWarnings("deprecation")
    public void applyAppearance(boolean dark) {
        Window window = getWindow();
        int color = dark ? DARK_BG_COLOR : LIGHT_BG_COLOR;
        View decor = window.getDecorView();
        decor.setBackgroundColor(color);
        getBridge().getWebView().setBackgroundColor(color);
        window.setStatusBarColor(color);
        window.setNavigationBarColor(color);
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            window.setNavigationBarContrastEnforced(false);
        }
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, decor);
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if ("system".equals(appearanceMode()) && getBridge() != null) {
            boolean dark = systemDark(newConfig);
            applyAppearance(dark);
            // Some WebViews update matchMedia late or skip the change event.
            getBridge().getWebView().evaluateJavascript(
                "window.__relayTheme && window.__relayTheme(" + dark + ")", null);
        }
        clampWebViewTextZoom(newConfig.fontScale);
        requestWebViewInsets();
    }

    @Override
    public void onResume() {
        super.onResume();
        requestWebViewInsets();
        kickWebViewRepaint();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            requestWebViewInsets();
            kickWebViewRepaint();
        }
    }

    @Override
    public void onPause() {
        cancelRepaintKick();
        super.onPause();
    }

    @Override
    public void onDestroy() {
        cancelRepaintKick();
        if (insetsParent != null && parentLayoutListener != null) {
            insetsParent.removeOnLayoutChangeListener(parentLayoutListener);
            insetsParent = null;
            parentLayoutListener = null;
        }
        super.onDestroy();
    }

    private void installImeInsetsHandler() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;

        ViewCompat.setOnApplyWindowInsetsListener(webView, (view, windowInsets) -> {
            applyWebViewInsets(view, windowInsets);
            return WindowInsetsCompat.CONSUMED;
        });

        ViewParent parent = webView.getParent();
        if (parent instanceof View) {
            View parentView = (View) parent;
            if (insetsParent != null && parentLayoutListener != null) {
                insetsParent.removeOnLayoutChangeListener(parentLayoutListener);
            }
            insetsParent = parentView;
            parentLayoutListener = (v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
                if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) {
                    webView.post(() -> {
                        if (webView.isAttachedToWindow()) {
                            ViewCompat.requestApplyInsets(webView);
                        }
                    });
                }
            };
            parentView.addOnLayoutChangeListener(parentLayoutListener);
        }

        ViewCompat.requestApplyInsets(webView);
    }

    private void requestWebViewInsets() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null || !webView.isAttachedToWindow()) return;
        ViewCompat.requestApplyInsets(webView);
    }

    private void applyWebViewInsets(View webView, WindowInsetsCompat dispatchedInsets) {
        ViewGroup.LayoutParams rawParams = webView.getLayoutParams();
        if (!(rawParams instanceof ViewGroup.MarginLayoutParams)) return;
        ViewGroup.MarginLayoutParams mlp = (ViewGroup.MarginLayoutParams) rawParams;

        ImeInsets.Edges dispatchedSys = toEdges(dispatchedInsets.getInsets(SYSTEM_AND_CUTOUT_TYPES));
        ImeInsets.Edges dispatchedIme = toEdges(dispatchedInsets.getInsets(WindowInsetsCompat.Type.ime()));

        View decorView = getWindow() != null ? getWindow().getDecorView() : null;
        WindowInsetsCompat rootInsets = decorView != null ? ViewCompat.getRootWindowInsets(decorView) : null;
        ImeInsets.Edges rootSys = rootInsets != null ? toEdges(rootInsets.getInsets(SYSTEM_AND_CUTOUT_TYPES)) : null;
        ImeInsets.Edges rootIme = rootInsets != null ? toEdges(rootInsets.getInsets(WindowInsetsCompat.Type.ime())) : null;

        ViewParent parent = webView.getParent();
        View parentView = parent instanceof View ? (View) parent : null;
        ImeInsets.Bounds decorBounds = boundsInWindow(decorView, false);
        ImeInsets.Bounds parentBounds = boundsInWindow(parentView, true);

        ImeInsets.Edges margins = ImeInsets.computeWebViewMargins(
            dispatchedSys,
            dispatchedIme,
            rootSys,
            rootIme,
            decorBounds,
            parentBounds
        );

        if (mlp.leftMargin != margins.left
            || mlp.topMargin != margins.top
            || mlp.rightMargin != margins.right
            || mlp.bottomMargin != margins.bottom) {
            mlp.leftMargin = margins.left;
            mlp.topMargin = margins.top;
            mlp.rightMargin = margins.right;
            mlp.bottomMargin = margins.bottom;
            webView.setLayoutParams(mlp);
        }
    }

    private static ImeInsets.Edges toEdges(Insets insets) {
        return new ImeInsets.Edges(insets.left, insets.top, insets.right, insets.bottom);
    }

    private static ImeInsets.Bounds boundsInWindow(View view, boolean insetPadding) {
        if (view == null) return new ImeInsets.Bounds(0, 0, 0, 0);
        int width = view.getWidth();
        int height = view.getHeight();
        if (width <= 0 || height <= 0) return new ImeInsets.Bounds(0, 0, 0, 0);
        int[] loc = new int[2];
        view.getLocationInWindow(loc);
        int left = loc[0] + (insetPadding ? view.getPaddingLeft() : 0);
        int top = loc[1] + (insetPadding ? view.getPaddingTop() : 0);
        int right = loc[0] + width - (insetPadding ? view.getPaddingRight() : 0);
        int bottom = loc[1] + height - (insetPadding ? view.getPaddingBottom() : 0);
        return new ImeInsets.Bounds(left, top, right, bottom);
    }

    private void clampWebViewTextZoom(float fontScale) {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        int zoom = Math.min(108, Math.max(100, Math.round(fontScale * 100f)));
        webView.getSettings().setTextZoom(zoom);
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
