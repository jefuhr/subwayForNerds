package nyc.juliet.subwaysfornerds

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.await
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import nyc.juliet.subwaysfornerds.data.retireFleetDownloads
import nyc.juliet.subwaysfornerds.fleet.FleetDownloadWorker
import nyc.juliet.subwaysfornerds.widgets.runtime.TransitWidgetRefreshWorker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class FleetRetirementWorkTest {
	@get:Rule val network = NativeNetworkAcceptanceRule()

	@SuppressLint("MissingPermission")
	@Test fun onlyRetiredWorkAndStateAreCleared() = network.io {
		val context = network.context
		val manager = WorkManager.getInstance(context)
		val legacyTag = "fleet-pack-download"
		val named = OneTimeWorkRequestBuilder<FleetDownloadWorker>().setInitialDelay(1, TimeUnit.HOURS).build()
		val tagged = OneTimeWorkRequestBuilder<FleetDownloadWorker>().addTag(legacyTag).setInitialDelay(1, TimeUnit.HOURS).build()
		val widget = OneTimeWorkRequestBuilder<TransitWidgetRefreshWorker>().setInitialDelay(1, TimeUnit.HOURS).build()
		val fleet = File(context.noBackupFilesDir, "fleet-v1").apply { mkdirs() }
		File(fleet, "archive.part").writeText("partial")
		val flags = context.getSharedPreferences("ui-flags", 0)
		flags.edit().putBoolean("fleetNotificationsRequested", true).putBoolean("locationRequested", true).commit()
		val notifications = context.getSystemService(NotificationManager::class.java)
		val legacyChannel = "fleet_downloads"
		val retainedChannel = "retirement-test-retained"
		val fleetIDs = setOf(4101, 4102)
		val unrelatedID = 4103
		fun relevantNotifications() = notifications.activeNotifications.map { it.id }.toSet().intersect(fleetIDs + unrelatedID)
		suspend fun awaitNotifications(expected: Set<Int>) {
			withTimeout(5_000) { while (relevantNotifications() != expected) delay(25) }
		}

		try {
			notifications.createNotificationChannel(NotificationChannel(legacyChannel, "Legacy fleet", NotificationManager.IMPORTANCE_LOW))
			notifications.createNotificationChannel(NotificationChannel(retainedChannel, "Retained", NotificationManager.IMPORTANCE_LOW))
			val canPost = notifications.areNotificationsEnabled()
			if (canPost) {
				for (id in fleetIDs + unrelatedID) {
					val channel = if (id in fleetIDs) legacyChannel else retainedChannel
					notifications.notify(id, Notification.Builder(context, channel).setSmallIcon(android.R.drawable.stat_sys_download).build())
				}
				awaitNotifications(fleetIDs + unrelatedID)
			}
			manager.enqueueUniqueWork(legacyTag, ExistingWorkPolicy.REPLACE, named).await()
			manager.enqueue(listOf(tagged, widget)).await()
			retireFleetDownloads(context)

			assertEquals(WorkInfo.State.CANCELLED, manager.getWorkInfoById(named.id).get(10, TimeUnit.SECONDS)?.state)
			assertEquals(WorkInfo.State.CANCELLED, manager.getWorkInfoById(tagged.id).get(10, TimeUnit.SECONDS)?.state)
			assertEquals(WorkInfo.State.ENQUEUED, manager.getWorkInfoById(widget.id).get(10, TimeUnit.SECONDS)?.state)
			assertFalse(fleet.exists())
			assertFalse(flags.contains("fleetNotificationsRequested"))
			assertEquals(true, flags.getBoolean("locationRequested", false))
			assertNull(notifications.getNotificationChannel(legacyChannel))
			assertNotNull(notifications.getNotificationChannel(retainedChannel))
			if (canPost) awaitNotifications(setOf(unrelatedID))
		} finally {
			listOf(named, tagged, widget).forEach { manager.cancelWorkById(it.id).await() }
			flags.edit().remove("locationRequested").commit()
			for (id in fleetIDs + unrelatedID) notifications.cancel(id)
			notifications.deleteNotificationChannel(legacyChannel)
			notifications.deleteNotificationChannel(retainedChannel)
		}
	}
}
