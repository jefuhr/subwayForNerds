package nyc.juliet.subwaysfornerds.fleet

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.ForegroundInfo
import androidx.work.ForegroundUpdater
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.TestListenableWorkerBuilder
import com.google.common.util.concurrent.ListenableFuture
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import nyc.juliet.subwaysfornerds.core.*
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The background worker against a local server: it continues the saved pending record, resumes
 * with Range after a dropped connection, and records expired and failed outcomes for the app.
 * Foreground refusals are stood in for by an injected updater and service check, which test the
 * worker's decisions; they do not exercise WorkManager's or Android's own refusal paths.
 */
@RunWith(AndroidJUnit4::class)
class FleetDownloadWorkerTest {
	private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
	private val directory = File(context.noBackupFilesDir, "fleet-v1")
	private val server = MockWebServer()
	private val apiBase get() = server.url("/api/v1/").toString()

	@Before fun setUp() = runBlocking { reset() }
	@After fun tearDown() = runBlocking { runCatching { server.shutdown() }; reset() }

	private suspend fun reset() {
		val store = OfflineFleetStore(context)
		store.discardPending(); store.clear()
		FleetDownloadNotifications.cancelProgress(context); FleetDownloadNotifications.cancelOutcome(context)
	}

	private class Pack(val manifest: FleetPackManifest, val archive: ByteArray)

	/** A small valid v2 pack; [seed] varies its content and so its id. */
	private fun pack(seed: Int = 1, events: Int = 3): Pack {
		val selection = FleetPackSelection(historyDays = 7)
		val counts = FleetPackCounts(2, 1, events, 1, events * 2, 2, 0)
		fun car(id: String) = FleetCar(id, id.last().toString(), "R$seed", "passenger", lifecycle = "Active", fixedSet = "set:pair", reporting = true)
		val lines = buildList {
			add(JsonArray(listOf(JsonPrimitive("header"), JsonPrimitive(2), JsonPrimitive(10_000), JsonPrimitive(0), JsonPrimitive(10_000), TransitJson.encodeToJsonElement(selection))))
			add(JsonArray(listOf(JsonPrimitive("car"), JsonPrimitive("car:1"), JsonPrimitive(TransitJson.encodeToString(car("car:1"))))))
			add(JsonArray(listOf(JsonPrimitive("car"), JsonPrimitive("car:2"), JsonPrimitive(TransitJson.encodeToString(car("car:2"))))))
			add(JsonArray(listOf(JsonPrimitive("assertion"), JsonPrimitive("assertion:1"), JsonPrimitive("car:1"), JsonPrimitive("{}"))))
			add(JsonArray(listOf(JsonPrimitive("consist"), JsonPrimitive("observed:pair"), JsonPrimitive("[\"car:2\",\"car:1\"]"))))
			repeat(events) { index ->
				val observation = FleetObservation(9999.0 - index, "Station $seed", "L", "trip", "observed:pair", listOf("car:2", "car:1"))
				add(JsonArray(listOf(JsonPrimitive("event"), JsonPrimitive("event:$index"), JsonPrimitive(observation.timestamp), JsonPrimitive(TransitJson.encodeToString(observation)), JsonArray(listOf(JsonPrimitive("car:1"), JsonPrimitive("car:2"))))))
			}
			add(JsonArray(listOf(JsonPrimitive("end"), TransitJson.encodeToJsonElement(counts))))
		}
		val text = lines.joinToString("\n", postfix = "\n").toByteArray()
		val archive = ByteArrayOutputStream().apply { GZIPOutputStream(this).use { it.write(text) } }.toByteArray()
		val hash = MessageDigest.getInstance("SHA-256").digest(archive).joinToString("") { "%02x".format(it.toInt() and 255) }
		return Pack(FleetPackManifest(id = hash, generatedAt = 10_000.0, historyStart = 0.0, historyEnd = 10_000.0, selection = selection, counts = counts,
			archiveByteLength = archive.size.toLong(), archiveSha256 = hash, uncompressedByteLength = text.size.toLong(), estimatedSavedByteLength = 1_048_576,
			downloadURL = "/api/v1/fleet/offline/v2/artifacts/$hash.jsonl.gz"), archive)
	}

	/** Serves the archive with Range support, after any scripted first responses. */
	private class Archive(private val pack: Pack, private val first: List<(RecordedRequest) -> MockResponse> = emptyList()) : Dispatcher() {
		val requests = CopyOnWriteArrayList<RecordedRequest>()
		var throttle: Long = 0
		override fun dispatch(request: RecordedRequest): MockResponse {
			requests += request
			first.getOrNull(requests.size - 1)?.let { return it(request) }
			val bytes = pack.archive
			val start = Regex("bytes=(\\d+)-").find(request.getHeader("Range").orEmpty())?.groupValues?.get(1)?.toInt()
			val response = if (start != null && request.getHeader("If-Range") == "\"${pack.manifest.archiveSha256}\"")
				MockResponse().setResponseCode(206).setHeader("Content-Range", "bytes $start-${bytes.size - 1}/${bytes.size}").setBody(Buffer().write(bytes, start, bytes.size - start))
			else MockResponse().setBody(Buffer().write(bytes))
			return if (throttle > 0) response.throttleBody(64, throttle, TimeUnit.MILLISECONDS) else response
		}
	}

	private fun serve(dispatcher: Dispatcher) { server.dispatcher = dispatcher; server.start() }

	/**
	 * The worker with a stand-in for the device: [foreground] answers its foreground request,
	 * [serviceInForeground] reports whether WorkManager's service reached the foreground, and
	 * [appVisible] whether the app is on screen. The real framework paths are not exercised here.
	 */
	private fun worker(attempts: Int = 0, foreground: ForegroundUpdater? = null, serviceInForeground: Boolean = true, appVisible: Boolean = false): FleetDownloadWorker =
		TestListenableWorkerBuilder<FleetDownloadWorker>(context).setRunAttemptCount(attempts).apply { foreground?.let { setForegroundUpdater(it) } }
			.setWorkerFactory(object : WorkerFactory() {
				override fun createWorker(appContext: Context, workerClassName: String, workerParameters: WorkerParameters): ListenableWorker =
					FleetDownloadWorker(appContext, workerParameters, { serviceInForeground }, { appVisible })
			}).build() as FleetDownloadWorker

	/** Records every foreground request, answering each as [refuse] says. */
	private class Updater(private val refuse: Boolean) : ForegroundUpdater {
		val calls = CopyOnWriteArrayList<ForegroundInfo>()
		override fun setForegroundAsync(context: Context, id: UUID, foregroundInfo: ForegroundInfo): ListenableFuture<Void> {
			calls += foregroundInfo
			return if (refuse) FailedFuture(IllegalStateException("Foreground service start not allowed")) else DoneFuture()
		}
	}

	private fun partials() = directory.listFiles().orEmpty().filter { it.name.endsWith(".archive") }

	@Test fun nothingPendingSucceedsWithoutARequest() = runBlocking {
		serve(Archive(pack()))
		assertEquals(ListenableWorker.Result.success(), worker().doWork())
		assertEquals(0, server.requestCount)
	}

	@Test fun aPendingDownloadIsInstalledAndItsRecordRemoved() = runBlocking {
		val fixture = pack()
		val archive = Archive(fixture)
		serve(archive)
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		assertEquals(ListenableWorker.Result.success(), worker().doWork())
		val store = OfflineFleetStore(context)
		assertEquals(fixture.manifest, store.manifest()?.pack)
		assertNull(store.loadPending())
		assertTrue(partials().isEmpty())
		assertEquals(fixture.manifest.downloadURL, archive.requests.single().path)
		assertEquals(3, store.fleetDetail("car", "car:1").history.size)
	}

	@Test fun aForegroundRunAsksForADataSyncServiceAndDownloads() = runBlocking {
		val fixture = pack()
		serve(Archive(fixture))
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		val updater = Updater(refuse = false)
		assertEquals(ListenableWorker.Result.success(), worker(foreground = updater).doWork())
		assertEquals(android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC, updater.calls.first().foregroundServiceType)
		assertEquals(FleetDownloadNotifications.PROGRESS_ID, updater.calls.first().notificationId)
		assertEquals(fixture.manifest, OfflineFleetStore(context).manifest()?.pack)
	}

	/**
	 * The updater's future fails as WorkManager's does when startForegroundService is refused. The
	 * worker must not keep downloading in that run: it ends it, and the next run is ordinary work.
	 */
	@Test fun aRefusedForegroundRequestEndsTheRunAndTheNextRunIsOrdinaryWork() = runBlocking {
		val fixture = pack()
		val archive = Archive(fixture)
		serve(archive)
		val request = OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		assertEquals(ListenableWorker.Result.retry(), worker(foreground = Updater(refuse = true)).doWork())
		assertEquals("The refused run does not transfer", 0, archive.requests.size)
		val marked = OfflineFleetStore(context).loadPending()!!
		assertTrue(marked.withoutForegroundService)
		assertEquals(request.requestId, marked.requestId)

		val next = Updater(refuse = false)
		assertEquals(ListenableWorker.Result.success(), worker(attempts = 1, foreground = next, appVisible = false).doWork())
		assertTrue("Ordinary work never asks for the foreground service", next.calls.isEmpty())
		assertEquals(fixture.manifest, OfflineFleetStore(context).manifest()?.pack)
	}

	/** The request succeeds but the service never reaches the foreground, as when its own start is refused and only logged. */
	@Test fun aServiceThatNeverReachesTheForegroundCountsAsRefused() = runBlocking {
		val fixture = pack()
		val archive = Archive(fixture)
		serve(archive)
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		assertEquals(ListenableWorker.Result.retry(), worker(foreground = Updater(refuse = false), serviceInForeground = false).doWork())
		assertEquals(0, archive.requests.size)
		assertTrue(OfflineFleetStore(context).loadPending()!!.withoutForegroundService)
	}

	@Test fun anOrdinaryWorkRequestAsksAgainWhileTheAppIsOnScreen() = runBlocking {
		val fixture = pack()
		serve(Archive(fixture))
		val store = OfflineFleetStore(context)
		store.markWithoutForegroundService(store.savePending(fixture.manifest, apiBase).requestId)
		val updater = Updater(refuse = false)
		assertEquals(ListenableWorker.Result.success(), worker(foreground = updater, appVisible = true).doWork())
		assertEquals(1, updater.calls.size)
		assertEquals(fixture.manifest, OfflineFleetStore(context).manifest()?.pack)
	}

	/** WorkManager stops a run with this reason when Android 15's data sync limit ends the service. */
	@Test fun aDataSyncTimeLimitStopKeepsTheBytesAndMarksOrdinaryWork() = runBlocking {
		val fixture = pack(seed = 4, events = 400)
		serve(Archive(fixture).apply { throttle = 50 })
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		val worker = worker()
		// As WorkManager 2.10.5 stops a run (WorkerWrapperKt.awaitWithin): stop(reason), then cancel startWork's future.
		val run = worker.startWork()
		withTimeout(15_000) { while (partials().none { it.length() > 0 }) delay(20) }
		worker.stop(WorkInfo.STOP_REASON_FOREGROUND_SERVICE_TIMEOUT)
		run.cancel(false)
		withTimeout(15_000) { while (!run.isDone) delay(20) }
		val outcome = runCatching { run.get() }
		assertTrue("A stopped run ends by cancellation: $outcome", outcome.exceptionOrNull() is CancellationException)
		withTimeout(5_000) { while (OfflineFleetStore(context).loadPending()?.withoutForegroundService != true) delay(20) }
		val pending = OfflineFleetStore(context).loadPending()!!
		assertEquals(PendingFleetDownload.State.ACTIVE, pending.state)
		assertTrue(pending.withoutForegroundService)
		assertTrue("The saved bytes stay for the next run", partials().single().length() > 0)
	}

	@Test fun aDroppedConnectionRetriesFromTheBytesAlreadySaved() = runBlocking {
		val fixture = pack(events = 400)
		val archive = Archive(fixture, listOf({ _ -> MockResponse().setBody(Buffer().write(fixture.archive)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY) }))
		serve(archive)
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		assertEquals(ListenableWorker.Result.retry(), worker().doWork())
		val kept = partials().single().length()
		assertTrue("Bytes before the drop are kept: $kept of ${fixture.archive.size}", kept in 1 until fixture.archive.size)
		assertEquals(PendingFleetDownload.State.ACTIVE, OfflineFleetStore(context).loadPending()?.state)

		assertEquals(ListenableWorker.Result.success(), worker(attempts = 1).doWork())
		assertEquals("bytes=$kept-", archive.requests[1].getHeader("Range"))
		assertEquals("\"${fixture.manifest.archiveSha256}\"", archive.requests[1].getHeader("If-Range"))
		assertEquals(fixture.manifest, OfflineFleetStore(context).manifest()?.pack)
	}

	@Test fun repeatedFailuresGiveUpAndTellTheApp() = runBlocking {
		val fixture = pack()
		serve(Archive(fixture, List(3) { { _ -> MockResponse().setResponseCode(503) } }))
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		assertEquals(ListenableWorker.Result.retry(), worker(attempts = 0).doWork())
		assertEquals(ListenableWorker.Result.failure(), worker(attempts = FleetDownloadWorker.MAX_ATTEMPTS - 1).doWork())
		val settled = OfflineFleetStore(context).loadPending()!!
		assertEquals(PendingFleetDownload.State.FAILED, settled.state)
		assertTrue(settled.message!!.contains("previous download is still available"))
	}

	@Test fun anExpiredPackIsRecordedForTheApp() = runBlocking {
		val fixture = pack()
		serve(Archive(fixture, listOf({ _ -> MockResponse().setResponseCode(404) })))
		OfflineFleetStore(context).savePending(fixture.manifest, apiBase)
		assertEquals(ListenableWorker.Result.failure(), worker().doWork())
		assertEquals(PendingFleetDownload.State.EXPIRED, OfflineFleetStore(context).loadPending()?.state)
		assertTrue(partials().isEmpty())
	}

	@Test fun aDamagedArchiveFailsAndKeepsThePreviousFleet() = runBlocking {
		val previous = pack(seed = 1)
		val file = File(context.cacheDir, "previous.gz").apply { writeBytes(previous.archive) }
		OfflineFleetStore(context).install(file, previous.manifest); file.delete()
		val next = pack(seed = 2)
		val damaged = next.archive.clone().apply { this[size / 2] = (this[size / 2].toInt() xor 0xff).toByte() }
		serve(Archive(next, listOf({ _ -> MockResponse().setBody(Buffer().write(damaged)) })))
		OfflineFleetStore(context).savePending(next.manifest, apiBase)
		assertEquals(ListenableWorker.Result.failure(), worker().doWork())
		val store = OfflineFleetStore(context)
		assertEquals(previous.manifest, store.manifest()?.pack)
		assertEquals(PendingFleetDownload.State.FAILED, store.loadPending()?.state)
		assertTrue(store.loadPending()!!.message!!.contains("checksum"))
	}

	@Test fun cancellingStopsARunningDownloadAndKeepsThePreviousFleet() = runBlocking {
		val previous = pack(seed = 1)
		val file = File(context.cacheDir, "previous.gz").apply { writeBytes(previous.archive) }
		OfflineFleetStore(context).install(file, previous.manifest); file.delete()
		val next = pack(seed = 3, events = 400)
		serve(Archive(next).apply { throttle = 50 })
		OfflineFleetStore(context).savePending(next.manifest, apiBase)
		val result = async(Dispatchers.IO) { worker().doWork() }
		withTimeout(15_000) { while (partials().none { it.length() > 0 }) delay(20) }
		FleetDownloads.cancel(context)
		assertEquals(ListenableWorker.Result.success(), withTimeout(15_000) { result.await() })
		val store = OfflineFleetStore(context)
		assertNull(store.loadPending())
		assertEquals(previous.manifest, store.manifest()?.pack)
		assertTrue(partials().isEmpty())
	}
}

/** What WorkManager's foreground updater returns when the system refuses a foreground service start. */
private class FailedFuture(private val error: Throwable) : ListenableFuture<Void> {
	override fun addListener(listener: Runnable, executor: java.util.concurrent.Executor) { executor.execute(listener) }
	override fun cancel(mayInterruptIfRunning: Boolean) = false
	override fun isCancelled() = false
	override fun isDone() = true
	override fun get(): Void = throw java.util.concurrent.ExecutionException(error)
	override fun get(timeout: Long, unit: TimeUnit): Void = throw java.util.concurrent.ExecutionException(error)
}

private class DoneFuture : ListenableFuture<Void> {
	override fun addListener(listener: Runnable, executor: java.util.concurrent.Executor) { executor.execute(listener) }
	override fun cancel(mayInterruptIfRunning: Boolean) = false
	override fun isCancelled() = false
	override fun isDone() = true
	override fun get(): Void? = null
	override fun get(timeout: Long, unit: TimeUnit): Void? = null
}
