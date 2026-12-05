package nyc.juliet.subwaysfornerds.fleet

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

/**
 * The resumable archive transfer: one deterministic partial file per pack, `Range: bytes=L-` with
 * `If-Range: "<sha>"`, and strict checks on whatever the server answers.
 */
class FleetArchiveDownloaderTest {
	private val root: File = Files.createTempDirectory("sfn-resume").toFile()
	private val bytes = ByteArray(200_000) { (it * 31 % 251).toByte() }
	private val sha = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }
	private val partial = File(root, "$sha.archive")
	private val server = MockWebServer()

	@After fun tearDown() { server.shutdown(); root.deleteRecursively() }

	/** Answers each request with the next scripted response; requests are recorded in order. */
	private class Script(private val steps: List<(RecordedRequest) -> MockResponse>) : Dispatcher() {
		val requests = CopyOnWriteArrayList<RecordedRequest>()
		override fun dispatch(request: RecordedRequest): MockResponse {
			requests += request
			return steps.getOrNull(requests.size - 1)?.invoke(request) ?: MockResponse().setResponseCode(500)
		}
	}

	private fun full() = MockResponse().setResponseCode(200).setHeader("ETag", "\"$sha\"").setBody(Buffer().write(bytes))
	private fun partialFrom(request: RecordedRequest): MockResponse {
		val start = Regex("bytes=(\\d+)-").find(request.getHeader("Range").orEmpty())!!.groupValues[1].toInt()
		return MockResponse().setResponseCode(206).setHeader("ETag", "\"$sha\"").setHeader("Content-Range", "bytes $start-${bytes.size - 1}/${bytes.size}")
			.setBody(Buffer().write(bytes, start, bytes.size - start))
	}
	private fun script(vararg steps: (RecordedRequest) -> MockResponse) = Script(steps.toList()).also { server.dispatcher = it; server.start() }
	private fun download(progress: MutableList<FleetDownloadProgress> = mutableListOf(), check: () -> Unit = {}) = runBlocking {
		FleetArchiveDownloader().download(server.url("/archive"), partial, bytes.size.toLong(), sha, check) { progress += it }
	}

	@Test fun disconnectMidBodyThenResumesFromThePartialWithRangeAndIfRange() {
		val requests = script({ full().setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY) }, ::partialFrom)
		assertThrows(IOException::class.java) { download() }
		val kept = partial.length()
		assertTrue("Some bytes arrived before the disconnect: $kept", kept in 1 until bytes.size)
		assertArrayEquals(bytes.copyOf(kept.toInt()), partial.readBytes())

		val progress = mutableListOf<FleetDownloadProgress>()
		download(progress)
		assertEquals(2, requests.requests.size)
		assertNull(requests.requests[0].getHeader("Range"))
		assertEquals("bytes=$kept-", requests.requests[1].getHeader("Range"))
		assertEquals("\"$sha\"", requests.requests[1].getHeader("If-Range"))
		assertEquals("identity", requests.requests[1].getHeader("Accept-Encoding"))
		assertArrayEquals(bytes, partial.readBytes())
		// Progress resumes where the partial ends instead of jumping back to zero.
		assertEquals(kept, progress.first().completedBytes)
		assertEquals(bytes.size.toLong(), progress.last().completedBytes)
		assertTrue(progress.all { it.stage == FleetDownloadStage.DOWNLOADING && it.totalBytes == bytes.size.toLong() })
		assertTrue(progress.zipWithNext().all { (a, b) -> b.completedBytes >= a.completedBytes })
	}

	@Test fun ifRangeMismatchAnswersTheWholeArchiveWhichReplacesThePartial() {
		partial.writeBytes(ByteArray(1_000) { 7 })
		val requests = script({ full() })
		download()
		assertEquals("bytes=1000-", requests.requests.single().getHeader("Range"))
		assertArrayEquals(bytes, partial.readBytes())
	}

	@Test fun rangeNotSatisfiableRestartsFromZeroOnce() {
		partial.writeBytes(bytes.copyOf(5_000))
		val requests = script({ MockResponse().setResponseCode(416).setHeader("Content-Range", "bytes */${bytes.size}") }, { full() })
		download()
		assertEquals(2, requests.requests.size)
		assertEquals("bytes=5000-", requests.requests[0].getHeader("Range"))
		assertNull(requests.requests[1].getHeader("Range"))
		assertArrayEquals(bytes, partial.readBytes())
	}

	@Test fun repeatedRangeNotSatisfiableFailsInsteadOfLooping() {
		partial.writeBytes(bytes.copyOf(5_000))
		val requests = script({ MockResponse().setResponseCode(416) }, { MockResponse().setResponseCode(416) }, { MockResponse().setResponseCode(416) })
		assertThrows(IOException::class.java) { download() }
		assertEquals(2, requests.requests.size)
	}

	@Test fun aPartialAnswerAtTheWrongOffsetIsRejectedAndThePartialDiscarded() {
		partial.writeBytes(bytes.copyOf(5_000))
		script({ MockResponse().setResponseCode(206).setHeader("Content-Range", "bytes 0-${bytes.size - 1}/${bytes.size}").setBody(Buffer().write(bytes)) })
		val error = assertThrows(IOException::class.java) { download() }
		assertFalse(error is FleetValidationException)
		assertFalse("A mismatched resume starts over", partial.exists() && partial.length() > 0)
	}

	@Test fun aPartialAnswerForAnotherSizeOrLengthIsRejected() {
		for (wrong in listOf(
			{ _: RecordedRequest -> MockResponse().setResponseCode(206).setHeader("Content-Range", "bytes 5000-${bytes.size}/${bytes.size + 1}").setBody(Buffer().write(bytes, 5_000, bytes.size - 5_000)) },
			{ _: RecordedRequest -> MockResponse().setResponseCode(206).setHeader("Content-Range", "bytes 5000-${bytes.size - 2}/${bytes.size}").setBody(Buffer().write(bytes, 5_000, bytes.size - 5_001)) },
			{ _: RecordedRequest -> MockResponse().setResponseCode(206).setBody(Buffer().write(bytes, 5_000, bytes.size - 5_000)) },
		)) {
			partial.writeBytes(bytes.copyOf(5_000))
			val local = MockWebServer().apply { dispatcher = Script(listOf(wrong)); start() }
			try {
				assertThrows(IOException::class.java) { runBlocking { FleetArchiveDownloader().download(local.url("/archive"), partial, bytes.size.toLong(), sha, {}) { } } }
				assertFalse(partial.exists() && partial.length() > 0)
			} finally { local.shutdown() }
		}
	}

	@Test fun aFullAnswerToARangeRequestWithTheWrongLengthIsRejected() {
		partial.writeBytes(bytes.copyOf(5_000))
		script({ MockResponse().setResponseCode(200).setBody(Buffer().write(bytes).writeByte(1)) })
		assertThrows(FleetValidationException::class.java) { download() }
		assertFalse(partial.exists() && partial.length() > 0)
	}

	@Test fun notFoundMeansThePackExpired() {
		partial.writeBytes(bytes.copyOf(5_000))
		script({ MockResponse().setResponseCode(404) })
		assertThrows(FleetPackExpiredException::class.java) { download() }
	}

	@Test fun serverErrorsAreRetryableAndKeepThePartial() {
		partial.writeBytes(bytes.copyOf(5_000))
		script({ MockResponse().setResponseCode(503) })
		val error = assertThrows(IOException::class.java) { download() }
		assertFalse(error is FleetValidationException || error is FleetPackExpiredException)
		assertEquals(5_000L, partial.length())
	}

	@Test fun cancellationKeepsTheBytesAlreadySaved() = runBlocking {
		script({ full().throttleBody(8_192, 50, TimeUnit.MILLISECONDS) })
		val progress = CopyOnWriteArrayList<FleetDownloadProgress>()
		val task = launch(Dispatchers.IO) { FleetArchiveDownloader().download(server.url("/archive"), partial, bytes.size.toLong(), sha, {}) { progress += it } }
		withTimeout(10_000) { while (progress.none { it.completedBytes > 0 }) delay(20) }
		withTimeout(5_000) { task.cancelAndJoin() }
		assertTrue(partial.length() in 1 until bytes.size)
		assertArrayEquals(bytes.copyOf(partial.length().toInt()), partial.readBytes())
	}

	@Test fun aCompletePartialNeedsNoRequest() {
		partial.writeBytes(bytes)
		val requests = script()
		val progress = mutableListOf<FleetDownloadProgress>()
		download(progress)
		assertEquals(0, requests.requests.size)
		assertEquals(bytes.size.toLong(), progress.single().completedBytes)
	}

	@Test fun aPartialLongerThanTheArchiveStartsOver() {
		partial.writeBytes(bytes + byteArrayOf(1, 2, 3))
		val requests = script({ full() })
		download()
		assertNull(requests.requests.single().getHeader("Range"))
		assertArrayEquals(bytes, partial.readBytes())
	}

	@Test fun sameOriginRedirectKeepsTheRangeAndForeignOriginIsRefused() {
		partial.writeBytes(bytes.copyOf(5_000))
		val requests = script({ MockResponse().setResponseCode(302).setHeader("Location", "/moved") }, ::partialFrom)
		download()
		assertEquals("/moved", requests.requests[1].path)
		assertEquals("bytes=5000-", requests.requests[1].getHeader("Range"))
		assertArrayEquals(bytes, partial.readBytes())

		MockWebServer().use { foreign ->
			foreign.start(); partial.delete()
			val origin = MockWebServer().apply { enqueue(MockResponse().setResponseCode(302).setHeader("Location", foreign.url("/archive"))); start() }
			try {
				val error = assertThrows(FleetValidationException::class.java) { runBlocking { FleetArchiveDownloader().download(origin.url("/archive"), partial, bytes.size.toLong(), sha, {}) { } } }
				assertTrue(error.message!!.contains("origin"))
				assertEquals(0, foreign.requestCount)
			} finally { origin.shutdown() }
		}
	}
}
