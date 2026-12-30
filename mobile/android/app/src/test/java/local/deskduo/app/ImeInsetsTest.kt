package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Test

class ImeInsetsTest {
    private val phoneEdgeToEdge = ImeInsets.Bounds(0, 0, 700, 1470)
    private val phoneLegacyDecor = ImeInsets.Bounds(0, 0, 1080, 2400)

    @Test
    fun edgeToEdgeApi35GestureNavAvoidsDockedKeyboardAndRestores() {
        val sysGesture = ImeInsets.Edges(0, 136, 0, 42)

        val closed = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sysGesture,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sysGesture,
            rootIme = ImeInsets.Edges.ZERO,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 42), closed)

        val dockedIme = ImeInsets.Edges(0, 0, 0, 546)
        val open = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sysGesture,
            dispatchedIme = dockedIme,
            rootSystemAndCutout = sysGesture,
            rootIme = dockedIme,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 546), open)
        assertEquals(924, phoneEdgeToEdge.bottom - open.bottom)

        // Candidate bar grows (e.g. Chinese 9-key candidate strip)
        val expandedIme = ImeInsets.Edges(0, 0, 0, 626)
        val expanded = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sysGesture,
            dispatchedIme = expandedIme,
            rootSystemAndCutout = sysGesture,
            rootIme = expandedIme,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 626), expanded)
        assertEquals(844, phoneEdgeToEdge.bottom - expanded.bottom)
    }

    @Test
    fun edgeToEdgeApi35ThreeButtonNavDoesNotAddNavBarToKeyboardHeight() {
        val sys3Btn = ImeInsets.Edges(0, 136, 0, 126)
        val dockedIme = ImeInsets.Edges(0, 0, 0, 546)

        val open = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys3Btn,
            dispatchedIme = dockedIme,
            rootSystemAndCutout = sys3Btn,
            rootIme = dockedIme,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        // max(126, 546) == 546, never 126 + 546
        assertEquals(ImeInsets.Edges(0, 136, 0, 546), open)

        val closed = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys3Btn,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sys3Btn,
            rootIme = ImeInsets.Edges.ZERO,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 126), closed)
    }

    @Test
    fun preShrunkAdjustResizeNeverDoubleCountsWhenInsetsConsumedOrLeaked() {
        val sys = ImeInsets.Edges(0, 100, 0, 100)
        val ime = ImeInsets.Edges(0, 0, 0, 800)
        val preShrunkParent = ImeInsets.Bounds(0, 100, 1080, 1600)

        // Standard AOSP API 30-34: DecorView consumed insets before dispatching to WebView
        val aospConsumed = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = ImeInsets.Edges.ZERO,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sys,
            rootIme = ime,
            decorBounds = phoneLegacyDecor,
            parentBounds = preShrunkParent,
        )
        assertEquals(ImeInsets.Edges.ZERO, aospConsumed)

        // Standard AOSP pre-layout frame: parent still at [0, 100, 1080, 2300] while DecorView
        // already consumed dispatched insets -> still 0 margin (zero 1-frame flash!)
        val preLayoutParent = ImeInsets.Bounds(0, 100, 1080, 2300)
        val aospPreLayout = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = ImeInsets.Edges.ZERO,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sys,
            rootIme = ime,
            decorBounds = phoneLegacyDecor,
            parentBounds = preLayoutParent,
        )
        assertEquals(ImeInsets.Edges.ZERO, aospPreLayout)

        // Quirky OEM / API 26-29: parent ALREADY shrunk for IME, yet raw insets leaked to WebView
        val oemLeaked = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys,
            dispatchedIme = ime,
            rootSystemAndCutout = sys,
            rootIme = ime,
            decorBounds = phoneLegacyDecor,
            parentBounds = preShrunkParent,
        )
        assertEquals(ImeInsets.Edges.ZERO, oemLeaked)
    }

    @Test
    fun partialOsInsetAppliesOnlyExactRemainingKeyboardOverlap() {
        val rootSys = ImeInsets.Edges(0, 100, 0, 100)
        val rootIme = ImeInsets.Edges(0, 0, 0, 800)
        // Parent shrunk for status + nav bars (100 top, 100 bottom) but NOT for 800px IME
        val parentSysOnly = ImeInsets.Bounds(0, 100, 1080, 2300)

        // Variant A: OS inset dispatched insets by 100 (dispatchedIme.bottom == 700)
        val insetDispatched = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = ImeInsets.Edges.ZERO,
            dispatchedIme = ImeInsets.Edges(0, 0, 0, 700),
            rootSystemAndCutout = rootSys,
            rootIme = rootIme,
            decorBounds = phoneLegacyDecor,
            parentBounds = parentSysOnly,
        )
        assertEquals(ImeInsets.Edges(0, 0, 0, 700), insetDispatched)
        assertEquals(1600, parentSysOnly.bottom - insetDispatched.bottom)

        // Variant B: OS leaked raw un-inset dispatched insets (dispatchedIme.bottom == 800)
        val rawDispatched = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = rootSys,
            dispatchedIme = rootIme,
            rootSystemAndCutout = rootSys,
            rootIme = rootIme,
            decorBounds = phoneLegacyDecor,
            parentBounds = parentSysOnly,
        )
        assertEquals(ImeInsets.Edges(0, 0, 0, 700), rawDispatched)
        assertEquals(1600, parentSysOnly.bottom - rawDispatched.bottom)

        // Direct helper matches as well
        assertEquals(
            ImeInsets.Edges(0, 0, 0, 700),
            ImeInsets.computeRemainingMargins(rootSys, rootIme, phoneLegacyDecor, parentSysOnly),
        )
    }

    @Test
    fun floatingOrHardwareKeyboardLeavesZeroWastedGap() {
        val sysGesture = ImeInsets.Edges(0, 136, 0, 42)
        val sys3Btn = ImeInsets.Edges(0, 136, 0, 126)

        val floatingGesture = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sysGesture,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sysGesture,
            rootIme = ImeInsets.Edges.ZERO,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 42), floatingGesture)

        val hardware3Btn = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys3Btn,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sys3Btn,
            rootIme = ImeInsets.Edges.ZERO,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 126), hardware3Btn)
    }

    @Test
    fun displayCutoutPreservedOnTopAndSideEdgesAlongsideIme() {
        val landscapeDecor = ImeInsets.Bounds(0, 0, 1470, 700)
        val sysAndCutout = ImeInsets.Edges(left = 88, top = 72, right = 48, bottom = 42)
        val ime = ImeInsets.Edges(0, 0, 0, 340)

        val margins = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sysAndCutout,
            dispatchedIme = ime,
            rootSystemAndCutout = sysAndCutout,
            rootIme = ime,
            decorBounds = landscapeDecor,
            parentBounds = landscapeDecor,
        )
        assertEquals(ImeInsets.Edges(left = 88, top = 72, right = 48, bottom = 340), margins)

        // Cutout deeper than parent's pre-applied status bar inset
        val parentStatusOnly = ImeInsets.Bounds(0, 80, 1080, 2300)
        val deepCutout = ImeInsets.Edges(0, 120, 0, 100)
        val partialTop = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = deepCutout,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = deepCutout,
            rootIme = ImeInsets.Edges.ZERO,
            decorBounds = phoneLegacyDecor,
            parentBounds = parentStatusOnly,
        )
        assertEquals(ImeInsets.Edges(0, 40, 0, 0), partialTop)
    }

    @Test
    fun repeatedOpenCloseCyclesNeverAccumulateOffset() {
        val sys = ImeInsets.Edges(0, 136, 0, 42)
        val openHeights = listOf(546, 612, 498, 546, 630)
        var current = ImeInsets.Edges.ZERO

        for (imeHeight in openHeights) {
            val ime = ImeInsets.Edges(0, 0, 0, imeHeight)
            current = ImeInsets.computeWebViewMargins(
                dispatchedSystemAndCutout = sys,
                dispatchedIme = ime,
                rootSystemAndCutout = sys,
                rootIme = ime,
                decorBounds = phoneEdgeToEdge,
                parentBounds = phoneEdgeToEdge,
            )
            assertEquals(ImeInsets.Edges(0, 136, 0, imeHeight), current)

            current = ImeInsets.computeWebViewMargins(
                dispatchedSystemAndCutout = sys,
                dispatchedIme = ImeInsets.Edges.ZERO,
                rootSystemAndCutout = sys,
                rootIme = ImeInsets.Edges.ZERO,
                decorBounds = phoneEdgeToEdge,
                parentBounds = phoneEdgeToEdge,
            )
            assertEquals(ImeInsets.Edges(0, 136, 0, 42), current)
        }
    }

    @Test
    fun preLayoutNullAndStaleRootInsetsDegradeSafely() {
        val sys = ImeInsets.Edges(0, 136, 0, 42)
        val ime = ImeInsets.Edges(0, 0, 0, 546)
        val unmeasured = ImeInsets.Bounds(0, 0, 0, 0)

        // Pre-layout + null rootInsets
        val preLayout = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys,
            dispatchedIme = ime,
            rootSystemAndCutout = null,
            rootIme = null,
            decorBounds = unmeasured,
            parentBounds = unmeasured,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 546), preLayout)

        // Stale rootIme == 0 while fresh dispatchedIme == 546
        val staleRootOpen = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys,
            dispatchedIme = ime,
            rootSystemAndCutout = sys,
            rootIme = ImeInsets.Edges.ZERO,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 546), staleRootOpen)

        // Stale rootIme == 546 while fresh dispatchedIme == 0 (keyboard just dismissed)
        val staleRootClose = ImeInsets.computeWebViewMargins(
            dispatchedSystemAndCutout = sys,
            dispatchedIme = ImeInsets.Edges.ZERO,
            rootSystemAndCutout = sys,
            rootIme = ime,
            decorBounds = phoneEdgeToEdge,
            parentBounds = phoneEdgeToEdge,
        )
        assertEquals(ImeInsets.Edges(0, 136, 0, 42), staleRootClose)

        // Negative values defensively clamped to 0
        val clamped = ImeInsets.unionMax(
            ImeInsets.Edges(-10, -20, -5, -1),
            ImeInsets.Edges(0, 0, 0, -40),
        )
        assertEquals(ImeInsets.Edges.ZERO, clamped)
    }
}
