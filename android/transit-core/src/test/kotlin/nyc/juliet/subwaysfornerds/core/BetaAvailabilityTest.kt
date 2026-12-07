package nyc.juliet.subwaysfornerds.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class BetaAvailabilityTest {
	private val hidden = "njt-lr-test"
	private val path = Station("path-hoboken", "Hoboken", "NJ", listOf("PATH-HOB"), 0.0, 0.0)
	private val njt = path.copy(id = hidden, routes = listOf("NJT-HBLR"))
	private val board = Board(path, 1.0)
	@Test fun hiddenStationCannotBeRequestedAndMixedCatalogKeepsPath() = runBlocking {
		MockWebServer().use { server ->
			server.start()
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(listOf(path, njt))))
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(board)))
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			assertEquals(listOf(path), api.stations())
			assertThrows(TransitException.NotFound::class.java) { runBlocking { api.board(hidden) } }
			assertEquals(1, server.requestCount)
			assertEquals(path, api.board(path.id).station)
			assertEquals(2, server.requestCount)
		}
	}
	@Test fun completeAlertDisclosureIsCheckedIncludingNestedKeysAndPeriod() {
		val safe = ServiceAlert("a", "Hoboken trains", "Service in New Jersey", routes = path.routes)
		val cases = listOf(safe.copy(activePeriodLabel = "Until NJ Transit resumes"),
			safe.copy(raw = buildJsonObject { put("translation", "See njtransit.com") }),
			safe.copy(raw = buildJsonObject { put("NJT", true) }),
			safe.copy(routes = path.routes + "NJT-HBLR"))
		assertEquals(listOf(safe), BetaAvailability.board(board.copy(alerts = listOf(safe) + cases))!!.alerts)
	}
	@Test fun settingsRemoveHiddenOnlyRowsAndPruneCombinedReferences() {
		val group = "combined:00000000-0000-0000-0000-000000000001"
		val row = StationSettings("NORTH", listOf("NJT-HBLR"))
		val raw = Settings(favorites = listOf(hidden, group, path.id), theme = "nyc-ferry",
			stations = mapOf(path.id to row), widgets = WidgetSettings(stations = mapOf(path.id to row)),
			transfers = TransferSettings(stations = mapOf(path.id to TransferFilter("SOUTH", row.routes))),
			combinedStations = mapOf(group to CombinedStation("Mixed", listOf(hidden, path.id))))
		val visible = BetaAvailability.settings(raw)
		assertEquals(listOf(path.id), visible.favorites)
		assertEquals("nyc-ferry", visible.theme)
		assertTrue(visible.stations.isEmpty()); assertTrue(visible.widgets.stations.isEmpty())
		assertTrue(visible.transfers.stations.isEmpty()); assertTrue(visible.combinedStations.isEmpty())
	}
	@Test fun tripStopAnnotationsUseVisibleIndices() {
		val stops = listOf(StopPrediction("A", "A"), StopPrediction("legacy", "Hidden", hidden), StopPrediction("B", "B"), StopPrediction("C", "C"))
		val retained = TripChange("a", "track", "changed", "Track", stopIndices = listOf(3))
		val removed = retained.copy(id = "b", stopIndices = listOf(1))
		val zones = listOf(TrainSlowZone("legacy", "B", "bad", "slow", "", "", 1.0, 1.0, 1, 2),
			TrainSlowZone("B", "C", "good", "slow", "", "", 1.0, 1.0, 1, 3))
		val trip = TripDetail(Train("path|trip", "path", "trip", "PATH-HOB", "Hoboken", "ALL", 1.0, stops, changes = listOf(retained, removed), slowZones = zones))
		val visible = BetaAvailability.detail(trip)!!
		assertEquals(listOf("A", "B", "C"), visible.train.stops.map { it.id })
		assertEquals(listOf(retained.copy(stopIndices = listOf(2))), visible.train.changes)
		assertEquals(listOf(zones.last().copy(toIndex = 2)), visible.train.slowZones)
		assertEquals(visible, BetaAvailability.detail(visible))
	}
	@Test fun packPostProjectsSelectionWithoutSendingHiddenOnlyRequest() = runBlocking {
		MockWebServer().use { server ->
			server.start()
			server.enqueue(MockResponse().setResponseCode(202).setBody("{\"jobId\":\"fixture\",\"state\":\"preparing\"}"))
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			api.prepareFleetPack(FleetPackSelection(listOf("R160", "NJT equipment"), listOf("unknown", "NJ Transit yard")))
			val payload = TransitJson.decodeFromString<FleetPackSelection>(server.takeRequest().body.readUtf8())
			assertEquals(FleetPackSelection(listOf("R160"), listOf("unknown")), payload)
			assertThrows(TransitException.NotFound::class.java) { runBlocking { api.prepareFleetPack(FleetPackSelection(listOf("NJT equipment"))) } }
			assertEquals(1, server.requestCount)
		}
	}
	@Test fun fleetHistoryPreservesRawCountAndUnknownContextAcrossFilteredPages() {
		val allowed = FleetCar("car:1", "1", "R1", "passenger", lifecycle = "Active")
		val excluded = allowed.copy(id = "car:2", equipment = "NJT equipment")
		val first = FleetObservation(3.0, "Station", "A", "trip", "consist", listOf(allowed.id, excluded.id, "context"))
		val pages = listOf(first, first.copy(timestamp = 2.0, route = "NJT-HBLR"), first.copy(timestamp = 1.0)).map {
			BetaAvailability.fleet(FleetDetail(listOf(allowed), listOf(it), 3.0), BetaAvailability.excludedCarIDs(listOf(excluded)))
		}
		assertEquals(listOf(1, 0, 1), pages.map { it.history.size })
		assertEquals(listOf(1, 1, 1), pages.map { it.rawHistoryCount })
		assertEquals(listOf("car:1", "context"), pages.first().history.single().cars)
	}
	@Test fun fleetScopeDoesNotBroadenHiddenOnlySelection() {
		val hiddenOnly = FleetPackSelection(listOf("NJT equipment"))
		assertNull(BetaAvailability.packSelection(hiddenOnly))
		assertFalse(BetaAvailability.packScopeDescription(hiddenOnly).contains("NJT"))
		assertEquals(FleetPackSelection(listOf("R160")), BetaAvailability.packSelection(hiddenOnly.copy(equipment = listOf("R160", "NJT equipment"))))
	}
}
