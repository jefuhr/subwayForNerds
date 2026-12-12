package nyc.juliet.subwaysfornerds.fleet

import android.app.NotificationManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RetiredFleetWorkerTest {
	@Test fun persistedWorkerCompletesWithoutTouchingPendingTransfer() = runBlocking {
		val instrumentation = InstrumentationRegistry.getInstrumentation()
		val context = instrumentation.targetContext
		val fleet = File(context.noBackupFilesDir, "fleet-v1").apply { mkdirs() }
		val pending = File(fleet, "pending.json")
		val manager = context.getSystemService(NotificationManager::class.java)
		MockWebServer().use { server ->
			server.enqueue(MockResponse().setResponseCode(409))
			val manifest = instrumentation.context.assets.open("legacy-fleet/pending-manifest.json")
				.bufferedReader().use { JSONObject(it.readText()) }
			val partial = File(fleet, "${manifest.getString("id")}.archive").apply { writeText("partial archive") }
			val record = JSONObject().put("pack", manifest).put("apiBase", server.url("/api/v1/").toString())
				.put("startedAt", System.currentTimeMillis() / 1000.0).put("withoutForegroundService", true).toString()
			pending.writeText(record)
			val worker = TestListenableWorkerBuilder<FleetDownloadWorker>(context).build() as FleetDownloadWorker

			try {
				assertEquals("nyc.juliet.subwaysfornerds.fleet.FleetDownloadWorker", worker.javaClass.name)
				val result = worker.doWork()
				assertEquals(0, server.requestCount)
				assertEquals(ListenableWorker.Result.success(), result)
				assertEquals(record, pending.readText())
				assertEquals("partial archive", partial.readText())
				assertNull(manager.getNotificationChannel("fleet_downloads"))
			} finally {
				fleet.deleteRecursively()
				manager.deleteNotificationChannel("fleet_downloads")
			}
		}
	}
}
