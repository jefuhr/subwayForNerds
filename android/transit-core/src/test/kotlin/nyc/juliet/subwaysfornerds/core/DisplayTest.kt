package nyc.juliet.subwaysfornerds.core

import org.junit.Assert.*
import org.junit.Test

class DisplayTest {
	private val now = 1_800_000_000.0
	private fun station(id: String) = Station(id, id, "M", listOf("A"), 40.7, -74.0)
	private fun row(key: String, part: String = "one", time: Double? = now + 60) = Departure(key, "trip", "A", "Uptown", "NORTH", "stop", part, "platform", time, time, pattern = "Local", patternSource = "inferred", location = "", feed = "gtfs-ace", timestamp = now)
	/** Drawn bullets must match the MTA's route symbols (issue #38). */
	@Test fun expressRoutesAreDiamondsLabeledWithoutTheX() {
		for ((route, label) in listOf("6X" to "6", "7X" to "7", "FX" to "F")) {
			val symbol = Display.routeSymbol(route)!!
			assertEquals(label, symbol.label); assertTrue(symbol.express); assertEquals("Line $label express", symbol.accessibilityName)
		}
		assertEquals(RouteSymbol("6", express = false, darkInk = false), Display.routeSymbol("6"))
		assertEquals("S", Display.routeSymbol("GS")!!.label); assertEquals("SIR", Display.routeSymbol("SI")!!.label)
		assertEquals("Line A", Display.routeSymbol("A")!!.accessibilityName)
		assertNull(Display.routeSymbol("PATH-HOB-33")); assertNull(Display.routeSymbol("NJT-HBLR"))
	}
	@Test fun everyLineIsNamedTheWayItsBulletIs() {
		assertEquals("Line 6 express", Display.routeAccessibilityName("6X"))
		assertEquals("Line 6", Display.routeAccessibilityName("6"))
		assertEquals("Line S", Display.routeAccessibilityName("GS"))
		assertEquals("Line SIR", Display.routeAccessibilityName("SI"))
		assertEquals("NJ Transit Hudson–Bergen Light Rail", Display.routeAccessibilityName("NJT-HBLR"))
		assertEquals("PATH NWK–WTC", Display.routeAccessibilityName("PATH-NWK-WTC"))
	}
	@Test fun filterButtonsNameTheLineLikeItsBullet() {
		assertEquals("Filter line 6 express", Display.routeFilterAccessibilityName("6X"))
		assertEquals("Filter line 7 express", Display.routeFilterAccessibilityName("7X"))
		assertEquals("Filter line F express", Display.routeFilterAccessibilityName("FX"))
		assertEquals("Filter line 4", Display.routeFilterAccessibilityName("4"))
		assertEquals("Filter line SIR", Display.routeFilterAccessibilityName("SI"))
		assertEquals("Filter NJ Transit Hudson–Bergen Light Rail", Display.routeFilterAccessibilityName("NJT-HBLR"))
	}
	@Test fun onlyTheBroadwayLinesUseBlackLetters() {
		val routes = listOf("1", "2", "3", "4", "5", "6", "6X", "7", "7X", "A", "C", "E", "B", "D", "F", "FX", "M", "G", "J", "Z", "L", "N", "Q", "R", "W", "GS", "FS", "H", "SI")
		assertEquals(listOf("N", "Q", "R", "W"), routes.filter { Display.routeSymbol(it)!!.darkInk })
	}
	@Test fun predictionAndGpsClocksStayIndependent() {
		assertEquals(Freshness.LIVE, TransitDisplay.freshness(now - 60, now, 60.0))
		assertEquals(Freshness.STALE, TransitDisplay.freshness(now - 61, now, 60.0))
		val position = VehiclePosition("gps", "njt-bus-g2", "1", "NJT-HBLR", lat = 40.7, lon = -74.0, timestamp = now - 61, fetchedAt = now)
		assertTrue(TransitDisplay.vehiclePosition(position, now)!!.lastKnown)
		assertNull(TransitDisplay.vehiclePosition(position.copy(timestamp = now - 301), now))
		assertNull(TransitDisplay.vehiclePosition(position.copy(timestamp = now + 61), now))
		assertEquals("last estimate", TransitDisplay.countdown(now + 60, now - 61, now, staleAfter = 60.0).unit)
	}
	@Test fun combinedBoardsKeepBothBoardingOpportunitiesAndConservativeSourceAge() {
		val a = station("one"); val b = station("two")
		val combined = CombinedBoards.station("combined:test", "Both", listOf("one", "two"), listOf(a, b))!!
		val first = Board(a, now, listOf(SourceState("feed", now - 10, now, null)), listOf(row("same")))
		val second = Board(b, now, listOf(SourceState("feed", null, now, "down")), listOf(row("same")))
		val merged = CombinedBoards.merge(combined, listOf(MemberBoardSnapshot(a, first), MemberBoardSnapshot(b, second, cached = true)))
		assertEquals(2, merged.board.departures.size); assertEquals(2, merged.origins.size)
		assertEquals(setOf("one", "two"), merged.origins.values.map { it.station.id }.toSet())
		assertNull(merged.board.sources.single().timestamp); assertEquals(1, merged.cachedDepartureKeys.size)
	}
	@Test fun favoritesCannotHighlightHistoricalOrWrongProviderConsists() {
		val consist = Consist(listOf(ConsistCar("001", "R160A")), now, now)
		val favorites = TrainFavorites(cars = listOf("nyct:R160:001"))
		assertNotNull(favorites.match(consist, "gtfs-ace", now)); assertNull(favorites.match(consist, "path", now))
		assertNull(favorites.match(consist, "gtfs-si", now)); assertNull(favorites.match(consist, "gtfs-ace", now, cached = true))
		assertNull(favorites.match(consist.copy(updatedAt = now - 301), "gtfs-ace", now))
	}
	@Test fun sourceTimesAreNotGeneratedTimesAndPositionalPathKeysStayRestricted() {
		assertNull(OfflineIdentity.boardSourceTimestamp(Board(station("one"), now)))
		assertTrue(OfflineIdentity.isPositionalTrip("path|station|position"))
		assertFalse(OfflineIdentity.isPositionalTrip("gtfs-ace|trip"))
		assertEquals("estimate passed", OfflineDisplay.prediction(now - 1, now - 100, now, OfflineSettings()).unit)
		assertEquals("last estimate", OfflineDisplay.prediction(now + 60, now - 1801, now, OfflineSettings()).unit)
	}
	@Test fun stationSelectionPrefersCombinedAtEqualDistanceAndRadiusIsExclusive() {
		val one = station("one"); val both = one.copy(id = "combined:test")
		val location = StationLocation(40.7, -74.0, now)
		assertEquals(both, StationSelection("closest").select(listOf(one, both), emptyList(), location, now = now))
		assertFalse(StationSelection().includesFavorite(5280 * 0.3048))
		assertFalse(location.isUsable(now + 300))
	}
}
