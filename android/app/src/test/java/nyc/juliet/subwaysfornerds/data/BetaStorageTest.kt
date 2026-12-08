package nyc.juliet.subwaysfornerds.data

import java.nio.file.Files
import kotlinx.coroutines.test.runTest
import nyc.juliet.subwaysfornerds.core.*
import org.junit.Assert.*
import org.junit.Test

class BetaStorageTest {
	private val hidden = "njt-lr-test"
	private val path = Station("path-hoboken", "Hoboken", "NJ", listOf("PATH"), 0.0, 0.0)
	private val excluded = path.copy(id = hidden, routes = listOf("NJT-HBLR"))
	private fun trip(key: String, feed: String = "a") = TripDetail(Train(key, feed, key, "A", "Station", "NORTH", 100.0))
	private fun recordedUnionSquare(): Board = TransitJson.decodeFromString(nyc.juliet.subwaysfornerds.ui.fixture("board.json"))

	private suspend fun savedProjection(input: Board): Board {
		val root = Files.createTempDirectory("beta-board-projection").toFile()
		try {
			val url = "https://example.test/"
			AndroidTransitCache(root, url, betaAvailability = false, clock = { input.generatedAt }).saveBoard(input)
			val projected = AndroidTransitCache(root, url, betaAvailability = true, clock = { input.generatedAt }).loadBoard(input.station.id)!!
			assertEquals(projected, AndroidTransitCache(root, url, betaAvailability = false, clock = { input.generatedAt }).loadBoard(input.station.id))
			return projected
		} finally { root.deleteRecursively() }
	}

	@Test fun survivingAlertIdentityPreservesPermittedDepartureWarningAndChangeOnDisk() = runTest {
		val recorded = recordedUnionSquare()
		val l = recorded.departures.first { it.stopId == "L03N" }
		val q = recorded.departures.first { it.stopId == "R20N" }
		val station = recorded.station.copy(parts = recorded.station.parts.map { if (it.id == l.partId) it.copy(line = "NJ Transit") else it })
		val advisory = ServiceAlert("a", "Station advisory", "Use alternate platform", selectors = listOf(
			AlertSelector(route = "L", stop = l.stopId), AlertSelector(route = "Q", stop = q.stopId)))
		val change = TripChange("alert:a", "stop", "planned", "planned change", affectedStops = listOf(q.stopId), alertIds = listOf(advisory.id))
		val permitted = q.copy(alerts = listOf(advisory.title), changes = listOf(change))
		val input = recorded.copy(station = station, departures = listOf(l, permitted), alerts = listOf(advisory))
		val live = BetaAvailability.board(input)!!
		val saved = savedProjection(input)
		for (board in listOf(live, saved)) {
			assertEquals(listOf(q.stopId), board.alerts.single().selectors.map { it.stop })
			assertEquals(listOf(advisory.title), board.departures.single().alerts)
			assertEquals(listOf(change), board.departures.single().changes)
		}
	}

	@Test fun textRejectedDepartureDoesNotExcludePermittedBoardingPlatform() = runTest {
		val recorded = recordedUnionSquare()
		val l = recorded.departures.first { it.stopId == "L03N" }
		val q = recorded.departures.first { it.stopId == "R20N" }
		val warning = ServiceAlert("public", "Platform work", "Use alternate stairs", selectors = listOf(AlertSelector(route = "L", stop = l.stopId)))
		val position = VehiclePosition("public-pos", "gtfs", "1", "L", lat = 40.0, lon = -73.0, stopId = l.stopId, timestamp = 1.0, fetchedAt = 1.0)
		val input = recorded.copy(departures = listOf(q, l.copy(location = "Near NJ Transit connection")), alerts = listOf(warning), vehiclePositions = listOf(position))
		for (board in listOf(BetaAvailability.board(input)!!, savedProjection(input))) {
			assertEquals(listOf(q.key), board.departures.map { it.key })
			assertEquals(listOf(warning), board.alerts)
			assertEquals(listOf(position), board.vehiclePositions)
		}
	}

	@Test fun permittedOnwardCallProtectsSharedExcludedBoardingAliasOnDisk() = runTest {
		val recorded = recordedUnionSquare()
		val l = recorded.departures.first { it.stopId == "L03N" }
		val q = recorded.departures.first { it.stopId == "R20N" }
		val onward = OnwardStop(recorded.station.id, l.stopId, recorded.station.name, 1788656412.0)
		val input = recorded.copy(departures = listOf(q.copy(onward = listOf(onward)), l.copy(feed = "njt")), alerts = emptyList())
		for (board in listOf(BetaAvailability.board(input)!!, savedProjection(input))) {
			assertEquals(listOf(q.key), board.departures.map { it.key })
			assertEquals(listOf(onward), board.departures.single().onward)
		}
	}

	@Test fun oldCachedAllowedTrainDropsUnsafePatternAndLegacyStopReferences() = runTest {
		val root = Files.createTempDirectory("beta-pattern-cache").toFile()
		try {
			val old = AndroidTransitCache(root, "https://example.test/", clock = { 100.0 }, betaAvailability = false)
			val raw = trip("allowed").let { original ->
				original.copy(train = original.train.copy(
					stops = listOf(StopPrediction("a", "A"), StopPrediction("legacy", "N.J.T. stop"), StopPrediction("b", "B")),
					scheduledPattern = ScheduledPattern("shape", "B for NJ Transit", listOf("a", "legacy", "b"), "PATH"),
					changes = listOf(TripChange("track", "track", "changed", "Track", stopIndices = listOf(2)))))
			}
			old.saveTrip(raw, true)
			val beta = AndroidTransitCache(root, "https://example.test/", clock = { 100.0 }, betaAvailability = true)
			val visible = beta.tripSnapshot("allowed")!!
			assertTrue(visible.manual)
			val detail = visible.detail!!
			assertEquals(listOf("a", "b"), detail.train.stops.map { it.id })
			assertNull(detail.train.scheduledPattern)
			assertEquals(listOf(1), detail.train.changes!!.single().stopIndices)
			assertEquals(visible.detail, AndroidTransitCache(root, "https://example.test/", betaAvailability = false).tripSnapshot("allowed")!!.detail)
		} finally { root.deleteRecursively() }
	}
	@Test fun upgradePrunesOnlyRestrictedRecordsBeforeWidgetOrAppRead() = runTest {
		val root = Files.createTempDirectory("beta-storage").toFile()
		try {
			val old = AndroidTransitCache(root, "https://example.test/", clock = { 100.0 }, betaAvailability = false)
			old.saveCatalog(listOf(path, excluded))
			old.saveBoard(Board(path, 100.0))
			old.saveBoard(Board(excluded, 100.0))
			old.saveTrip(trip("allowed"), true)
			old.saveTrip(trip("njt-lr-trip", "njt-lr"), true)
			old.setActiveRide("njt-lr-trip")
			val beta = AndroidTransitCache(root, "https://example.test/", clock = { 100.0 }, betaAvailability = true)
			assertEquals(listOf(path), beta.catalogBlocking())
			assertNull(beta.activeRideRecordBlocking())
			assertEquals(listOf("allowed"), beta.entries().map { it.key })
			assertNull(beta.loadBoard(hidden))
			assertNotNull(beta.loadBoard(path.id))
			val reopenedRaw = AndroidTransitCache(root, "https://example.test/", clock = { 100.0 }, betaAvailability = false)
			assertNull(reopenedRaw.loadTrip("njt-lr-trip")); assertNull(reopenedRaw.activeRideRecord())
			assertNotNull(reopenedRaw.loadTrip("allowed"))
		} finally { root.deleteRecursively() }
	}
	@Test fun settingsMigrationPreservesWireBaselineAndLegacyTheme() = runTest {
		val root = Files.createTempDirectory("beta-settings").toFile()
		try {
			val old = AndroidSettingsStore(root, betaAvailability = false)
			val settings = Settings(theme = "nyc-ferry", favorites = listOf(hidden, path.id))
			val baseline = SyncBaseline("account", 1, settings)
			old.saveAccepted(settings, hidden, baseline)
			val beta = AndroidSettingsStore(root, betaAvailability = true)
			val snapshot = beta.snapshotBlocking()
			assertEquals(path.id, snapshot.lastStation)
			assertEquals(listOf(path.id), snapshot.settings.favorites)
			assertEquals("nyc-ferry", snapshot.settings.theme)
			assertEquals(baseline, snapshot.baseline)
			assertEquals(snapshot.settings, AndroidSettingsStore(root, betaAvailability = false).load())
		} finally { root.deleteRecursively() }
	}
	@Test fun sharedPlatformMigrationRetainsAllowedSiblingInRawBytesAndPartialTrip() = runTest {
		val root = Files.createTempDirectory("beta-shared-platform").toFile()
		try {
			val legacy = OnwardStop(path.id, "legacy-hidden", "NJ Transit platform")
			val sibling = OnwardStop(path.id, "path-platform", "PATH platform")
			val row = Departure("row", "trip", "PATH", "Hoboken", "TO_NJ", "origin", "origin", "",
				pattern = "", patternSource = "", location = "", feed = "path", timestamp = 100.0, onward = listOf(legacy, sibling),
				changes = listOf(TripChange("board", "track", "changed", "Track", affectedStops = listOf("origin"), stopIndices = listOf(4)),
					TripChange("sibling", "boarding", "changed", "Boarding", affectedStops = listOf(sibling.stopId), stopIndices = listOf(6))))
			val raw = AndroidTransitCache(root, "https://example.test/", betaAvailability = false, clock = { 100.0 })
			raw.saveBoard(Board(path, 100.0, departures = listOf(row)))
			raw.saveDeparture(row, path, true)
			val beta = AndroidTransitCache(root, "https://example.test/", betaAvailability = true, clock = { 100.0 })
			assertEquals(listOf(sibling), beta.loadBoard(path.id)!!.departures.single().onward)
			val detail = beta.tripSnapshot("trip")!!.asDetail()!!.train
			assertEquals(listOf("origin", sibling.stopId), detail.stops.map { it.id })
			assertEquals(listOf(listOf(0), listOf(1)), detail.changes!!.map { it.stopIndices })
			val reopened = AndroidTransitCache(root, "https://example.test/", betaAvailability = false, clock = { 100.0 })
			assertEquals(listOf(sibling), reopened.loadBoard(path.id)!!.departures.single().onward)
			assertEquals(listOf(sibling), reopened.tripSnapshot("trip")!!.departure!!.onward)
		} finally { root.deleteRecursively() }
	}

	@Test fun savedPartialChangesOnlyUseProvableStopAssociationsAndOriginalBoardingTrackLabel() = runTest {
		val root = Files.createTempDirectory("beta-partial-changes").toFile()
		try {
			val base = TripChange("boarding", "track", "unknown", "Track changed", location = "Union Sq", affectedStops = listOf("origin"), stopIndices = listOf(4))
			val ahead = base.copy(id = "ahead", kind = "boarding", label = "Boarding changed · ahead at 6 Av", location = "6 Av", affectedStops = listOf("next"), stopIndices = listOf(7))
			val unproved = base.copy(id = "unproved", affectedStops = emptyList(), stopIndices = listOf(1))
			val offSnapshot = base.copy(id = "off-snapshot", affectedStops = listOf("old"), stopIndices = listOf(0))
			val ambiguous = base.copy(id = "ambiguous", affectedStops = listOf("repeat"), stopIndices = listOf(5))
			val row = Departure("row", "trip", "A", "Destination", "NORTH", "origin", "origin", "",
				pattern = "", patternSource = "", location = "", feed = "gtfs-l", timestamp = 100.0,
				onward = listOf(OnwardStop("next", "next", "6 Av"), OnwardStop("repeat", "repeat", "Repeat"), OnwardStop("repeat", "repeat", "Repeat again")),
				changes = listOf(base, ahead, unproved, offSnapshot, ambiguous))
			val old = AndroidTransitCache(root, "https://example.test/", betaAvailability = false, clock = { 100.0 })
			old.saveDeparture(row, path, true)
			val beta = AndroidTransitCache(root, "https://example.test/", betaAvailability = true, clock = { 100.0 })
			val partial = beta.tripSnapshot("trip")!!.asDetail()!!.train
			assertEquals(listOf("origin", "next", "repeat", "repeat"), partial.stops.map { it.id })
			assertEquals(listOf(listOf(0), listOf(1)), partial.changes!!.map { it.stopIndices })
			assertEquals(listOf("Track changed", "Boarding changed · ahead at 6 Av"), Display.changesAhead(partial.changes, 0).map { it.label })
			assertEquals(partial, AndroidTransitCache(root, "https://example.test/", betaAvailability = false, clock = { 100.0 }).tripSnapshot("trip")!!.asDetail()!!.train)
		} finally { root.deleteRecursively() }
	}

	@Test fun hiddenTrainFavoritesAreKeptOnDiskButNotNativeAndAllowedDeletionStaysDeleted() = runTest {
		val root = Files.createTempDirectory("beta-hidden-favorites").toFile()
		try {
			val hiddenCar = "nyct:NJT:42"
			val allowed = "nyct:R160:1"
			val later = "sir:R44:2"
			val mixed = listOf(hiddenCar, allowed).sorted()
			val raw = NerdsCodec.validate(Settings(trainFavorites = TrainFavorites(listOf(hiddenCar, allowed), listOf(mixed, listOf(allowed)))))
			AndroidSettingsStore(root, betaAvailability = false).save(raw)
			val beta = AndroidSettingsStore(root, betaAvailability = true)
			val visible = beta.load()
			assertEquals(listOf(allowed), visible.trainFavorites.cars)
			assertEquals(listOf(listOf(allowed)), visible.trainFavorites.consists)
			assertEquals(raw, AndroidSettingsStore(root, betaAvailability = false).load())
			beta.save(visible.copy(theme = "hello-kitty", trainFavorites = TrainFavorites(listOf(later))))
			val disk = AndroidSettingsStore(root, betaAvailability = false).load()
			assertEquals(setOf(hiddenCar, later), disk.trainFavorites.cars.toSet())
			assertEquals(listOf(mixed), disk.trainFavorites.consists)
			assertEquals(listOf(later), beta.load().trainFavorites.cars)
			assertTrue(beta.load().trainFavorites.consists.isEmpty())
			beta.replaceFromImport(Settings(trainFavorites = TrainFavorites(listOf("sir:NJT:11", later))), path.id)
			assertEquals(listOf(later), beta.load().trainFavorites.cars)
			assertEquals(setOf("sir:NJT:11", later), AndroidSettingsStore(root, betaAvailability = false).load().trainFavorites.cars.toSet())
		} finally { root.deleteRecursively() }
	}

	@Test fun newerWireFavoriteMembershipDeletionDoesNotDeleteUnrelatedLocalHiddenPreference() = runTest {
		val root = Files.createTempDirectory("beta-favorite-wire").toFile()
		try {
			val localHidden = "sir:NJT:local"
			val webHidden = "nyct:NJT:web"
			val allowed = "nyct:R160:1"
			val oldWire = NerdsCodec.validate(Settings(trainFavorites = TrainFavorites(listOf(webHidden, allowed))))
			val raw = oldWire.copy(trainFavorites = oldWire.trainFavorites.copy(cars = oldWire.trainFavorites.cars + localHidden))
			val baseline = SyncBaseline("user", 1, oldWire, BetaAvailability.settings(oldWire))
			AndroidSettingsStore(root, betaAvailability = false).saveAccepted(raw, path.id, baseline)
			val nextWire = oldWire.copy(trainFavorites = TrainFavorites(listOf(allowed)))
			val beta = AndroidSettingsStore(root, betaAvailability = true)
			val newBaseline = SyncBaseline("user", 2, nextWire, BetaAvailability.settings(nextWire))
			beta.saveAccepted(BetaAvailability.settings(nextWire), path.id, newBaseline)
			assertEquals(listOf(allowed), beta.load().trainFavorites.cars)
			assertEquals(setOf(localHidden, allowed), AndroidSettingsStore(root, betaAvailability = false).load().trainFavorites.cars.toSet())
			assertEquals(newBaseline, beta.loadBaseline())
		} finally { root.deleteRecursively() }
	}

	@Test fun portableBackupRestoresHiddenMembershipAfterProjectedWidgetSaveAndReopen() = runTest {
		val root = Files.createTempDirectory("beta-portable-backup").toFile()
		try {
			val hidden = "nyct:NJT:42"; val good = "nyct:R160:1"; val removed = "sir:R44:2"
			val original = NerdsCodec.validate(Settings(trainFavorites = TrainFavorites(
				listOf(hidden, good, removed), listOf(listOf(hidden, good), listOf(removed)))))
			val beta = AndroidSettingsStore(root, betaAvailability = true)
			beta.replaceFromImport(original, path.id)
			val changed = beta.load().let { native -> native.copy(
				trainFavorites = TrainFavorites(listOf(good)), widgets = native.widgets.copy(matchAppFilters = true)) }
			beta.save(changed)
			val reopened = AndroidSettingsStore(root, betaAvailability = true)
			val stored = AndroidSettingsStore(root, betaAvailability = false).load()
			val exported = NerdsCodec.decode(NerdsCodec.encode(reopened.portableSettings(reopened.load()), path.id))
			assertEquals(stored, exported.settings)
			assertEquals(setOf(hidden, good), exported.settings.trainFavorites.cars.toSet())
			assertEquals(listOf(listOf(hidden, good).sorted()), exported.settings.trainFavorites.consists)
			reopened.replaceFromImport(exported.settings, exported.lastStation)
			assertEquals(stored, AndroidSettingsStore(root, betaAvailability = false).load())
			assertEquals(listOf(good), reopened.load().trainFavorites.cars)
		} finally { root.deleteRecursively() }
	}

}
