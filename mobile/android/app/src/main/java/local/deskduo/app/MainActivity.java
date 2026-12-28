package local.deskduo.app;

import android.content.res.Configuration;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int SYSTEM_AND_CUTOUT_TYPES =
        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout();

    private View insetsParent;
    private View.OnLayoutChangeListener parentLayoutListener;

    @Override
    public void onCreate(Bundle state) {
        registerPlugin(GatewayClientPlugin.class);
        registerPlugin(RelayClipboard.class);
        registerPlugin(RelayButler.class);
        registerPlugin(BackgroundNotificationsPlugin.class);
        registerPlugin(SystemAppearancePlugin.class);
        super.onCreate(state);
        clampWebViewTextZoom(getResources().getConfiguration().fontScale);
        SystemAppearancePlugin.apply(
            this,
            false,
            SystemAppearancePlugin.DEFAULT_DARK_TOP,
            SystemAppearancePlugin.DEFAULT_DARK_BOTTOM
        );
        installImeInsetsHandler();
    }

    @Override
    public void onResume() {
        super.onResume();
        clampWebViewTextZoom(getResources().getConfiguration().fontScale);
        requestWebViewInsets();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        clampWebViewTextZoom(newConfig != null ? newConfig.fontScale : getResources().getConfiguration().fontScale);
        requestWebViewInsets();
    }

    @Override
    public void onDestroy() {
        if (insetsParent != null && parentLayoutListener != null) {
            insetsParent.removeOnLayoutChangeListener(parentLayoutListener);
            insetsParent = null;
            parentLayoutListener = null;
        }
        super.onDestroy();
    }

    private void installImeInsetsHandler() {
        if (bridge == null) return;
        WebView webView = bridge.getWebView();
        if (webView == null) return;

        // Authoritative single-source-of-truth insets handler on the WebView (supersedes
        // Capacitor's edgeToEdgeHandler even before a `cap sync` refreshes capacitor.config.json).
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
        if (bridge == null) return;
        WebView webView = bridge.getWebView();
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
        if (bridge == null) return;
        WebView webView = bridge.getWebView();
        if (webView == null) return;
        int zoom = Math.min(108, Math.max(100, Math.round(fontScale * 100f)));
        webView.getSettings().setTextZoom(zoom);
    }
}
