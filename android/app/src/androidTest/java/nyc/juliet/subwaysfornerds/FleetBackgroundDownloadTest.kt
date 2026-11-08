package nyc.juliet.subwaysfornerds

import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.regex.Pattern
import kotlinx.coroutines.delay
import nyc.juliet.subwaysfornerds.core.FleetPackManifest
import nyc.juliet.subwaysfornerds.core.FleetPackSelection
import nyc.juliet.subwaysfornerds.core.Settings
import nyc.juliet.subwaysfornerds.fleet.FleetDownloadNotifications
import nyc.juliet.subwaysfornerds.fleet.FleetDownloads
import nyc.juliet.subwaysfornerds.fleet.OfflineFleetStore
import nyc.juliet.subwaysfornerds.fleet.PendingFleetDownload
import nyc.juliet.subwaysfornerds.ui.OfflineFleetStorage
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.FixMethodOrder
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.junit.runners.MethodSorters

/**
 * Fleet pack downloads keep going when the app leaves the screen. The production store, worker,
 * WorkManager, notification and cancel receiver run against the fixture server's background port,
 * whose archive bodies take FIXTURE_BACKGROUND_ARCHIVE_MS. The port is reached as 127.0.0.1 through
 * `adb reverse`, because the store allows plain HTTP only on loopback.
 *
 * Needs SFN_API_BASE_URL, SFN_TEST_NOW and SFN_FLEET_API_BASE_URL (see scripts/test-android-e2e.sh);
 * skipped otherwise. Methods run in name order: the notification-denied case needs the permission
 * not yet granted, which the runner script resets before instrumentation starts.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class FleetBackgroundDownloadTest {
	private val network = NativeNetworkAcceptanceRule()
	private val compose = createEmptyComposeRule()
	@get:Rule val rules: RuleChain = RuleChain.outerRule(network).around(compose)

	private val context get() = network.context
	private val device: UiDevice by lazy { UiDevice.getInstance(network.instrumentation) }
	private val evidence get() = network.evidence

	// MARK: Cases

	/** POST_NOTIFICATIONS is a runtime permission from API 33; older releases have no dialog to decline. */
	@SdkSuppress(minSdkVersion = 33)
	@Test fun a_deniedNotificationsStillDownloadInTheBackground() {
		val endpoint = requireFleetServer()
		assumeTrue("Notification permission is already granted; scripts/test-android-e2e.sh revokes it before instrumentation so this case can deny it.", !notificationsGranted())
		closeShade()
		resetFleet()
		try {
			val scenario = launchApp(endpoint)
			openSettings()
			prepare()
			tapDownload()
			// The first download offers the system dialog once; the rider declines it.
			val deny = permissionDenyButton()
			network.screenshot("a-01-permission-dialog")
			assertNotNull("The notification permission dialog appeared at the first download", deny)
			deny!!.click()
			evidence.note("declined POST_NOTIFICATIONS in the system dialog")
			val pack = awaitPending()
			compose.waitUntil(15_000) { textOf("fleetDownloadBackgroundNote") == "You can leave the app; the download continues." }
			network.screenshot("a-02-downloading-without-notifications")
			assertFalse("Permission stays declined", notificationsGranted())

			leaveApp()
			openShade()
			SystemClock.sleep(1_500)
			network.screenshot("a-03-shade-without-progress")
			assertFalse("Without permission the progress notification is not in the shade", device.hasObject(By.text(FleetDownloadNotifications.TITLE)))
			closeShade()

			awaitSucceededInBackground()
			assertEquals(pack.id, network.io { OfflineFleetStore(context).manifest() }?.id)
			scenario.close()
			relaunchAndFindSavedFleet("a-04-relaunched")
		} finally { closeShade(); resetFleet() }
	}

	@Test fun b_downloadFinishesInTheBackgroundWithAProgressNotification() {
		val endpoint = requireFleetServer()
		grantNotifications()
		closeShade()
		resetFleet()
		try {
			val scenario = launchApp(endpoint)
			openSettings()
			prepare()
			tapDownload()
			val pack = awaitPending()
			compose.waitUntil(15_000) { textOf("fleetDownloadBackgroundNote") == "You can leave the app; progress shows in a notification." }
			network.waitFor(20_000, "the progress notification") { progressNotificationPosted() }
			evidence.note("progress notification posted while the app was open")
			network.screenshot("b-01-downloading")

			leaveApp()
			openShade()
			val shown = device.wait(Until.hasObject(By.text(FleetDownloadNotifications.TITLE)), 15_000)
			network.screenshot("b-02-notification-shade")
			assertTrue("The progress notification is in the shade", shown)
			closeShade()

			awaitSucceededInBackground()
			val saved = network.io { OfflineFleetStore(context).manifest() }
			assertEquals("The saved fleet is the prepared pack", pack.id, saved?.id)
			assertEquals(pack, saved?.pack)
			assertNull(network.io { OfflineFleetStore(context).loadPending() })
			network.waitFor(10_000, "the progress notification to go away") { !progressNotificationPosted() }
			scenario.close()
			relaunchAndFindSavedFleet("b-03-relaunched")
		} finally { closeShade(); resetFleet() }
	}

	@Test fun c_cancelFromTheNotificationKeepsThePreviousFleet() {
		val endpoint = requireFleetServer()
		grantNotifications()
		closeShade()
		resetFleet()
		try {
			// The previous fleet: a 30-day pack saved with the store directly.
			val previous = network.io {
				val selection = FleetPackSelection(historyDays = 30)
				val pack = preparedPack(selection)
				OfflineFleetStore(context).download(pack, endpoint)
				pack
			}
			evidence.note("previous fleet ${previous.id.take(12)} saved (30 days)")
			val scenario = launchApp(endpoint)
			openSettings()
			compose.waitUntil(15_000) { textOf("savedFleetScope")?.contains("30 days") == true }
			prepare()
			tapDownload()
			val pack = awaitPending()
			assertNotEquals("The update is a different pack", previous.id, pack.id)
			network.waitFor(20_000, "the progress notification") { progressNotificationPosted() }

			leaveApp()
			val path = cancelFromShade()
			evidence.note("cancelled through $path")
			network.waitFor(20_000, "the download to stop") {
				network.io { OfflineFleetStore(context).loadPending() } == null && workStates().none { !it.isFinished }
			}
			network.waitFor(10_000, "the progress notification to go away") { !progressNotificationPosted() }
			assertEquals("The previous fleet stays", previous.id, network.io { OfflineFleetStore(context).manifest() }?.id)
			assertTrue("No partial archive is left", fleetDirectory().listFiles().orEmpty().none { it.name.endsWith(".archive") })
			network.screenshot("c-01-after-cancel")
			scenario.close()
			relaunchAndFindSavedFleet("c-02-relaunched")
			settingsNode("savedFleetScope").assertTextContains("30 days", substring = true)
		} finally { closeShade(); resetFleet() }
	}

	// MARK: Steps

	/** The fleet fixture endpoint, after the recorded-server prerequisites. */
	private fun requireFleetServer(): String {
		val recorded = network.requireRecordedServer()
		val base = network.arguments.getString("SFN_FLEET_API_BASE_URL")?.trim().orEmpty()
		if (base.isEmpty()) evidence.note("SKIPPED: SFN_FLEET_API_BASE_URL missing; no fleet coverage claimed.")
		assumeTrue("Fleet fixture prerequisite missing: SFN_FLEET_API_BASE_URL (the background port through adb reverse, e.g. http://127.0.0.1:8095/subwaysForNerds/api/v1/).", base.isNotEmpty())
		val url = base.toHttpUrlOrNull()
		assertNotNull("SFN_FLEET_API_BASE_URL is not a URL: $base", url)
		assertTrue("SFN_FLEET_API_BASE_URL must be loopback, where the store allows plain HTTP: $base", url!!.host in setOf("127.0.0.1", "localhost"))
		val endpoint = url.toString().let { if (it.endsWith('/')) it else "$it/" }
		network.selectEndpoint(endpoint, recorded.now)
		evidence.note("fleet endpoint $endpoint on API ${Build.VERSION.SDK_INT}")
		return endpoint
	}

	private fun launchApp(endpoint: String): ActivityScenario<MainActivity> {
		network.persist(Settings(), "602")
		network.installApp(fleet = OfflineFleetStorage(context, OfflineFleetStore(context)))
		evidence.note("launching with production fleet storage at $endpoint")
		return ActivityScenario.launch(MainActivity::class.java)
	}

	private fun openSettings() {
		compose.waitUntil(30_000) { compose.onAllNodes(hasTestTag("tab_settings")).fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithTag("tab_settings").performClick()
		compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("settingsScreen")).fetchSemanticsNodes().isNotEmpty() }
	}

	private fun settingsNode(tag: String) = compose.onNode(hasTestTag("settingsScreen") and hasScrollToNodeAction()).performScrollToNode(hasTestTag(tag)).let { compose.onNodeWithTag(tag) }

	private fun exists(tag: String): Boolean = runCatching { settingsNode(tag) }.isSuccess

	private fun textOf(tag: String): String? = runCatching {
		settingsNode(tag).fetchSemanticsNode().config.getOrElse(androidx.compose.ui.semantics.SemanticsProperties.Text) { emptyList() }.joinToString("") { it.text }
	}.getOrNull()

	private fun prepare() {
		settingsNode("checkFleetDownload").performClick()
		evidence.note("tapped Prepare download")
		compose.waitUntil(120_000) { exists("downloadFleet") || rateLimited() }
		assertFalse(RATE_LIMITED, rateLimited())
		settingsNode("fleetPackArchiveSize").assertIsDisplayed()
		evidence.note("pack prepared")
	}

	private fun rateLimited(): Boolean = compose.onAllNodes(hasText("HTTP 429", substring = true)).fetchSemanticsNodes().isNotEmpty()

	private fun awaitPending(): FleetPackManifest {
		var pending: PendingFleetDownload? = null
		network.waitFor(15_000, "the pending download record") {
			pending = network.io { OfflineFleetStore(context).loadPending() }
			pending?.state == PendingFleetDownload.State.ACTIVE
		}
		evidence.note("pending ${pending!!.pack.id.take(12)} archive ${pending!!.pack.archiveByteLength} bytes; work ${workStates()}")
		return pending!!.pack
	}

	/** The v2 compose rule queues composition effects until the test syncs, so sync before waiting on the system UI. */
	private fun tapDownload() {
		settingsNode("downloadFleet").performClick()
		compose.waitForIdle()
		evidence.note("tapped Download fleet")
	}

	private fun leaveApp() {
		device.pressHome()
		network.waitFor(15_000, "the app to stop") { mainActivityStages().let { stages -> stages.isNotEmpty() && stages.none { it == Stage.RESUMED || it == Stage.STARTED || it == Stage.PAUSED } } }
		device.waitForIdle()
		evidence.note("pressed Home; activity stages ${mainActivityStages()}; work ${workStates()}")
	}

	/** Expands the shade deterministically; UiDevice.openNotification toggles, so a shade left open would close. */
	private fun openShade() {
		device.wakeUp()
		network.shell("cmd statusbar expand-notifications")
		device.wait(Until.hasObject(By.res("com.android.systemui", "notification_stack_scroller")), 5_000)
		device.waitForIdle()
	}

	private fun closeShade() { runCatching { network.shell("cmd statusbar collapse") } }

	/** Waits for the unique work to succeed while no app activity is on screen. */
	private fun awaitSucceededInBackground() {
		val started = SystemClock.elapsedRealtime()
		network.waitFor(120_000, "the background download to succeed") {
			val stages = mainActivityStages()
			assertTrue("The app came back on screen during the background download: $stages", stages.none { it == Stage.RESUMED })
			workStates().contains(WorkInfo.State.SUCCEEDED)
		}
		evidence.note("work SUCCEEDED ${SystemClock.elapsedRealtime() - started}ms after leaving; activity stages ${mainActivityStages()}")
	}

	private fun relaunchAndFindSavedFleet(screenshot: String) {
		val scenario = ActivityScenario.launch(MainActivity::class.java)
		scenario.moveToState(Lifecycle.State.RESUMED)
		openSettings()
		settingsNode("openSavedFleet").assertIsDisplayed()
		network.screenshot(screenshot)
		evidence.note("relaunched: openSavedFleet shown")
	}

	/** Taps Cancel on the notification in the shade, expanding it first when collapsed. */
	private fun cancelFromShade(): String {
		openShade()
		assertTrue("The progress notification is in the shade", device.wait(Until.hasObject(By.text(FleetDownloadNotifications.TITLE)), 15_000))
		network.screenshot("c-00-shade")
		// Notification actions render in capitals on recent Android versions.
		val label = Pattern.compile("(?i)cancel")
		if (device.findObject(By.text(label)) == null) {
			val row = device.findObject(By.res("com.android.systemui", "expandableNotificationRow").hasDescendant(By.text(FleetDownloadNotifications.TITLE)))
			row?.findObject(By.res("android", "expand_button"))?.click()
			device.wait(Until.hasObject(By.text(label)), 5_000)
		}
		// Each progress update redraws the row, so a found button can go stale before the tap lands.
		var tapped = false
		for (attempt in 1..10) {
			val cancel = device.findObject(By.text(label)) ?: break
			tapped = runCatching { cancel.click() }.isSuccess
			if (tapped) break
			SystemClock.sleep(100)
		}
		assertTrue("The notification shows its Cancel action and it was tapped", tapped)
		closeShade()
		return "the notification's Cancel action in the shade"
	}

	/** The system dialog's deny button, by id or by its label; the dialog's layout differs across releases. */
	private fun permissionDenyButton(): UiObject2? {
		val label = Pattern.compile("(?i)don.?t allow")
		val deadline = SystemClock.elapsedRealtime() + 20_000
		while (SystemClock.elapsedRealtime() < deadline) {
			listOf("permission_deny_button", "permission_deny_and_dont_ask_again_button").firstNotNullOfOrNull { device.findObject(By.res("com.android.permissioncontroller", it)) }?.let { return it }
			device.findObject(By.pkg("com.android.permissioncontroller").text(label))?.let { return it }
			SystemClock.sleep(250)
		}
		val dump = File(network.artifactDirectory().apply { mkdirs() }, "e2e-FleetBackgroundDownloadTest-permission-dialog-hierarchy.xml")
		runCatching { device.dumpWindowHierarchy(dump) }
		evidence.note("deny button not found; window hierarchy at ${dump.absolutePath}")
		return null
	}

	// MARK: Device state

	private fun resetFleet() = network.io {
		FleetDownloads.cancel(context)
		OfflineFleetStore(context).clear()
		FleetDownloadNotifications.cancelOutcome(context)
	}

	private suspend fun preparedPack(selection: FleetPackSelection): FleetPackManifest {
		val client = network.client()
		var job = try { client.prepareFleetPack(selection) } catch (limited: nyc.juliet.subwaysfornerds.core.TransitException.HttpStatus) {
			throw AssertionError(if (limited.status == 429) RATE_LIMITED else limited.message, limited)
		}
		val deadline = SystemClock.elapsedRealtime() + 120_000
		while (job.state == "preparing" && SystemClock.elapsedRealtime() < deadline) { delay(1_000); job = client.fleetPackStatus(job.jobId) }
		return job.manifest ?: throw AssertionError("The fixture did not prepare a pack for $selection: ${job.state}")
	}

	private fun fleetDirectory() = File(context.noBackupFilesDir, "fleet-v1")

	private fun workStates(): List<WorkInfo.State> =
		WorkManager.getInstance(context).getWorkInfosForUniqueWork(FleetDownloads.WORK_NAME).get(10, TimeUnit.SECONDS).map { it.state }

	private fun progressNotificationPosted(): Boolean =
		context.getSystemService(NotificationManager::class.java).activeNotifications.any { it.id == FleetDownloadNotifications.PROGRESS_ID }

	private fun mainActivityStages(): List<Stage> {
		var stages = emptyList<Stage>()
		network.instrumentation.runOnMainSync {
			val registry = ActivityLifecycleMonitorRegistry.getInstance()
			stages = Stage.values().filter { stage -> registry.getActivitiesInStage(stage).any { it is MainActivity } }
		}
		return stages
	}

	private fun notificationsGranted() = context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

	private companion object {
		/** The fixture freezes the clock, so the pack endpoint's five-a-minute limit never resets within one fixture run. */
		const val RATE_LIMITED = "The fixture's fleet pack endpoint answered 429. Its clock is frozen, so a fixture process allows five pack requests in total; restart the fixture server (scripts/test-android-e2e.sh starts a fresh one)."
	}

	/** Granting never restarts the process, unlike revoking. */
	private fun grantNotifications() {
		if (Build.VERSION.SDK_INT >= 33 && !notificationsGranted()) network.instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
		evidence.note("POST_NOTIFICATIONS granted=${notificationsGranted()}")
	}
}
