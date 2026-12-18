package nyc.juliet.subwaysfornerds.ui.components

import nyc.juliet.subwaysfornerds.core.Display
import org.junit.Assert.assertEquals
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
