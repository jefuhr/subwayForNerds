package nyc.juliet.subwaysfornerds.ui.components

import nyc.juliet.subwaysfornerds.core.Display
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Bullet proportions shared by the app's Compose bullets and the widget's drawn bullets (issue #38). */
class RouteSymbolGeometryTest {
	private val sides = listOf(26f, 34f, 39f, 52f, 68f)

	@Test fun lettersFillAboutHalfTheBulletAndShrinkForDiamondsAndLongNames() {
		assertEquals(21.08f, RouteSymbolGeometry.labelSize(Display.routeSymbol("A")!!, 34f), 0.01f)
		assertEquals(16.44f, RouteSymbolGeometry.labelSize(Display.routeSymbol("6X")!!, 34f), 0.01f)
		assertEquals(11.80f, RouteSymbolGeometry.labelSize(Display.routeSymbol("SI")!!, 34f), 0.01f)
	}

	@Test fun diamondsStandOnTheirCornersSlightlyOutsideTheirFrame() {
		val points = RouteSymbolGeometry.diamond(100f)
		assertEquals(listOf(50f to -9f, 109f to 50f, 50f to 109f, -9f to 50f), points)
	}

	@Test fun theSelectionRingClearsTheDrawnShapeByTheSameGap() {
		val ring = 2f
		for (side in sides) {
			for (route in listOf("6", "6X", "7X", "FX", "Q")) {
				val symbol = Display.routeSymbol(route)!!
				val padding = RouteSymbolGeometry.selectionPadding(symbol, side, ring)
				val innerRadius = side / 2 + padding - ring
				val drawnRadius = RouteSymbolGeometry.drawnSide(symbol, side) / 2
				assertTrue("$route at $side", innerRadius - drawnRadius >= 1f - 1e-4f)
				// The padding also holds the points, so a faded bullet's layer does not cut them off.
				assertTrue("$route at $side", padding >= (RouteSymbolGeometry.drawnSide(symbol, side) - side) / 2)
			}
		}
		// Circles keep the padding they had before express diamonds.
		assertEquals(3f, RouteSymbolGeometry.selectionPadding(Display.routeSymbol("6")!!, 26f, ring), 0f)
		assertEquals(3f, RouteSymbolGeometry.selectionPadding(null, 26f, ring), 0f)
	}

	/**
	 * The gap between the drawn circle or diamond point and the inside of the selection ring, in pixels,
	 * the way Compose lays it out: the frame and the padding are each rounded to whole pixels, and
	 * `Modifier.border` rounds its stroke up (`ceil(width.toPx())`) and draws it inside the ring's bounds.
	 */
	private fun ringGapPx(route: String, side: Float, density: Float): Float {
		val symbol = Display.routeSymbol(route)!!
		val ring = 2f
		val frame = Math.round(side * density)
		val padding = Math.round(RouteSymbolGeometry.selectionPadding(symbol, side, ring) * density)
		val stroke = Math.ceil((ring * density).toDouble()).toFloat()
		return padding - stroke - (RouteSymbolGeometry.drawnSide(symbol, frame.toFloat()) - frame) / 2
	}

	private val roundedSides = listOf(26f, 30.3f, 34f, 36.666668f, 39f, 52f)
	private val ringRoutes = listOf("6", "6X", "7X", "FX", "Q")

	@Test fun theRingClearsThePointsAfterComposeRoundsToPixels() {
		// mdpi and up (every Android phone): the ring never touches the circle or a diamond's points.
		// Rounding the padding and the stroke can take up to about 1 px off the 1 dp the padding budgets.
		for (density in listOf(1f, 1.5f, 2f, 2.625f, 2.75f, 3f, 3.25f, 3.375f, 3.5f, 4f)) {
			for (side in roundedSides) for (route in ringRoutes) {
				val gap = ringGapPx(route, side, density)
				assertTrue("$route at $side dp, density $density: gap $gap px", gap > 0f && gap >= density - 1f)
			}
		}
	}

	@Test fun atLowDensityTheRingCanTouchTheShape() {
		// ldpi (0.75): 2 dp rounds to a 2 px stroke inside 2 px of padding, so a circle touches its ring
		// and one diamond size overlaps by 0.07 px. Pinned here so a change at this density is deliberate.
		val gaps = roundedSides.flatMap { side -> ringRoutes.map { route -> Triple(route, side, ringGapPx(route, side, 0.75f)) } }
		for ((route, side, gap) in gaps.filter { it.first == "6" || it.first == "Q" }) assertEquals("$route at $side dp", 0f, gap, 1e-4f)
		assertEquals(-0.07f, gaps.minOf { it.third }, 0.005f)
		assertTrue("No ring covers a shape by a visible amount at ldpi: $gaps", gaps.all { it.third > -0.5f })
	}

	@Test fun namesTooLongForACircleGetAMeasuredBadge() {
		assertFalse(RouteSymbolGeometry.fitsInSymbol(routeSymbolFor("NJT-FUTURE")))
		assertFalse(RouteSymbolGeometry.fitsInSymbol(routeSymbolFor("ABCD")))
		for (route in listOf("A", "6X", "GS", "SI", "SIR", "SS")) assertTrue(route, RouteSymbolGeometry.fitsInSymbol(routeSymbolFor(route)))
	}

	@Test fun drawnSideIsPointToPointForDiamonds() {
		assertEquals(30.68f, RouteSymbolGeometry.drawnSide(Display.routeSymbol("6X")!!, 26f), 0.001f)
		assertEquals(26f, RouteSymbolGeometry.drawnSide(Display.routeSymbol("6")!!, 26f), 0f)
	}

	@Test fun widgetBitmapsAreSharedPerLineAndSizeAndCapped() {
		// One bitmap per line and pixel size, however many rows and responsive sizes draw it.
		assertEquals(RouteSymbolGeometry.bitmapKey("6X", 47), RouteSymbolGeometry.bitmapKey("6X", 47))
		assertTrue(RouteSymbolGeometry.bitmapKey("6X", 47) != RouteSymbolGeometry.bitmapKey("6", 47))
		assertTrue(RouteSymbolGeometry.bitmapKey("6X", 47) != RouteSymbolGeometry.bitmapKey("6X", 48))
		assertEquals(47, RouteSymbolGeometry.widgetBitmapPx(47))
		assertEquals(RouteSymbolGeometry.maxWidgetBitmapPx, RouteSymbolGeometry.widgetBitmapPx(500))
		assertEquals(1, RouteSymbolGeometry.widgetBitmapPx(0))
	}
}
