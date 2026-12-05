package nyc.juliet.subwaysfornerds

import android.Manifest
import android.os.Build
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.delay
import nyc.juliet.subwaysfornerds.core.FleetPackSelection
import nyc.juliet.subwaysfornerds.fleet.FleetDownloads
import nyc.juliet.subwaysfornerds.fleet.OfflineFleetStore
import nyc.juliet.subwaysfornerds.ui.OfflineFleetStorage
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Stage one of scripts/test-android-fleet-resume.sh: starts a background fleet download through the
 * production storage and WorkManager, and returns while the archive is still arriving so the script
 * can kill the process mid-transfer. scripts/test-android-e2e.sh excludes this class.
 */
@RunWith(AndroidJUnit4::class)
class FleetResumeStageTest {
	@get:Rule val network = NativeNetworkAcceptanceRule()

	@Test fun startsABackgroundDownloadAndLeavesItRunning() {
		assumeTrue("Runs only from scripts/test-android-fleet-resume.sh (SFN_FLEET_RESUME_STAGE=start).", network.arguments.getString("SFN_FLEET_RESUME_STAGE") == "start")
		val recorded = network.requireRecordedServer()
		val base = network.arguments.getString("SFN_FLEET_API_BASE_URL")?.trim().orEmpty()
		val url = base.toHttpUrlOrNull()
		assertTrue("SFN_FLEET_API_BASE_URL must be a loopback URL: $base", url != null && url.host in setOf("127.0.0.1", "localhost"))
		val endpoint = url.toString().let { if (it.endsWith('/')) it else "$it/" }
		network.selectEndpoint(endpoint, recorded.now)
		val context = network.context
		if (Build.VERSION.SDK_INT >= 33) network.instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)

		val pack = network.io {
			FleetDownloads.cancel(context)
			OfflineFleetStore(context).clear()
			val client = network.client()
			var job = client.prepareFleetPack(FleetPackSelection())
			val deadline = SystemClock.elapsedRealtime() + 120_000
			while (job.state == "preparing" && SystemClock.elapsedRealtime() < deadline) { delay(1_000); job = client.fleetPackStatus(job.jobId) }
			val prepared = job.manifest ?: throw AssertionError("The fixture did not prepare a pack: ${job.state}")
			OfflineFleetStorage(context, OfflineFleetStore(context)).enqueueDownload(prepared, endpoint)
			prepared
		}
		val partial = File(File(context.noBackupFilesDir, "fleet-v1"), "${pack.id}.archive")
		network.waitFor(60_000, "the first archive bytes") {
			val running = WorkManager.getInstance(context).getWorkInfosForUniqueWork(FleetDownloads.WORK_NAME).get(10, TimeUnit.SECONDS).any { it.state == WorkInfo.State.RUNNING }
			running && partial.length() > 0
		}
		network.evidence.note("RESUME_STAGE started pack=${pack.id} partialBytes=${partial.length()} of ${pack.archiveByteLength}")
	}
}
