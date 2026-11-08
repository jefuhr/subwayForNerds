package nyc.juliet.subwaysfornerds.fleet

import android.content.Context
import android.os.SystemClock
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import nyc.juliet.subwaysfornerds.fleet.FleetForegroundPolicy.Mode
import java.io.IOException

/**
 * Continues the saved pending fleet download in the background, with a progress notification.
 *
 * A request first asks to run as a data sync foreground service. When the system refuses (a start
 * from the background, or Android 15's daily data sync limit), this run ends and the request is
 * marked to continue as ordinary work: WorkManager cannot demote a run it already moved to its
 * foreground set (see [FleetForegroundPolicy]). Ordinary work can be deferred or stopped by the
 * system; each later run resumes the saved bytes with Range. Only the rider's requested pack runs.
 */
class FleetDownloadWorker internal constructor(
	context: Context,
	parameters: WorkerParameters,
	private val serviceInForeground: suspend (Context) -> Boolean,
	private val appVisible: () -> Boolean,
) : CoroutineWorker(context, parameters) {
	/** The constructor WorkManager's default factory calls; kept for R8 in proguard-rules.pro. */
	constructor(context: Context, parameters: WorkerParameters) :
		this(context, parameters, { FleetForegroundCheck.awaitForegroundService(it) }, FleetForegroundCheck::appVisible)

	override suspend fun getForegroundInfo(): ForegroundInfo = FleetDownloadNotifications.foregroundInfo(applicationContext, null)

	override suspend fun doWork(): Result {
		val store = OfflineFleetStore(applicationContext)
		try {
			// A pack saved while the previous one finished is continued here rather than stranded.
			repeat(3) {
				val pending = store.loadPending()?.takeIf { it.state == PendingFleetDownload.State.ACTIVE } ?: return Result.success()
				val mode = FleetForegroundPolicy.mode(pending.withoutForegroundService, appVisible())
				if (mode == Mode.FOREGROUND_SERVICE && !promote()) {
					Log.i(TAG, "No foreground service for request ${pending.requestId}; ending this run so the download continues as ordinary work")
					store.markWithoutForegroundService(pending.requestId)
					return Result.retry()
				}
				val result = attempt(store, pending)
				if (result != null) return result
			}
			return Result.success()
		} finally { FleetDownloadNotifications.cancelProgress(applicationContext) }
	}

	/** Asks for the foreground service and checks the service really is in the foreground. */
	private suspend fun promote(): Boolean {
		val requested = try {
			setForeground(FleetDownloadNotifications.foregroundInfo(applicationContext, null))
			true
		} catch (stop: CancellationException) { throw stop }
		catch (refused: Exception) {
			Log.i(TAG, "Foreground service request failed: ${refused.message}")
			false
		}
		return FleetForegroundPolicy.promoted(requested, requested && serviceInForeground(applicationContext))
	}

	/** Null once the pack is saved; otherwise the work's result. */
	private suspend fun attempt(store: OfflineFleetStore, pending: PendingFleetDownload): Result? {
		val reporter = Reporter(applicationContext)
		try {
			store.resumePending(reporter::report) ?: return Result.success()
			FleetDownloadNotifications.showOutcome(applicationContext, "Fleet download saved", "Your saved fleet is ready to browse offline.")
			return null
		} catch (stop: CancellationException) {
			if (!currentCoroutineContext().isActive || isStopped) {
				// Stopped by the system: WorkManager runs it again and the transfer resumes with Range.
				if (FleetForegroundPolicy.ordinaryWorkAfterStop(stopReason)) withContext(NonCancellable) {
					Log.i(TAG, "Data sync time limit reached for request ${pending.requestId}; continuing as ordinary work")
					store.markWithoutForegroundService(pending.requestId)
				}
				throw stop
			}
			// Cancelled from the app or notification: the record is gone, so there is nothing to retry.
			return if (store.loadPending()?.state == PendingFleetDownload.State.ACTIVE) Result.retry() else Result.success()
		} catch (expired: FleetPackExpiredException) {
			FleetDownloadNotifications.showOutcome(applicationContext, "Fleet pack expired", "Open the app to prepare a fresh pack. Your previous download is still available.")
			return Result.failure()
		} catch (invalid: FleetValidationException) {
			FleetDownloadNotifications.showOutcome(applicationContext, "Fleet download failed", invalid.message ?: GAVE_UP)
			return Result.failure()
		} catch (network: IOException) {
			Log.i(TAG, "Fleet download attempt ${runAttemptCount + 1} for ${pending.pack.id.take(12)} failed: ${network.message}")
			if (runAttemptCount + 1 < MAX_ATTEMPTS) return Result.retry()
			store.markPendingFailed(GAVE_UP)
			FleetDownloadNotifications.showOutcome(applicationContext, "Fleet download failed", GAVE_UP)
			return Result.failure()
		} catch (error: Exception) {
			Log.w(TAG, "Fleet download failed", error)
			store.markPendingFailed(error.message ?: GAVE_UP)
			return Result.failure()
		}
	}

	/** At most one notification update a second, and only when the shown progress changes. */
	private class Reporter(private val context: Context) {
		private var shownAt = 0L
		private var shown: Pair<FleetDownloadStage, Int>? = null
		fun report(progress: FleetDownloadProgress) {
			val now = SystemClock.elapsedRealtime()
			val key = progress.stage to (progress.fraction?.let { (it * 1000).toInt() } ?: -1)
			if (key == shown || (key.first == shown?.first && now - shownAt < 1_000)) return
			shown = key; shownAt = now
			FleetDownloadNotifications.showProgress(context, progress)
		}
	}

	companion object {
		/** Runs, including the first, before repeated network failures are reported as a failed download. */
		const val MAX_ATTEMPTS = 12
		private const val TAG = "FleetDownload"
		private const val GAVE_UP = "The fleet download kept failing. Your previous download is still available. Try again when you have a steady connection."
	}
}
