package nyc.juliet.subwaysfornerds.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class BetaAvailabilityReviewTest {
	private val allowedTrain = Train("path|trip", "path", "trip", "PATH", "Hoboken", "TO_NJ", 1.0)
	private val allowedPattern = ScheduledPattern("shape-1", "Hoboken", listOf("path-hob"), "PATH")
	private val safe = ServiceAlert("safe", "Service change", "Service in New Jersey", routes = listOf("A", "PATH-HOB"))

	@Test fun permittedTrainDropsUnsafePatternFromCompleteDisclosure() {
		val patterns = listOf(
			allowedPattern.copy(headsign = "Hoboken for NJ Transit", source = "NJ Transit"),
			allowedPattern.copy(shape = "NJT-HBLR"),
			allowedPattern.copy(source = "https://njtransit.com"),
			allowedPattern.copy(stops = listOf("path-hob", "njt-lr-1")),
		)
		for (pattern in patterns) {
			val detail = BetaAvailability.detail(TripDetail(allowedTrain.copy(scheduledPattern = pattern)))!!
			assertNull(pattern.toString(), detail.train.scheduledPattern)
			assertEquals(allowedTrain, detail.train)
			assertFalse(TransitJson.encodeToString(detail).contains("NJT", ignoreCase = true))
		}
		assertEquals(allowedPattern, BetaAvailability.detail(TripDetail(allowedTrain.copy(scheduledPattern = allowedPattern)))!!.train.scheduledPattern)
	}

	@Test fun filteredStopsDropDiscontinuousZonesAndLegacyReferencesButKeepOriginalGtfsSequence() {
		val stops = listOf(StopPrediction("A", "A", sequence = 11), StopPrediction("legacy", "NJ Transit stop", "legacy-station", sequence = 12),
			StopPrediction("B", "B", sequence = 13), StopPrediction("C", "C", sequence = 14))
		val keep = TripChange("safe", "track", "changed", "Track", stopIndices = listOf(2, 3))
		val drop = keep.copy(id = "hidden", affectedStops = listOf("legacy-station"))
		val cross = TrainSlowZone("A", "B", "A to B", "slow", "", "", 1.0, 1.0, 1, 2)
		val zone = cross.copy(from = "B", to = "C", segment = "B to C", toIndex = 3)
		val input = TripDetail(allowedTrain.copy(stops = stops.mapIndexed { i, stop -> if (i == 2) stop.copy(changes = listOf(keep, drop)) else stop },
			scheduledPattern = allowedPattern.copy(stops = listOf("A", "legacy-station", "C")),
			changes = listOf(keep, drop), slowZones = listOf(cross, zone), position = TrainPosition("Legacy", "legacy"),
			vehiclePosition = VehiclePosition("v", "path", "1", "PATH", lat = 0.0, lon = 0.0, stopId = "legacy-station", timestamp = 1.0, fetchedAt = 1.0)),
			raw = buildJsonObject { put("stop", "legacy") }, source = TripSource(SourceState("path"), buildJsonObject { put("stop", "legacy") }))
		val output = BetaAvailability.detail(input)!!
		assertEquals(listOf(11, 13, 14), output.train.stops.map { it.sequence })
		assertEquals(listOf(keep.copy(stopIndices = listOf(1, 2))), output.train.changes)
		assertEquals(output.train.changes, output.train.stops[1].changes)
		assertEquals(listOf(zone.copy(toIndex = 2)), output.train.slowZones)
		assertNull(output.train.scheduledPattern); assertNull(output.train.position); assertNull(output.train.vehiclePosition)
		assertNull(output.raw); assertNull(output.source?.header)
		assertEquals(output, BetaAvailability.detail(output))
	}

	@Test fun removedOnwardStopInvalidatesBoardPositionAndOpaqueIndexedAnnotations() {
		val value = Departure("row", "trip", "PATH", "Hoboken", "TO_NJ", "A", "A", "", pattern = "Local", patternSource = "PATH", location = "Station",
			stopsAway = 4, feed = "path", timestamp = 1.0, onward = listOf(OnwardStop("legacyStation", "legacy", "N.J.T. stop"), OnwardStop("B", "B", "B")),
			vehiclePosition = VehiclePosition("v", "path", "1", "PATH", lat = 0.0, lon = 0.0, stopId = "legacy", timestamp = 1.0, fetchedAt = 1.0),
			changes = listOf(TripChange("c", "track", "changed", "Track", stopIndices = listOf(2))))
		val shown = BetaAvailability.departure(value)!!
		assertEquals(listOf("B"), shown.onward.map { it.stopId })
		assertNull(shown.vehiclePosition); assertNull(shown.stopsAway); assertTrue(shown.changes!!.isEmpty())
		// The board also has an independent vehicle inventory and an alert whose
		// selector carries only the opaque stop alias, not the operator label.
		val station = Station("A", "A", "NJ", listOf("PATH"), 0.0, 0.0)
		val board = Board(station, 1.0, departures = listOf(value),
			vehiclePositions = listOf(value.vehiclePosition!!, value.vehiclePosition.copy(id = "allowed", stopId = "B")),
			alerts = listOf(safe, safe.copy(id = "alias", selectors = listOf(AlertSelector(stop = "legacy")))))
		val projected = BetaAvailability.board(board)!!
		assertEquals(listOf("allowed"), projected.vehiclePositions!!.map { it.id })
		assertEquals(listOf(safe), projected.alerts)
		assertEquals(projected, BetaAvailability.board(projected))
	}

	@Test fun punctuationAndUnicodeSpacingSuppressEveryVisibleAlertField() {
		val variants = listOf("N.J.T.", "NJ Transit", "N J Transit", "Ｎ．Ｊ．Ｔ．", "N​J​T", "New Jersey–Transit", "https://www.njtransit.com")
		for (variant in variants) {
			for (alert in listOf(safe.copy(title = variant), safe.copy(description = variant), safe.copy(activePeriodLabel = variant),
				safe.copy(raw = buildJsonObject { put("translation", buildJsonArray { add(buildJsonObject { put("text", variant) }) }) }),
				safe.copy(raw = buildJsonObject { put("link", variant) }), safe.copy(raw = buildJsonObject { put(variant, true) }))) {
				assertNull(variant, BetaAvailability.alert(alert))
			}
		}
		assertEquals(safe, BetaAvailability.alert(safe))
		val pathOnly = safe.copy(routes = listOf("PATH-HOB"), description = "Travel via Hoboken in New Jersey")
		assertEquals(pathOnly, BetaAvailability.alert(pathOnly))
		val words = safe.copy(description = "An NJTally reference and New Jersey geography are not operator identities.")
		assertEquals(words, BetaAvailability.alert(words))
	}

	private val permitted = FleetCar("car:1", "1", "R160", "passenger", lifecycle = "Active")
	private val excluded = permitted.copy(id = "car:2", number = "2", equipment = "N.J.T. equipment")
	private val event = FleetObservation(1.0, "Station", "A", "train", "pair", listOf("car:1", "car:2", "context"))
	private fun fleetPage(vararg cars: FleetCar, page: Int = 1) = FleetPage(cars.map { FleetRow(it.id, "car", listOf(it), false) }, 2, page, 2, 1.0)
	private fun detail(car: FleetCar = permitted) = FleetDetail(listOf(car), listOf(event), 1.0)

	@Test fun livePageInventoryProjectsLaterHistoryAndFilteredPageLastObservation() = runBlocking {
		MockWebServer().use { server ->
			server.start()
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(fleetPage(excluded))))
			assertTrue(api.fleet(mapOf("page" to "1")).rows.isEmpty())
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(fleetPage(permitted.copy(last = event), page = 2))))
			val row = api.fleet(mapOf("equipment" to "R160", "page" to "2")).rows.single().cars.single()
			assertEquals(listOf("car:1", "context"), row.last!!.cars)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(detail())))
			assertEquals(listOf("car:1", "context"), api.fleetDetail("car", "car:1").history.single().cars)
			assertThrows(TransitException.NotFound::class.java) { runBlocking { api.fleetDetail("car", "car:2") } }
			assertEquals(3, server.requestCount)
		}
	}

	@Test fun liveDetailReprojectsCached304AndKnownEvidenceSurvivesCacheClear() = runBlocking {
		MockWebServer().use { server ->
			server.start()
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setHeader("ETag", "one").setBody(TransitJson.encodeToString(detail())))
			assertEquals(event.cars, api.fleetDetail("car", "car:1").history.single().cars)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(fleetPage(excluded.copy(equipment = "NJT equipment")))))
			api.fleet(emptyMap())
			server.enqueue(MockResponse().setResponseCode(304))
			assertEquals(listOf("car:1", "context"), api.fleetDetail("car", "car:1").history.single().cars)
			api.clearResponseCache()
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(detail())))
			assertEquals(listOf("car:1", "context"), api.fleetDetail("car", "car:1").history.single().cars)
		}
	}

	@Test fun liveDetailLearnsExcludedIdentityFromSameResponseAndNeverRevivesKnownCar() = runBlocking {
		MockWebServer().use { server ->
			server.start()
			val api = TransitClient(server.url("/api/v1/").toString(), betaAvailability = true)
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(FleetDetail(listOf(permitted, excluded.copy(equipment = "NJT equipment")), listOf(event), 1.0))))
			assertEquals(listOf("car:1"), api.fleetDetail("consist", "pair").cars.map { it.id })
			server.enqueue(MockResponse().setBody(TransitJson.encodeToString(fleetPage(excluded.copy(equipment = "R160"), permitted))))
			assertEquals(listOf("car:1"), api.fleet(emptyMap()).rows.map { it.id })
		}
	}
}
