package nyc.juliet.subwaysfornerds.core

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class BetaAvailabilityRound3Test {
	private val excludedID = "nyct:R160:2"
	private val allowedID = "nyct:R160:3"
	private val observed = Consist(listOf(ConsistCar("2", "R160A"), ConsistCar("3", "R160")), 100.0, 100.0)
	private val train = Train("trip", "gtfs-l", "trip", "L", "8 Av", "NORTH", 100.0, consist = observed)
	private val station = Station("shared", "Shared", "M", listOf("L"), 0.0, 0.0)
	private fun row(id: String, part: String = "safe-part", stop: String = "safe-stop", feed: String = "gtfs-l") =
		Departure(id, "trip", "L", "8 Av", "NORTH", stop, part, "", pattern = "", patternSource = "", location = "", feed = feed, timestamp = 100.0, consist = observed)
	private fun pos(stop: String) = VehiclePosition(stop, "gtfs", "1", "L", lat = 0.0, lon = 0.0, stopId = stop, timestamp = 100.0, fetchedAt = 100.0)

	@Test fun knownInventoryReprojectsTripBoardAndTransfersIncludingCached304() = runBlocking {
		MockWebServer().use { server ->
			val client = TransitClient(server.url("/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setHeader("ETag", "trip-one").setBody(TransitJson.encodeToString(TripDetail(train))))
			assertEquals(listOf("2", "3"), client.trip("trip").train.consist!!.cars.map { it.number })
			val hidden = FleetCar(excludedID, "2", "NJT equipment", "passenger", lifecycle = "Active")
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetPage(listOf(FleetRow(hidden.id, "car", listOf(hidden), false)), 1, 1, 1, 100.0))))
			client.fleet()
			server.enqueue(MockResponse().setResponseCode(304))
			assertEquals(listOf("3"), client.trip("trip").train.consist!!.cars.map { it.number })
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(Board(station, 100.0, departures = listOf(row("board"))))))
			assertEquals(listOf("3"), client.board(station.id).departures.single().consist!!.cars.map { it.number })
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(TransferResult(basis = "scheduled", connections = listOf(row("transfer"))))))
			assertEquals(listOf("3"), client.transfers("trip", "safe-stop").connections.single().consist!!.cars.map { it.number })
		}
	}

	@Test fun removedFormationCannotBecomeExactButIndividualAndAnyCarStillMatch() {
		val raw = train.copy(consist = observed.copy(cars = listOf(ConsistCar("42", "NJT"), ConsistCar("3", "R160"))))
		val projected = BetaAvailability.detail(TripDetail(raw))!!.train.consist!!
		assertEquals(listOf("3"), projected.cars.map { it.number })
		assertNull(TrainFavoriteRules.consistIDs(projected, train.feed))
		assertNull(TrainFavorites(consists = listOf(listOf(allowedID))).match(projected, train.feed, 100.0))
		assertEquals(TrainFavoriteMatch(listOf(allowedID), false), TrainFavorites(cars = listOf(allowedID)).match(projected, train.feed, 100.0))
		assertEquals(TrainFavoriteMatch(listOf(allowedID), false), TrainFavorites(consists = listOf(listOf(allowedID)), match = "anyCar").match(projected, train.feed, 100.0))
		val reopened = TransitJson.decodeFromString<Consist>(TransitJson.encodeToString(projected))
		assertNull(TrainFavoriteRules.consistIDs(reopened, train.feed))
		assertEquals(listOf(allowedID, excludedID).sorted(), TrainFavoriteRules.consistIDs(observed, train.feed))
	}

	@Test fun removedBoardingPartSuppressesOnlyExclusivePlatformTargets() {
		val safe = StationPart("safe-part", station.id, "Safe", "L", listOf("L"), 0.0, 0.0, "yes", north = "", south = "")
		val excluded = safe.copy(id = "hidden-part", line = "NJ Transit")
		val input = Board(station.copy(parts = listOf(safe, excluded)), 100.0,
			departures = listOf(row("hidden", "hidden-part", "hidden-stop"), row("safe")),
			alerts = listOf(
				ServiceAlert("exclusive", "Platform closed", "Use alternate", selectors = listOf(AlertSelector(stop = "hidden-stop"))),
				ServiceAlert("mixed", "Platform closed", "Use alternate", stops = listOf("hidden-stop", "safe-stop"), selectors = listOf(AlertSelector(stop = "hidden-stop"), AlertSelector(stop = "safe-stop"))),
				ServiceAlert("route", "Platform notice", "Notice", selectors = listOf(AlertSelector(route = "L")))),
			vehiclePositions = listOf(pos("hidden-stop"), pos("safe-stop")))
		val shown = BetaAvailability.board(input)!!
		assertEquals(listOf("safe"), shown.departures.map { it.key })
		assertEquals(listOf("mixed", "route"), shown.alerts.map { it.id })
		assertEquals(listOf("safe-stop"), shown.alerts.first().stops)
		assertEquals(listOf("safe-stop"), shown.alerts.first().selectors.map { it.stop })
		assertEquals(listOf("safe-stop"), shown.vehiclePositions!!.map { it.stopId })
	}

	@Test fun sharedBoardingPlatformRetainedWhenAnyPermittedDepartureUsesIt() {
		val input = Board(station, 100.0,
			departures = listOf(row("hidden", stop = "shared-stop", feed = "njt"), row("safe", stop = "shared-stop"), row("only-hidden", stop = "only-hidden-stop", feed = "njt")),
			alerts = listOf(ServiceAlert("shared", "Notice", "Notice", stops = listOf("shared-stop")), ServiceAlert("hidden", "Notice", "Notice", stops = listOf("only-hidden-stop"))),
			vehiclePositions = listOf(pos("shared-stop"), pos("only-hidden-stop")))
		val shown = BetaAvailability.board(input)!!
		assertEquals(listOf("safe"), shown.departures.map { it.key })
		assertEquals(listOf("shared"), shown.alerts.map { it.id })
		assertEquals(listOf("shared-stop"), shown.vehiclePositions!!.map { it.stopId })
	}
	@Test fun mixedFleetDetailIsNotAnExactFormationEvenAfterHistoryPageComposition() {
		val good = FleetCar(allowedID, "3", "R160", "passenger", lifecycle = "Active")
		val bad = FleetCar(excludedID, "2", "NJT equipment", "passenger", lifecycle = "Active")
		val original = FleetDetail(listOf(good, bad), emptyList(), 100.0)
		val projected = BetaAvailability.fleet(original)
		assertEquals(listOf(good), projected.cars)
		assertFalse(projected.completeMembership)
		assertFalse(BetaAvailability.fleet(projected.copy(history = listOf(FleetObservation(1.0, "Station", "L", "trip", "set", listOf(good.id))))).completeMembership)
		assertTrue(BetaAvailability.fleet(original.copy(cars = listOf(good))).completeMembership)
	}

}
