package nyc.juliet.subwaysfornerds.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test

/** What a widget bullet shows and says: rows name the line themselves, so their bullets stay silent. */
class WidgetBulletTest {
	@Test fun subwayLinesAreDrawnSymbolsNamedOnlyWhenAsked() {
		assertEquals(WidgetBullet(badge = null, description = "Line 6 express"), RouteSymbolGeometry.widgetBullet("6X", named = true))
		assertEquals(WidgetBullet(badge = null, description = null), RouteSymbolGeometry.widgetBullet("6X", named = false))
		assertEquals(WidgetBullet(badge = null, description = "Line SIR"), RouteSymbolGeometry.widgetBullet("SI", named = true))
	}

	@Test fun longUnknownRoutesAreTextBadgesThatFollowNamed() {
		// A ride names its line through the badge; a departure row's bullet adds nothing to the row's own name.
		assertEquals(WidgetBullet(badge = "NJT-FUTURE", description = "Line NJT-FUTURE"), RouteSymbolGeometry.widgetBullet("NJT-FUTURE", named = true))
		assertEquals(WidgetBullet(badge = "NJT-FUTURE", description = null), RouteSymbolGeometry.widgetBullet("NJT-FUTURE", named = false))
	}

	@Test fun regionalBadgesSpeakTheirFullName() {
		assertEquals(WidgetBullet(badge = "HOB–33", description = "PATH HOB–33"), RouteSymbolGeometry.widgetBullet("PATH-HOB-33", named = true))
		assertEquals(WidgetBullet(badge = "HOB–33", description = null), RouteSymbolGeometry.widgetBullet("PATH-HOB-33", named = false))
	}
}
