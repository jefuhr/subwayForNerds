package nyc.juliet.subwaysfornerds.fleet

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

/** Resolves the class name stored by older betas if WorkManager starts it before startup cleanup. */
class FleetDownloadWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
	override suspend fun doWork(): Result = Result.success()
}
