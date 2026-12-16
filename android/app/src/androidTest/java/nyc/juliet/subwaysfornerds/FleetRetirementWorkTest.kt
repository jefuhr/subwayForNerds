package nyc.juliet.subwaysfornerds

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.await
import nyc.juliet.subwaysfornerds.data.retireFleetDownloads
import nyc.juliet.subwaysfornerds.fleet.FleetDownloadWorker
import nyc.juliet.subwaysfornerds.widgets.runtime.TransitWidgetRefreshWorker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class FleetRetirementWorkTest {
	@get:Rule val network = NativeNetworkAcceptanceRule()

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

		try {
			manager.enqueueUniqueWork(legacyTag, ExistingWorkPolicy.REPLACE, named).await()
			manager.enqueue(listOf(tagged, widget)).await()
			retireFleetDownloads(context)

			assertEquals(WorkInfo.State.CANCELLED, manager.getWorkInfoById(named.id).get(10, TimeUnit.SECONDS)?.state)
			assertEquals(WorkInfo.State.CANCELLED, manager.getWorkInfoById(tagged.id).get(10, TimeUnit.SECONDS)?.state)
			assertEquals(WorkInfo.State.ENQUEUED, manager.getWorkInfoById(widget.id).get(10, TimeUnit.SECONDS)?.state)
			assertFalse(fleet.exists())
			assertFalse(flags.contains("fleetNotificationsRequested"))
			assertEquals(true, flags.getBoolean("locationRequested", false))
		} finally {
			listOf(named, tagged, widget).forEach { manager.cancelWorkById(it.id).await() }
			flags.edit().remove("locationRequested").commit()
		}
	}
}
