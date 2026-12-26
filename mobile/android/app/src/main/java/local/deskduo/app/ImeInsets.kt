package local.deskduo.app

/**
 * Pure, framework-free geometry helper for unified WebView WindowInsets avoidance
 * covering system bars, display cutouts, and docked soft keyboards (IME) with
 * zero double-counting across Android API 26 through API 35+/36+.
 */
object ImeInsets {
    data class Edges(
        @JvmField val left: Int,
        @JvmField val top: Int,
        @JvmField val right: Int,
        @JvmField val bottom: Int,
    ) {
        companion object {
            @JvmField
            val ZERO = Edges(0, 0, 0, 0)
        }
    }

    data class Bounds(
        @JvmField val left: Int,
        @JvmField val top: Int,
        @JvmField val right: Int,
        @JvmField val bottom: Int,
    ) {
        val isValid: Boolean
            get() = right > left && bottom > top
    }

    /**
     * Computes how much [parentBounds] is already inset inward from [decorBounds] on each edge
     * (for example when pre-API-35 `adjustResize` or an OEM window frame has already shrunk the
     * WebView's parent container). Returns [Edges.ZERO] before first layout or when full-screen.
     */
    @JvmStatic
    fun alreadyInset(decorBounds: Bounds, parentBounds: Bounds): Edges {
        if (!decorBounds.isValid || !parentBounds.isValid) return Edges.ZERO
        return Edges(
            left = maxOf(0, parentBounds.left - decorBounds.left),
            top = maxOf(0, parentBounds.top - decorBounds.top),
            right = maxOf(0, decorBounds.right - parentBounds.right),
            bottom = maxOf(0, decorBounds.bottom - parentBounds.bottom),
        )
    }

    /**
     * Componentwise non-negative union (`max(0, systemAndCutout, ime)`).
     */
    @JvmStatic
    fun unionMax(systemAndCutout: Edges, ime: Edges): Edges = Edges(
        left = maxOf(0, systemAndCutout.left, ime.left),
        top = maxOf(0, systemAndCutout.top, ime.top),
        right = maxOf(0, systemAndCutout.right, ime.right),
        bottom = maxOf(0, systemAndCutout.bottom, ime.bottom),
    )

    /**
     * Computes absolute margins to assign to the WebView so its content clears system bars,
     * display cutouts, and any docked IME without double-counting space already shrunk by the
     * OS/OEM window frame.
     *
     * Formula (per edge, absolute — never accumulated):
     * - `dispatchedTarget = max(0, dispatchedSystemAndCutout, dispatchedIme)`
     * - `already = alreadyInset(decorBounds, parentBounds)`
     * - `windowTarget = max(rootTarget, dispatchedTarget)`
     * - `remainingFromWindow = max(0, windowTarget - already)`
     * - `margin = min(dispatchedTarget, remainingFromWindow)`
     */
    @JvmStatic
    fun computeWebViewMargins(
        dispatchedSystemAndCutout: Edges,
        dispatchedIme: Edges,
        rootSystemAndCutout: Edges?,
        rootIme: Edges?,
        decorBounds: Bounds,
        parentBounds: Bounds,
    ): Edges {
        val dispatchedTarget = unionMax(dispatchedSystemAndCutout, dispatchedIme)
        val already = alreadyInset(decorBounds, parentBounds)
        val rootTarget = if (rootSystemAndCutout != null || rootIme != null) {
            unionMax(rootSystemAndCutout ?: Edges.ZERO, rootIme ?: Edges.ZERO)
        } else {
            dispatchedTarget
        }
        val windowTarget = unionMax(rootTarget, dispatchedTarget)
        return Edges(
            left = minOf(dispatchedTarget.left, maxOf(0, windowTarget.left - already.left)),
            top = minOf(dispatchedTarget.top, maxOf(0, windowTarget.top - already.top)),
            right = minOf(dispatchedTarget.right, maxOf(0, windowTarget.right - already.right)),
            bottom = minOf(dispatchedTarget.bottom, maxOf(0, windowTarget.bottom - already.bottom)),
        )
    }

    /**
     * Computes remaining overlap directly from window-relative insets and parent bounds.
     */
    @JvmStatic
    fun computeRemainingMargins(
        systemAndCutout: Edges,
        ime: Edges,
        decorBounds: Bounds,
        parentBounds: Bounds,
    ): Edges {
        val target = unionMax(systemAndCutout, ime)
        val already = alreadyInset(decorBounds, parentBounds)
        return Edges(
            left = maxOf(0, target.left - already.left),
            top = maxOf(0, target.top - already.top),
            right = maxOf(0, target.right - already.right),
            bottom = maxOf(0, target.bottom - already.bottom),
        )
    }
}
