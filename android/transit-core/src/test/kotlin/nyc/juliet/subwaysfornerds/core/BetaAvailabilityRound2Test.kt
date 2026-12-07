package nyc.juliet.subwaysfornerds.core

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class BetaAvailabilityRound2Test {
	private val station = Station("shared", "Shared station", "NJ", listOf("A", "PATH"), 0.0, 0.0)
	private val good = OnwardStop("shared", "allowed-platform", "PATH platform")
	private val hidden = OnwardStop("shared", "legacy-hidden-platform", "N.J.T. platform")
	private fun row(key: String, onward: List<OnwardStop>, stop: String = "origin") = Departure(
		key, "trip", "A", "Destination", "NORTH", stop, "origin", "", pattern = "", patternSource = "", location = "",
		feed = "gtfs-l", timestamp = 1.0, onward = onward,
	)
	private fun position(id: String, stop: String) = VehiclePosition(id, "path", "1", "PATH", lat = 0.0, lon = 0.0, stopId = stop, timestamp = 1.0, fetchedAt = 1.0)
	private fun alert(id: String, stop: String) = ServiceAlert(id, "Service change", "Notice", selectors = listOf(AlertSelector(stop = stop)))

	@Test fun boardKeepsSharedParentAndSiblingAcrossRowsButNeverOpaqueHiddenPlatform() {
		val board = Board(station, 1.0, departures = listOf(
			row("mixed", listOf(hidden, good)), row("separate", listOf(good)), row("alias", emptyList(), hidden.stopId),
		), vehiclePositions = listOf(position("a", good.stopId), position("parent", good.stationId), position("hidden", hidden.stopId)),
			alerts = listOf(alert("allowed", good.stopId), alert("parent", good.stationId), alert("hidden", hidden.stopId)))
		val shown = BetaAvailability.board(board)!!
		assertEquals(listOf("mixed", "separate"), shown.departures.map { it.key })
		assertEquals(listOf(listOf(good), listOf(good)), shown.departures.map { it.onward })
		assertEquals(listOf("a", "parent"), shown.vehiclePositions!!.map { it.id })
		assertEquals(listOf("allowed", "parent"), shown.alerts.map { it.id })
		assertEquals(shown, BetaAvailability.board(shown))
	}

	@Test fun transferSharedPlatformPreservesSiblingAndRejectsExplicitHiddenParent() {
		val unavailableParent = OnwardStop("njt-lr-parent", "opaque-platform", "Platform")
		val input = TransferResult(basis = "scheduled", station = station, connections = listOf(row("one", listOf(hidden, unavailableParent)), row("two", listOf(good)), row("alias", emptyList(), unavailableParent.stopId)))
		val shown = BetaAvailability.transfers(input)
		assertEquals(listOf("one", "two"), shown.connections.map { it.key })
		assertTrue(shown.connections[0].onward.isEmpty())
		assertEquals(listOf(good), shown.connections[1].onward)
		assertEquals(station, shown.station)
	}

	@Test fun fullTripKeepsSharedParentReferenceAndRemapsSiblingIndex() {
		val change = TripChange("track", "track", "changed", "Track", affectedStops = listOf(good.stationId, good.stopId), stopIndices = listOf(1))
		val train = Train("trip", "path", "trip", "PATH", "Hoboken", "TO_NJ", 1.0,
			stops = listOf(StopPrediction(hidden.stopId, hidden.name, hidden.stationId, sequence = 2), StopPrediction(good.stopId, good.name, good.stationId, sequence = 6)),
			changes = listOf(change), position = TrainPosition("Shared", good.stationId), vehiclePosition = position("a", good.stopId),
			scheduledPattern = ScheduledPattern("shape", "Hoboken", listOf(good.stationId), "PATH"))
		val output = BetaAvailability.detail(TripDetail(train))!!.train
		assertEquals(listOf(6), output.stops.map { it.sequence })
		assertEquals(listOf(change.copy(stopIndices = listOf(0))), output.changes)
		assertEquals(train.position, output.position)
		assertEquals(train.vehiclePosition, output.vehiclePosition)
		assertNull("Geometry of the original stop list cannot be proved", output.scheduledPattern)
	}

	@Test fun mixedStationPartIdentityIsNotTheSameAsSharedStationIdentity() {
		val allowedPart = StationPart("allowed-part", station.id, "PATH platform", "PATH", listOf("PATH"), 0.0, 0.0, "yes", north = "", south = "")
		val excludedPart = allowedPart.copy(id = "opaque-njt-part", name = "NJ Transit platform", routes = listOf("NJT-HBLR"))
		val mixed = station.copy(parts = listOf(excludedPart, allowedPart))
		val input = Board(mixed, 1.0, departures = listOf(
			row("allowed", listOf(good)).copy(partId = allowedPart.id),
			row("excluded", listOf(good)).copy(partId = excludedPart.id),
		), alerts = listOf(alert("part", excludedPart.id), alert("parent", station.id)))
		val shown = BetaAvailability.board(input)!!
		assertEquals(listOf(allowedPart), shown.station.parts)
		assertEquals(listOf("allowed"), shown.departures.map { it.key })
		assertEquals(listOf("parent"), shown.alerts.map { it.id })
	}

	@Test fun trainFavoriteProjectionDropsWholeMixedMembershipButKeepsPermittedCarAndConsist() {
		val allowed = "nyct:R160:1"
		val sir = "sir:R44:2"
		val prohibited = "nyct:NJT:42"
		val embedded = "nyct:R160:NJT-99"
		val raw = NerdsCodec.validate(Settings(trainFavorites = TrainFavorites(
			cars = listOf(prohibited, allowed, embedded, sir),
			consists = listOf(listOf(allowed, prohibited), listOf(sir, allowed), listOf(embedded)),
			match = "anyCar",
		)))
		val shown = BetaAvailability.settings(raw).trainFavorites
		assertEquals(setOf(allowed, sir), shown.cars.toSet())
		assertEquals(listOf(listOf(allowed, sir).sorted()), shown.consists)
		assertEquals("anyCar", shown.match)
	}

	@Test fun accountEditKeepsExcludedTrainFavoritesWithoutRevivingDeletedPermittedMembership() {
		val hiddenCar = "nyct:NJT:42"; val allowed = "nyct:R160:1"; val later = "sir:R44:2"
		val mixed = listOf(hiddenCar, allowed).sorted()
		val web = NerdsCodec.validate(Settings(trainFavorites = TrainFavorites(listOf(hiddenCar, allowed), listOf(mixed))))
		val native = BetaAvailability.settings(web)
		val local = native.copy(theme = "hello-kitty", trainFavorites = native.trainFavorites.copy(cars = listOf(later)))
		val baseline = AccountSyncBaseline("user", 1, web, native)
		val outgoing = AccountSync.preview("user", local, baseline, SettingsRevision(1, web)).outgoingSettings
		assertEquals(setOf(hiddenCar, later), outgoing.trainFavorites.cars.toSet())
		assertEquals(listOf(mixed), outgoing.trainFavorites.consists)
		val newer = web.copy(trainFavorites = TrainFavorites(listOf(later)))
		val unchanged = AccountSync.preview("user", native, baseline, SettingsRevision(2, newer))
		assertFalse(unchanged.needsUpload)
		assertEquals(newer, unchanged.outgoingSettings)
	}

	private val permitted = FleetCar("nyct:R160:1", "1", "R160", "passenger", lifecycle = "Active")
	private val excluded = permitted.copy(id = "nyct:R160:2", number = "2", equipment = "NJT equipment")
	private val event = FleetObservation(1.0, "Station", "A", "trip", "pair", listOf(permitted.id, excluded.id, "unknown-context"))

	@Test fun firstHiddenSubjectIsNotFoundEvenWithPermittedCompanionAndLaterRequestIsRefused() = runBlocking {
		MockWebServer().use { server ->
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(excluded, permitted), listOf(event), 1.0))))
			assertThrows(TransitException.NotFound::class.java) { runBlocking { api.fleetDetail("cars", excluded.id) } }
			assertThrows(TransitException.NotFound::class.java) { runBlocking { api.fleetDetail("cars", excluded.id) } }
			assertEquals(1, server.requestCount)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(permitted, excluded), listOf(event), 1.0))))
			val allowed = api.fleetDetail("cars", permitted.id)
			assertEquals(listOf(permitted.id), allowed.cars.map { it.id })
			assertEquals(listOf(permitted.id, "unknown-context"), allowed.history.single().cars)
		}
	}

	@Test fun fullyExcludedConsistIsNotFoundButMixedConsistKeepsPermittedContext() = runBlocking {
		MockWebServer().use { server ->
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(excluded), listOf(event), 1.0))))
			assertThrows(TransitException.NotFound::class.java) { runBlocking { api.fleetDetail("consists", "all-hidden") } }
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(excluded, permitted), listOf(event), 1.0))))
			val mixed = api.fleetDetail("consists", "mixed")
			assertEquals(listOf(permitted.id), mixed.cars.map { it.id })
			assertEquals(listOf(permitted.id, "unknown-context"), mixed.history.single().cars)
		}
	}
	@Test fun excludedConsistSubjectLearnedOnRosterOrDetailNeverNeedsSecondRequest() = runBlocking {
		MockWebServer().use { server ->
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			val page = FleetPage(listOf(FleetRow("hidden-set", "consist", listOf(excluded), false)), 1, 1, 1, 1.0)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(page)))
			assertTrue(api.fleet().rows.isEmpty())
			assertThrows(TransitException.Excluded::class.java) { runBlocking { api.fleetDetail("consists", "hidden-set") } }
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(excluded), listOf(event), 1.0))))
			assertThrows(TransitException.Excluded::class.java) { runBlocking { api.fleetDetail("consists", "new-hidden-set") } }
			assertThrows(TransitException.Excluded::class.java) { runBlocking { api.fleetDetail("consists", "new-hidden-set") } }
			assertEquals(2, server.requestCount)
		}
	}

	@Test fun unknownPermittedCarSubjectDoesNotBecomeExcludedByACompanionAlone() = runBlocking {
		MockWebServer().use { server ->
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(excluded), listOf(event), 1.0))))
			val detail = api.fleetDetail("cars", permitted.id)
			assertTrue(detail.cars.isEmpty())
			assertEquals(listOf(permitted.id, "unknown-context"), detail.history.single().cars)
		}
	}

}
