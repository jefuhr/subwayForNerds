package nyc.juliet.subwaysfornerds.fleet

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.*
import okhttp3.*

/** A resumed transfer did not line up with the saved bytes; they were discarded, so a retry starts over. */
class FleetResumeMismatchException(message: String) : IOException(message)

/**
 * Same-origin archive transfer into one partial file that survives a stopped or killed process.
 * A partial of length L resumes with `Range: bytes=L-` and `If-Range: "<sha>"`, so a changed
 * archive answers 200 and replaces it. Bytes are flushed to the file as they arrive and synced
 * every [syncBytes]; the caller verifies the archive checksum before using it.
 */
internal class FleetArchiveDownloader(private val syncBytes: Long = 8L * 1024 * 1024, private val requireSpace: () -> Unit = {}) {
	/**
	 * Fills [partial] to exactly [bytes] from [url], resuming from its current length. Network
	 * failures and cancellation keep the bytes saved so far; a 404 is [FleetPackExpiredException].
	 */
	suspend fun download(url: HttpUrl, partial: File, bytes: Long, sha256: String?, check: () -> Unit, emit: (FleetDownloadProgress) -> Unit) = withContext(Dispatchers.IO) {
		if (bytes <= 0) throw FleetValidationException("The fleet download size is unsupported.")
		if (partial.length() > bytes) discard(partial)
		if (partial.isFile && partial.length() == bytes) { emit(FleetDownloadProgress(FleetDownloadStage.DOWNLOADING, bytes, bytes)); return@withContext }
		val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).connectTimeout(30, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).callTimeout(6, TimeUnit.HOURS).build()
		try {
			var restarted = false
			while (true) {
				check()
				val start = if (partial.isFile) partial.length() else 0L
				try { transfer(client, url, partial, start, bytes, sha256, check, emit); return@withContext }
				catch (unsatisfiable: RangeNotSatisfiable) {
					// The server cannot continue these bytes: start over once, then give up.
					discard(partial)
					if (restarted) throw IOException("The fleet server could not continue the download.")
					restarted = true
				}
			}
		} finally { client.connectionPool.evictAll(); client.dispatcher.executorService.shutdown() }
	}

	private class RangeNotSatisfiable : IOException("Requested range not satisfiable")

	private suspend fun transfer(client: OkHttpClient, url: HttpUrl, partial: File, start: Long, bytes: Long, sha256: String?, check: () -> Unit, emit: (FleetDownloadProgress) -> Unit) {
		var current = url
		for (redirect in 0..5) {
			check()
			val request = Request.Builder().url(current).header("Accept-Encoding", "identity").apply {
				if (start > 0) {
					header("Range", "bytes=$start-")
					sha256?.let { header("If-Range", "\"${it.lowercase()}\"") }
				}
			}.build()
			val call = client.newCall(request)
			try {
				val response = execute(call)
				// A child watcher is cancellable with the parent while the body is streamed.
				val next = coroutineScope {
					val cancellation = launch(start = CoroutineStart.UNDISPATCHED) { try { awaitCancellation() } finally { call.cancel() } }
					try { response.use { receive(it, url, current, partial, start, bytes, redirect, check, emit) } } finally { cancellation.cancel() }
				}
				current = next ?: return
			} catch (error: IOException) {
				// A socket closed by cancellation is the cancellation, not a network failure.
				currentCoroutineContext().ensureActive(); check(); throw error
			} finally { call.cancel() }
		}
		throw FleetValidationException("The fleet download address is unavailable.")
	}

	/** Returns the next address for a redirect, or null once the partial holds every byte. */
	private fun receive(response: Response, origin: HttpUrl, current: HttpUrl, partial: File, start: Long, bytes: Long, redirect: Int, check: () -> Unit, emit: (FleetDownloadProgress) -> Unit): HttpUrl? {
		check()
		when (response.code) {
			301, 302, 303, 307, 308 -> {
				if (redirect == 5) throw FleetValidationException("The fleet download redirected too many times.")
				val next = response.header("Location")?.let { current.resolve(it) } ?: throw FleetValidationException("The fleet download address is unavailable.")
				if (!OfflineFleetStore.sameOrigin(origin, next) || next.fragment != null) throw FleetValidationException("The fleet download redirected to an unsupported origin.")
				return next
			}
			404, 410 -> throw FleetPackExpiredException()
			416 -> throw RangeNotSatisfiable()
		}
		if (!OfflineFleetStore.sameOrigin(origin, response.request.url)) throw FleetValidationException("The fleet download redirected to an unsupported origin.")
		if (response.code in 500..599 || response.code == 408 || response.code == 429) throw IOException("The fleet server is busy (HTTP ${response.code}). The download will retry.")
		val body = response.body ?: throw FleetValidationException("Fleet download is empty.")
		val offset = when (response.code) {
			200 -> {
				if (body.contentLength() >= 0 && body.contentLength() != bytes) { discard(partial); throw FleetValidationException("The fleet download has an unexpected size.") }
				0L
			}
			206 -> {
				val range = response.header("Content-Range")?.let { CONTENT_RANGE.matchEntire(it.trim()) }
				val valid = start > 0 && range != null && range.groupValues[1].toLong() == start && range.groupValues[2].toLong() == bytes - 1 &&
					range.groupValues[3] == bytes.toString() && (body.contentLength() < 0 || body.contentLength() == bytes - start)
				if (!valid) { discard(partial); throw FleetResumeMismatchException("The fleet download resumed at an unexpected position. It will start over.") }
				start
			}
			else -> throw FleetValidationException("The fleet download is unavailable. Prepare it again.")
		}
		emit(FleetDownloadProgress(FleetDownloadStage.DOWNLOADING, offset, bytes))
		// A full answer replaces the saved bytes; a partial one appends after them.
		body.byteStream().use { input -> FileOutputStream(partial, offset > 0).use { output ->
			val buffer = ByteArray(64 * 1024); var total = offset; var unsynced = 0L
			while (true) {
				check()
				val count = input.read(buffer)
				if (count < 0) break
				if (count.toLong() > bytes - total) { output.close(); discard(partial); throw FleetValidationException("The fleet download exceeds its announced size.") }
				requireSpace()
				output.write(buffer, 0, count); total += count; unsynced += count
				if (unsynced >= syncBytes) { output.fd.sync(); unsynced = 0 }
				emit(FleetDownloadProgress(FleetDownloadStage.DOWNLOADING, total, bytes))
			}
			output.fd.sync()
			if (total != bytes) throw IOException("The fleet download ended early. It will continue from ${total} bytes.")
		} }
		return null
	}

	private suspend fun execute(call: Call): Response = suspendCancellableCoroutine { continuation ->
		continuation.invokeOnCancellation { call.cancel() }
		call.enqueue(object : Callback {
			override fun onFailure(call: Call, e: IOException) { if (continuation.isActive) continuation.resumeWithException(e) }
			override fun onResponse(call: Call, response: Response) { continuation.resume(response, onCancellation = { _, value, _ -> value.close() }) }
		})
	}

	private fun discard(partial: File) { if (partial.exists() && !partial.delete()) FileOutputStream(partial).use { } }

	private companion object {
		val CONTENT_RANGE = Regex("bytes (\\d+)-(\\d+)/(\\d+)")
	}
}
