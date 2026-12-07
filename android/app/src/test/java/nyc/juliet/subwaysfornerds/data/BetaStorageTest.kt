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
}
