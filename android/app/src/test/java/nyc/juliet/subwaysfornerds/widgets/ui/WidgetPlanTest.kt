package nyc.juliet.subwaysfornerds.widgets.ui

import nyc.juliet.subwaysfornerds.core.Departure
import nyc.juliet.subwaysfornerds.core.WidgetDisplay
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetColumn
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetDeparture
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetSnapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Text size, large-text layout, row counts and payload of each widget size (issue #56). */
class WidgetPlanTest {
	private val now = 1_800_000_000.0
	private val busyRoutes = listOf("1", "2", "3", "7", "7X", "N", "Q", "R", "W", "S")
	private val sizes = TransitWidget.SIZES.map { it.width.value to it.height.value }

	private fun row(direction: String, index: Int, route: String, track: String, detail: String = "") = WidgetDeparture(
		Departure(key = "$direction$index", tripKey = "t$direction$index", route = route, destination = "Coney Island-Stillwell Av", direction = direction,
			stopId = "D28", partId = "D28", area = "Brighton", time = now + index * 60, pattern = "Local", patternSource = "reported", location = "", feed = "gtfs-nqrw", timestamp = now - 20),
		cached = false, groupLabel = track, homeDetail = detail,
	)
	private fun board(count: Int = 14, routes: List<String> = busyRoutes, groupedBy: String = "direction", display: WidgetDisplay = WidgetDisplay(), tracks: Int = 1,
		directions: List<String> = listOf("NORTH", "SOUTH"), detail: String = "") = WidgetSnapshot(
		stationID = "44", stationName = "Times Sq-42 St", sourceTime = now - 20, generatedAt = now, estimated = false, groupedBy = groupedBy, display = display,
		columns = directions.map { direction -> WidgetColumn(direction, direction, (0 until count).map { row(direction, it, routes[it % routes.size], "Track ${it % tracks}", detail) }) },
	)
	private fun plan(snapshot: WidgetSnapshot, width: Float, height: Float, fontScale: Float, limits: WidgetLimits = WidgetLimits()) =
		WidgetPlan(snapshot, width, height, fontScale, lockScreen = false, now = now, limits = limits)
	private fun estimate(snapshot: WidgetSnapshot, density: Float, fontScale: Float, limits: WidgetLimits = WidgetLimits()) =
		WidgetBudget.estimate(sizes.map { (width, height) -> plan(snapshot, width, height, fontScale, limits) }, density)

	@Test fun textStopsGrowingAt135PercentAfterTheSystemScalesIt() {
		for ((fontScale, shown) in listOf(0.85f to 0.85f, 1f to 1f, 1.3f to 1.3f, 1.5f to 1.35f, 2f to 1.35f)) {
			val large = WidgetMetrics(small = false, compact = false, fontScale = fontScale)
			for ((size, base) in listOf(large.title to 15f, large.time to 15f, large.destination to 12.5f, large.detail to 10f, large.footer to 10f, large.groupHeader to 8f, large.dot to 7f)) {
				assertEquals("$base dp at ${fontScale}x", base * shown, size, 0.01f)
				// The launcher multiplies sp by the system scale, so this is what appears on screen.
				assertEquals("$base dp on screen at ${fontScale}x", base * shown, large.sp(size).value * fontScale, 0.01f)
			}
			assertEquals("bullets follow text at ${fontScale}x", 20f * shown, large.bullet, 0.01f)
		}
		val small = WidgetMetrics(small = true, compact = true, fontScale = 2f)
		assertEquals("small widgets keep their size", 13f, small.sp(small.title).value * 2f, 0.01f)
	}

	@Test fun largeTextMovesTheDestinationAndReportTimeBelowOnlyWhereTheyDoNotFit() {
		for ((width, height) in sizes.filter { (width, height) -> width >= 170 && height >= 120 }) {
			val usual = plan(board(), width, height, 1f)
			// 180 dp has room for neither at any text size: the title and destination used to be squeezed to nothing.
			assertEquals("destination at $width x $height at 1x", width < 200, usual.destinationBelow)
			assertEquals("report time at $width x $height at 1x", width < 200, usual.reportBelow)
			for (fontScale in listOf(1.3f, 2f)) assertTrue("$width x $height at ${fontScale}x", plan(board(), width, height, fontScale).destinationBelow)
		}
		assertTrue("the report time squeezes the title out at 250 dp", plan(board(), 250f, 180f, 2f).reportBelow)
		assertFalse("both fit at 320 dp", plan(board(), 320f, 380f, 2f).reportBelow)
		val wide = plan(board(), 600f, 380f, 2f)
		assertFalse("a wide column keeps one line", wide.destinationBelow || wide.reportBelow)
		// A ride's title is only "Your ride", and its report time is already repeated below it.
		assertFalse(plan(board().copy(rideKey = "ride"), 250f, 180f, 2f).reportBelow)
	}

	/** The cases issue #56's review measured with cut clocks, and the ones that were whole and must stay two columns. */
	@Test fun directionsStackOnlyWhereTwoColumnsWouldCutAClock() {
		val path = board(routes = listOf("PATH-HOB-33"), directions = listOf("TO_NY", "TO_NJ"))
		for (fontScale in listOf(1f, 1.2f, 1.3f, 2f)) for (compact in listOf(true, false)) {
			val subway = board(display = WidgetDisplay(compact = compact))
			val large = fontScale > 1f
			for ((width, height) in sizes) {
				val case = "$width x $height at ${fontScale}x, compact $compact"
				assertEquals("subway $case", width == 110f || width == 180f && height == 180f && large, plan(subway, width, height, fontScale).stacked)
				if (compact) assertEquals("PATH $case", width <= 180f || width == 250f && height > 110f && large, plan(path, width, height, fontScale).stacked)
			}
		}
	}

	@Test fun stackedDirectionsEachKeepATrainAndDropWhatDoesNotFit() {
		for (detail in listOf("", "Track 4 · R211A")) {
			val smallest = plan(board(detail = detail), 110f, 110f, 2f)
			assertEquals(1, smallest.rows)
			assertFalse("no height for a second line each", smallest.destinationBelow || smallest.showDetail)
			assertEquals(WidgetPlan.Destination.BESIDE, smallest.destination)
		}
		val path = board(routes = listOf("PATH-HOB-33"), directions = listOf("TO_NY", "TO_NJ"))
		assertFalse("the badge, which names the line's ends, takes the room", plan(path, 110f, 110f, 1f).run { destinationBelow || fitsBeside("PATH-HOB-33") })
		assertTrue(plan(path, 180f, 110f, 1f).run { destination == WidgetPlan.Destination.BESIDE && fitsBeside("PATH-HOB-33") })
		// One very long name does not take the destination from the rows that have room for it.
		val long = plan(board(routes = listOf("PATH-NWK-WTC", "PATH-JSQ-33-HOB"), directions = listOf("TO_NY", "TO_NJ"), display = WidgetDisplay(compact = false)), 250f, 180f, 2f)
		assertEquals(WidgetPlan.Destination.BESIDE, long.destination)
		assertTrue(long.fitsBeside("PATH-NWK-WTC") && !long.fitsBeside("PATH-JSQ-33-HOB"))
		val medium = plan(board(), 180f, 180f, 1.2f)
		assertEquals("two each beside beat one each below", WidgetPlan.Destination.BESIDE to 2, medium.destination to medium.rows)
		val large = plan(board(), 180f, 180f, 2f)
		assertEquals("one each has room for a full line", WidgetPlan.Destination.BELOW to 1, large.destination to large.rows)
		assertTrue(plan(board(detail = "Track 4 · R211A"), 180f, 180f, 2f).showDetail)
		val hidden = plan(board(display = WidgetDisplay(fields = listOf("stationName"))), 180f, 180f, 2f)
		assertEquals("a hidden destination stays hidden", WidgetPlan.Destination.HIDDEN, hidden.destination)
	}

	/** The report time below the trains, the notice and the partial board line all take height from a mixed board's one list. */
	@Test fun mixedBoardsCountEveryLineAroundTheirTrains() {
		val live = board(directions = listOf("NORTH", "SOUTH", "TO_NY", "TO_NJ"))
		val cached = live.copy(estimated = true, estimateUsable = true, notice = "Location permission is off · saved station")
		val partial = cached.copy(message = "Partial board · missing member")
		// Width, height, text size, then the trains a live, a cached and a partial board have room for.
		for ((size, fontScale, expected) in listOf(
			Triple(320f to 380f, 1f, listOf(9, 8, 8)), Triple(320f to 380f, 1.15f, listOf(8, 7, 6)), Triple(320f to 380f, 2f, listOf(7, 6, 5)),
			Triple(250f to 280f, 1.05f, listOf(6, 5, 4)), Triple(250f to 280f, 1.25f, listOf(4, 4, 4)), Triple(180f to 180f, 1f, listOf(3, 3, 2)),
			Triple(110f to 110f, 2f, listOf(1, 1, 1)),
		)) assertEquals("$size at ${fontScale}x", expected, listOf(live, cached, partial).map { plan(it, size.first, size.second, fontScale).rows })
	}

	/** A ride with stops repeats its report time below them. One without has only a message, so the header or footer must say how old it is. */
	@Test fun aRideWithoutStopsAlwaysKeepsItsReportTime() {
		val ride = board().copy(rideKey = "ride", estimated = true, sourceTime = now - 3600)
		val empty = ride.copy(columns = ride.columns.map { it.copy(rows = emptyList()) })
		for (message in listOf("No remaining predicted stops.", null)) for ((width, height) in sizes) for (fontScale in listOf(1f, 1.15f, 1.3f, 2f)) {
			val shown = plan(empty.copy(message = message), width, height, fontScale)
			assertTrue("$width x $height at ${fontScale}x, message $message", shown.reportInHeader != shown.reportBelow)
		}
		assertFalse("a ride with stops says it once", plan(ride, 250f, 180f, 2f).run { reportInHeader || reportBelow })
	}

	@Test fun theTallestSizeShowsFourteenTrainsAndFewerAtLargeText() {
		assertEquals(14, plan(board(), 320f, 380f, 1f).rows)
		assertEquals(28, plan(board(), 320f, 380f, 1f).trains().size)
		assertEquals(6, plan(board(), 320f, 380f, 2f).rows)
		assertEquals("a chosen count is still the limit", 3, plan(board(display = WidgetDisplay(trainsPerDirection = 3)), 320f, 380f, 1f).rows)
	}

	@Test fun everyGroupHeaderCountsTowardTheHeight() {
		val lines = WidgetLayout.lines(listOf(row("NORTH", 0, "Q", "A"), row("NORTH", 1, "Q", "A"), row("NORTH", 2, "Q", "B")), headers = true)
		assertEquals(listOf("A", null, null, "B", null), lines.map { it.header })
		assertEquals(listOf("NORTH0", "NORTH1", "NORTH2"), lines.mapNotNull { it.train?.departure?.key })
		assertTrue(WidgetLayout.lines(listOf(row("NORTH", 0, "Q", "A")), headers = false).all { it.header == null })
		val one = plan(board(groupedBy = "track", tracks = 1), 320f, 380f, 1f)
		val alternating = plan(board(groupedBy = "track", tracks = 2), 320f, 380f, 1f)
		assertEquals(14, one.rows)
		assertEquals("a header above every train leaves room for fewer", 9, alternating.rows)
	}

	@Test fun ordinaryUpdatesKeepFullQuality() {
		val chosen = WidgetBudget.limits { estimate(board(), density = 2.625f, fontScale = 1f, limits = it) }
		assertEquals(WidgetLimits(), chosen)
	}

	@Test fun oversizedUpdatesUseCoarserBulletsBeforeDroppingTrains() {
		for (fontScale in listOf(1f, 1.3f, 2f)) for (dpi in listOf(420, 540, 567)) {
			val density = dpi / 160f
			val chosen = WidgetBudget.limits { estimate(board(), density, fontScale, it) }
			assertTrue("$dpi dpi at ${fontScale}x: $chosen", estimate(board(), density, fontScale, chosen) <= WidgetBudget.MAX_BYTES)
			assertEquals("$dpi dpi at ${fontScale}x keeps its trains", WidgetPlan.MAX_ROWS, chosen.rows)
		}
		assertTrue("the case that used to be sent anyway", estimate(board(), density = 567 / 160f, fontScale = 1f) > WidgetBudget.MAX_BYTES)
		assertTrue(WidgetBudget.limits { estimate(board(), density = 567 / 160f, fontScale = 1f, limits = it) }.bitmapPx < WidgetLimits().bitmapPx)
	}

	@Test fun trainsDropOnlyWhenTheCoarsestBulletsAreStillTooMuch() {
		assertEquals(WidgetLimits(40, 14), WidgetBudget.limits(100) { if (it.bitmapPx == 40) 100 else 101 })
		assertEquals(WidgetLimits(72, 10), WidgetBudget.limits(100) { if (it.rows <= 10) 100 else 101 })
		assertEquals("nothing fits, so send the least", WidgetLimits(40, 2), WidgetBudget.limits(100) { 101 })
		assertEquals(4, plan(board(), 320f, 380f, 1f, WidgetLimits(rows = 4)).rows)
	}

	@Test fun aBulletCountsOnceHoweverManyRowsAndSizesDrawIt() {
		val one = estimate(board(routes = listOf("Q")), density = 2f, fontScale = 1f)
		val two = estimate(board(routes = listOf("Q", "N")), density = 2f, fontScale = 1f)
		// The second line adds its 36 px bitmap once; the three small sizes show only the first train.
		assertEquals(36 * 36 * 4, two - one)
		assertEquals("a name badge is text", 0, estimate(board(routes = listOf("PATH-HOB-33")), 2f, 1f) - estimate(board(routes = listOf("PATH-HOB-33")), 3f, 1f))
	}
}
