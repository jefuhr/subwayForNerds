package nyc.juliet.subwaysfornerds.fleet

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RetiredFleetWorkerTest {
	@Test fun persistedWorkerCompletesWithoutTouchingPendingTransfer() = runBlocking {
		val instrumentation = InstrumentationRegistry.getInstrumentation()
		val target = instrumentation.targetContext
		val testStorage = Files.createTempDirectory(target.cacheDir.toPath(), "retired-fleet-worker-").toFile()
		var notificationRequests = 0
		val context = object : ContextWrapper(target) {
			// Keep the wrapper through WorkManager's applicationContext lookup so startup
			// retirement can run at any time without touching this fixture.
			override fun getApplicationContext(): Context = this
			override fun getNoBackupFilesDir(): File = testStorage

			override fun getSystemService(name: String): Any? {
				if (name == Context.NOTIFICATION_SERVICE) {
					notificationRequests++
					return null
				}
				return super.getSystemService(name)
			}
		}
		try {
			MockWebServer().use { server ->
				server.enqueue(MockResponse().setResponseCode(409))
				val fleet = File(context.noBackupFilesDir, "fleet-v1").apply { mkdir() }
				val pending = File(fleet, "pending.json")
				val manifest = instrumentation.context.assets.open("legacy-fleet/pending-manifest.json")
					.bufferedReader().use { JSONObject(it.readText()) }
				val partial = File(fleet, "${manifest.getString("id")}.archive").apply { writeText("partial archive") }
				val record = JSONObject().put("pack", manifest).put("apiBase", server.url("/api/v1/").toString())
					.put("startedAt", System.currentTimeMillis() / 1000.0).put("withoutForegroundService", true).toString()
				pending.writeText(record)
				val worker = TestListenableWorkerBuilder<FleetDownloadWorker>(context).build() as FleetDownloadWorker

				assertSame(context, worker.applicationContext)
				assertEquals("nyc.juliet.subwaysfornerds.fleet.FleetDownloadWorker", worker.javaClass.name)
				val result = worker.doWork()
				assertEquals(0, server.requestCount)
				assertEquals(ListenableWorker.Result.success(), result)
				assertEquals(record, pending.readText())
				assertEquals("partial archive", partial.readText())
				assertEquals(0, notificationRequests)
			}
		} finally {
			testStorage.deleteRecursively()
		}
	}
}
