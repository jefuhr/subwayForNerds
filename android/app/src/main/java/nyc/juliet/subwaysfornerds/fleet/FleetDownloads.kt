package nyc.juliet.subwaysfornerds.fleet

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.await
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import java.util.concurrent.TimeUnit

/** The one background fleet download: unique work that continues the saved pending record. */
object FleetDownloads {
	const val WORK_NAME = "fleet-pack-download"

	fun request(): OneTimeWorkRequest = OneTimeWorkRequestBuilder<FleetDownloadWorker>()
		.setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
		// Starts at once when quota allows; otherwise it still runs as ordinary work.
		.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
		.setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
		.addTag(WORK_NAME)
		.build()

	/** Keeps a download already scheduled or running; the worker reads which pack from the record. */
	suspend fun enqueue(context: Context) {
		WorkManager.getInstance(context).enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, request()).await()
	}

	/** Removes the record first, so nothing can reschedule it, then stops the work and its notification. */
	suspend fun cancel(context: Context, store: OfflineFleetStore = OfflineFleetStore(context)) {
		store.discardPending()
		WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME).await()
		FleetDownloadNotifications.cancelProgress(context)
	}

	fun work(context: Context): Flow<FleetWorkStatus?> =
		WorkManager.getInstance(context).getWorkInfosForUniqueWorkFlow(WORK_NAME).map { FleetWorkStatus.of(it) }
}
