package nyc.juliet.subwaysfornerds.fleet

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.ForegroundInfo
import nyc.juliet.subwaysfornerds.MainActivity

/**
 * The fleet download's ongoing progress notification, with Cancel, and a short outcome notice when
 * the app is not on screen. Without notification permission nothing is shown and the download
 * still runs.
 */
object FleetDownloadNotifications {
	const val CHANNEL = "fleet_downloads"
	const val PROGRESS_ID = 4_101
	const val OUTCOME_ID = 4_102
	const val TITLE = "Downloading fleet pack"
	/** Opens the app on Settings, where the download's progress and Cancel are. */
	const val ACTION_SHOW = "nyc.juliet.subwaysfornerds.action.SHOW_FLEET_DOWNLOAD"
	const val ACTION_CANCEL = "nyc.juliet.subwaysfornerds.action.CANCEL_FLEET_DOWNLOAD"
	private const val STEPS = 1_000

	fun ensureChannel(context: Context) {
		val manager = context.getSystemService(NotificationManager::class.java) ?: return
		if (manager.getNotificationChannel(CHANNEL) != null) return
		manager.createNotificationChannel(NotificationChannel(CHANNEL, "Fleet downloads", NotificationManager.IMPORTANCE_LOW).apply {
			description = "Progress while a fleet pack downloads in the background"
			setShowBadge(false)
		})
	}

	fun progress(context: Context, progress: FleetDownloadProgress?): Notification {
		ensureChannel(context)
		val transfer = progress?.transfer()
		val fraction = transfer?.fraction
		val cancel = PendingIntent.getBroadcast(context, 2, Intent(context, FleetDownloadCancelReceiver::class.java).setAction(ACTION_CANCEL),
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
		return NotificationCompat.Builder(context, CHANNEL)
			.setSmallIcon(android.R.drawable.stat_sys_download)
			.setContentTitle(TITLE)
			.setContentText(transfer?.load?.detail ?: "Starting download…")
			.setProgress(STEPS, fraction?.let { (it * STEPS).toInt() } ?: 0, fraction == null)
			.setOngoing(true)
			.setOnlyAlertOnce(true)
			.setSilent(true)
			.setCategory(NotificationCompat.CATEGORY_PROGRESS)
			.setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
			.setContentIntent(openApp(context))
			.addAction(0, "Cancel", cancel)
			.build()
	}

	fun foregroundInfo(context: Context, progress: FleetDownloadProgress?): ForegroundInfo =
		ForegroundInfo(PROGRESS_ID, progress(context, progress), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)

	/** Updates the progress notification, also when it is not attached to a foreground service. */
	fun showProgress(context: Context, progress: FleetDownloadProgress?) = post(context, PROGRESS_ID, progress(context, progress))

	fun cancelProgress(context: Context) { NotificationManagerCompat.from(context).cancel(PROGRESS_ID) }

	/** A short notice of how a download ended, only when the app is not on screen to show it. */
	fun showOutcome(context: Context, title: String, text: String) {
		if (FleetForegroundCheck.appVisible()) return
		ensureChannel(context)
		post(context, OUTCOME_ID, NotificationCompat.Builder(context, CHANNEL)
			.setSmallIcon(android.R.drawable.stat_sys_download_done)
			.setContentTitle(title)
			.setContentText(text)
			.setStyle(NotificationCompat.BigTextStyle().bigText(text))
			.setAutoCancel(true)
			.setContentIntent(openApp(context))
			.build())
	}

	fun cancelOutcome(context: Context) { NotificationManagerCompat.from(context).cancel(OUTCOME_ID) }

	@SuppressLint("MissingPermission")
	private fun post(context: Context, id: Int, notification: Notification) {
		val manager = NotificationManagerCompat.from(context)
		if (!manager.areNotificationsEnabled()) return
		// Permission can be withdrawn between the check and the post.
		try { manager.notify(id, notification) } catch (_: SecurityException) { }
	}

	private fun openApp(context: Context): PendingIntent = PendingIntent.getActivity(context, 1,
		Intent(context, MainActivity::class.java).setAction(ACTION_SHOW).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
		PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
}
