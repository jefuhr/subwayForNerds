package nyc.juliet.subwaysfornerds.fleet

import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import nyc.juliet.subwaysfornerds.core.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

/** pending.json next to the saved fleet is the source of truth for a background download. */
class PendingFleetDownloadTest {
	private val root: File = Files.createTempDirectory("sfn-pending").toFile()
	private val apiBase = "https://example.test/api/v1/"
	@After fun tearDown() { root.deleteRecursively() }

	private fun pack(seed: Char = 'a', bytes: Long = 1_000) = FleetPackManifest(id = seed.toString().repeat(64), generatedAt = 10.0, historyStart = 0.0, historyEnd = 10.0,
		selection = FleetPackSelection(), counts = FleetPackCounts(1, 0, 0, 0, 0, 1, 0), archiveByteLength = bytes, archiveSha256 = seed.toString().repeat(64),
		uncompressedByteLength = 2_000, estimatedSavedByteLength = 4_000, downloadURL = "/api/v1/fleet/offline/v2/artifacts/${seed.toString().repeat(64)}.jsonl.gz")
	private fun store(available: Long = Long.MAX_VALUE) = OfflineFleetStore(root, availableBytes = { available })

	@Test fun savedPendingSurvivesReopenWithItsPartialArchive() = runBlocking {
		val saved = store().savePending(pack(), apiBase)
		assertEquals(PendingFleetDownload.State.ACTIVE, saved.state)
		val partial = File(root, saved.archiveFileName).apply { writeBytes(ByteArray(10)) }
		File(root, "orphan.archive").writeBytes(ByteArray(3))
		val reopened = store()
		assertEquals(saved, reopened.loadPending())
		assertEquals(saved, reopened.pendingDownload.value)
		assertTrue("The referenced partial is kept", partial.isFile && partial.length() == 10L)
		assertFalse("Unreferenced archives are still cleaned", File(root, "orphan.archive").exists())
		assertEquals("${"a".repeat(64)}.archive", saved.archiveFileName)
	}

	@Test fun savingTheSamePackAgainIsADuplicateTap() = runBlocking {
		val store = store()
		val first = store.savePending(pack(), apiBase)
		File(root, first.archiveFileName).writeBytes(ByteArray(10))
		assertEquals(first, store.savePending(pack(), apiBase))
		assertEquals(10L, File(root, first.archiveFileName).length())
	}

	@Test fun aDifferentPackReplacesTheEarlierPendingAndItsPartial() = runBlocking {
		val store = store()
		val first = store.savePending(pack('a'), apiBase)
		File(root, first.archiveFileName).writeBytes(ByteArray(10))
		val second = store.savePending(pack('b'), apiBase)
		assertEquals(pack('b'), second.pack)
		assertFalse(File(root, first.archiveFileName).exists())
		assertEquals(second, store().loadPending())
	}

	@Test fun discardRemovesPendingAndPartialButKeepsTheSavedFleetPointer() = runBlocking {
		val store = store()
		val pending = store.savePending(pack(), apiBase)
		File(root, pending.archiveFileName).writeBytes(ByteArray(10))
		store.discardPending()
		assertNull(store.loadPending()); assertNull(store.pendingDownload.value)
		assertFalse(File(root, pending.archiveFileName).exists())
		assertFalse(File(root, "pending.json").exists())
		assertNull(store().loadPending())
	}

	@Test fun eachExplicitRequestHasItsOwnDurableId() = runBlocking {
		val store = store()
		val first = store.savePending(pack(), apiBase)
		assertTrue(first.requestId.isNotBlank())
		assertEquals("A duplicate tap is the same request", first.requestId, store.savePending(pack(), apiBase).requestId)
		assertEquals("The id survives a relaunch", first.requestId, store().loadPending()!!.requestId)
		store.discardPending()
		val again = store.savePending(pack(), apiBase)
		assertNotEquals("Requesting the same pack again is a new request", first.requestId, again.requestId)
		store.markPendingFailed("Gave up.")
		val retried = store.savePending(pack(), apiBase)
		assertNotEquals("Retrying a failed request is a new request", again.requestId, retried.requestId)
		assertEquals(PendingFleetDownload.State.ACTIVE, retried.state)
	}

	@Test fun ordinaryWorkModeBelongsToItsRequestAndSurvivesRelaunch() = runBlocking {
		val store = store()
		val first = store.savePending(pack(), apiBase)
		assertFalse(first.withoutForegroundService)
		store.markWithoutForegroundService("another-request")
		assertFalse("Another request's refusal never changes this one", store().loadPending()!!.withoutForegroundService)
		store.markWithoutForegroundService(first.requestId)
		val marked = store().loadPending()!!
		assertTrue(marked.withoutForegroundService)
		assertEquals(first.requestId, marked.requestId)
		assertEquals(marked, store.savePending(pack(), apiBase))
		store.discardPending()
		assertFalse("A new request asks for the foreground service again", store.savePending(pack(), apiBase).withoutForegroundService)
	}

	@Test fun aRecordWrittenBeforeRequestIdsKeepsAStableId() = runBlocking {
		val written = store().savePending(pack(), apiBase)
		val legacy = TransitJson.parseToJsonElement(File(root, "pending.json").readText()).jsonObject.let { kotlinx.serialization.json.JsonObject(it - "requestId" - "withoutForegroundService") }
		File(root, "pending.json").writeText(legacy.toString())
		val first = store().loadPending()!!
		val second = store().loadPending()!!
		assertTrue(first.requestId.isNotBlank())
		assertEquals(first.requestId, second.requestId)
		assertEquals(written.pack, first.pack)
		assertFalse(first.withoutForegroundService)
	}

	@Test fun failedOutcomeStaysUntilAcknowledged() = runBlocking {
		val store = store()
		val pending = store.savePending(pack(), apiBase)
		File(root, pending.archiveFileName).writeBytes(ByteArray(10))
		store.markPendingFailed("The fleet download kept failing.")
		val failed = store().loadPending()!!
		assertEquals(PendingFleetDownload.State.FAILED, failed.state)
		assertEquals("The fleet download kept failing.", failed.message)
		// Resuming a settled outcome does nothing.
		assertNull(store.resumePending())
		store.acknowledgeOutcome()
		assertNull(store.loadPending())
		assertFalse(File(root, pending.archiveFileName).exists())
	}

	@Test fun acknowledgingNeverDropsAnActiveDownload() = runBlocking {
		val store = store()
		val pending = store.savePending(pack(), apiBase)
		store.acknowledgeOutcome()
		assertEquals(pending, store.loadPending())
	}

	@Test fun lowDiskRefusesToQueueAndKeepsWhatWasThere() = runBlocking {
		val reserve = FleetArchive.RESERVE_BYTES
		val tight = store(available = reserve + 1_000)
		val error = assertThrows(FleetValidationException::class.java) { runBlocking { tight.savePending(pack(bytes = 1_000), apiBase) } }
		assertTrue(error.message!!.startsWith("Free at least"))
		assertNull(tight.loadPending())
	}

	@Test fun invalidPacksAndForeignDownloadAddressesAreNotQueued() = runBlocking {
		val store = store()
		assertThrows(FleetValidationException::class.java) { runBlocking { store.savePending(pack().copy(archiveSha256 = "b".repeat(64)), apiBase) } }
		assertThrows(FleetValidationException::class.java) { runBlocking { store.savePending(pack().copy(downloadURL = "https://evil.test/pack.gz"), apiBase) } }
		assertNull(store.loadPending())
	}

	@Test fun unreadableOrFutureSchemaPendingIsDroppedWithItsArchives() = runBlocking {
		for (text in listOf("{not json", """{"version":2,"pack":{},"apiBase":"$apiBase","startedAt":1}""")) {
			File(root, "pending.json").writeText(text)
			File(root, "${"a".repeat(64)}.archive").writeBytes(ByteArray(3))
			val reopened = store()
			assertNull(reopened.loadPending())
			assertFalse(File(root, "pending.json").exists())
			assertFalse(File(root, "${"a".repeat(64)}.archive").exists())
		}
	}

	@Test fun anExpiredResumeIsRecordedAndItsPartialRemoved() = runBlocking {
		okhttp3.mockwebserver.MockWebServer().use { server ->
			server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(404)); server.start()
			val base = server.url("/api/v1/").toString()
			val store = store()
			val pending = store.savePending(pack(), base)
			File(root, pending.archiveFileName).writeBytes(ByteArray(10))
			assertThrows(FleetPackExpiredException::class.java) { runBlocking { store.resumePending() } }
			val settled = store().loadPending()!!
			assertEquals(PendingFleetDownload.State.EXPIRED, settled.state)
			assertFalse(File(root, pending.archiveFileName).exists())
			assertEquals("${"a".repeat(64)}.jsonl.gz", server.takeRequest().path!!.substringAfterLast('/'))
		}
	}

	@Test fun aNetworkFailureKeepsTheDownloadActiveWithItsPartial() = runBlocking {
		okhttp3.mockwebserver.MockWebServer().use { server ->
			server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(503)); server.start()
			val store = store()
			val pending = store.savePending(pack(), server.url("/api/v1/").toString())
			File(root, pending.archiveFileName).writeBytes(ByteArray(10))
			assertThrows(java.io.IOException::class.java) { runBlocking { store.resumePending() } }
			assertEquals(pending, store().loadPending())
			assertEquals(10L, File(root, pending.archiveFileName).length())
			assertEquals("bytes=10-", server.takeRequest().getHeader("Range"))
			assertNull(store.progress.value)
		}
	}
}
