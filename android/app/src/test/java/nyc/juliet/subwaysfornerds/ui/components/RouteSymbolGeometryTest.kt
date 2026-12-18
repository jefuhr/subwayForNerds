package nyc.juliet.subwaysfornerds.ui.components

import nyc.juliet.subwaysfornerds.core.Display
import org.junit.Assert.assertEquals
import org.junit.Test

/** Bullet proportions shared by the app's Compose bullets and the widget's drawn bullets (issue #38). */
class RouteSymbolGeometryTest {
	@Test fun lettersFillAboutHalfTheBulletAndShrinkForDiamondsAndLongNames() {
		assertEquals(21.08f, RouteSymbolGeometry.labelSize(Display.routeSymbol("A")!!, 34f), 0.01f)
		assertEquals(16.44f, RouteSymbolGeometry.labelSize(Display.routeSymbol("6X")!!, 34f), 0.01f)
		assertEquals(11.80f, RouteSymbolGeometry.labelSize(Display.routeSymbol("SI")!!, 34f), 0.01f)
	}

	@Test fun diamondsStandOnTheirCornersSlightlyOutsideTheirFrame() {
		val points = RouteSymbolGeometry.diamond(100f)
		assertEquals(listOf(50f to -9f, 109f to 50f, 50f to 109f, -9f to 50f), points)
	}
}
