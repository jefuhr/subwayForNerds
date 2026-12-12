package nyc.juliet.subwaysfornerds.ui

import kotlinx.coroutines.runBlocking
import nyc.juliet.subwaysfornerds.core.Board
import nyc.juliet.subwaysfornerds.core.Settings
import nyc.juliet.subwaysfornerds.core.TrainFavorites
import nyc.juliet.subwaysfornerds.core.TransitJson
import nyc.juliet.subwaysfornerds.core.TripDetail
import nyc.juliet.subwaysfornerds.data.AndroidSettingsStore
import nyc.juliet.subwaysfornerds.data.AndroidTransitCache
import nyc.juliet.subwaysfornerds.data.removeLegacyFleetFiles
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.file.Files

class FleetRetirementTest {
	@get:Rule val storage = TemporaryFolder()

	@Test fun installedFleetIsRemovedAndRetainedStoresStillOpen() = runBlocking {
		val root = storage.newFolder("no-backup")
		val fleet = File(root, "fleet-v1").apply { mkdir() }
		File(fleet, "active.json").writeText("""{"file":"../transit-v1"}""")
		File(fleet, "generation.sqlite").writeText("previously installed fleet")
		File(fleet, "generation.sqlite-wal").writeText("fleet sidecar")
		val widgets = File(root, "widget-v1").apply { mkdir() }
		val widget = File(widgets, "saved-board.json").apply { writeText("widget snapshot") }
		Files.createSymbolicLink(File(fleet, "elsewhere").toPath(), widgets.toPath())

		val board = TransitJson.decodeFromString(Board.serializer(), fixture("board.json"))
		val trip = TransitJson.decodeFromString(TripDetail.serializer(), fixture("trip.json"))
		val manualTrip = trip.copy(train = trip.train.copy(key = "manual-test-trip"))
		val endpoint = "https://example.invalid/api/v1/"
		val now = board.generatedAt
		val transit = File(root, "transit-v1")
		val cache = AndroidTransitCache(transit, endpoint) { now }
		cache.saveBoard(board)
		cache.saveTrip(trip)
		cache.saveTrip(manualTrip, manual = true)
		cache.setActiveRide(manualTrip.train.key)
		val settingsDirectory = storage.newFolder("settings-v1")
		val settings = Settings(favorites = listOf("602"), trainFavorites = TrainFavorites(cars = listOf("nyct:R160:8713")))
		val settingsStore = AndroidSettingsStore(settingsDirectory)
		settingsStore.save(settings)

		val retainedBefore = snapshot(transit) + snapshot(settingsDirectory) + snapshot(widgets)
		removeLegacyFleetFiles(root)
		removeLegacyFleetFiles(root)

		assertFalse(fleet.exists())
		assertEquals(retainedBefore, snapshot(transit) + snapshot(settingsDirectory) + snapshot(widgets))
		assertEquals("widget snapshot", widget.readText())
		assertEquals(settingsStore.snapshot(), AndroidSettingsStore(settingsDirectory).snapshot())
		assertEquals(settings.trainFavorites, AndroidSettingsStore(settingsDirectory).load().trainFavorites)
		assertEquals(settings.favorites, AndroidSettingsStore(settingsDirectory).load().favorites)
		val reopened = AndroidTransitCache(transit, endpoint) { now }
		assertEquals(now, reopened.boardSnapshot(board.station.id)?.savedAt ?: -1.0, 0.0)
		assertEquals(trip.train.key, reopened.loadTrip(trip.train.key)?.train?.key)
		assertEquals(listOf(manualTrip.train.key), reopened.savedTrips().map { it.train.key })
		assertEquals(manualTrip.train.key, reopened.activeRideRecord()?.key)
	}

	@Test fun interruptedPartialCleanupCanBeRetried() {
		val root = storage.newFolder()
		val fleet = File(root, "fleet-v1").apply { mkdir() }
		val pending = File(fleet, "pending.json").apply { writeText("interrupted import") }
		val staging = File(fleet, "staging").apply { mkdir() }
		File(staging, "archive.part").writeText("partial download")
		var deletions = 0
		assertThrows(IOException::class.java) {
			removeLegacyFleetFiles(root) { path ->
				if (++deletions == 2) throw IOException("Interrupted by a storage failure")
				Files.delete(path)
			}
		}
		assertTrue(fleet.exists())
		removeLegacyFleetFiles(root)
		assertFalse(pending.exists())
		assertFalse(fleet.exists())
	}

	@Test fun noPackLeavesOtherFilesAlone() {
		val root = storage.newFolder()
		val neighboring = File(root, "fleet-v1-other").apply { writeText("keep") }
		removeLegacyFleetFiles(root)
		assertEquals(listOf(neighboring), root.listFiles()!!.toList())
		assertEquals("keep", neighboring.readText())
	}

	private fun snapshot(directory: File): Map<File, List<Byte>> =
		directory.walkTopDown().filter(File::isFile).associateWith { it.readBytes().toList() }
}
