package nyc.juliet.subwaysfornerds.fleet

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * The notification's Cancel action. Not exported: only this app's own notification PendingIntent
 * reaches it. The previous saved fleet stays.
 */
class FleetDownloadCancelReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		if (intent.action != FleetDownloadNotifications.ACTION_CANCEL) return
		val result = goAsync()
		val app = context.applicationContext
		CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
			try { FleetDownloads.cancel(app) }
			catch (error: Exception) { Log.w(TAG, "Cancelling the fleet download failed", error) }
			finally { result.finish() }
		}
	}

	private companion object { const val TAG = "FleetDownload" }
}
