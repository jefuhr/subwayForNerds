package nyc.juliet.subwaysfornerds

import android.os.SystemClock
import android.util.Log
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import java.io.File
import java.util.regex.Pattern
import nyc.juliet.subwaysfornerds.ui.AppViewModel
import nyc.juliet.subwaysfornerds.ui.navigation.Route
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Real-clock rotation acceptance: the activity's Compose roots are destroyed and recreated.
 * Unlike a Compose test rule, UiAutomator leaves the replacement root on the production frame
 * clock, so native Back must both update the retained navigator and redraw the visible window.
 */
@RunWith(AndroidJUnit4::class)
class TransferRotationTest {
	@get:Rule val fixture = FixtureRule()
	private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
	private val device get() = UiDevice.getInstance(instrumentation)

	@Test fun theWayBackSurvivesRotationIntoTwoPanes() {
		try {
			device.setOrientationNatural()
			ActivityScenario.launch(MainActivity::class.java).use { scenario ->
				try {
					assertNotNull("Recorded board departures", device.wait(Until.findObject(By.res(Pattern.compile("departure_.*"))), 30_000))
					scrollToTag("boardList", FIRST_NORTH_L).click()
					awaitVisible("Boarding at 14 St-Union Sq")
					scrollToTag("trainDetails", "stop_L02N").click()
					awaitTag("transfersScreen")
					assertNotNull("Recorded transfer departures", device.wait(Until.findObject(By.res(Pattern.compile("connection_.*"))), 15_000))
					scrollToTag("transfersScreen", "openTransferStationBoard", Direction.UP).click()
					awaitVisible("6 Av / 14 St")

					lateinit var original: AppViewModel
					lateinit var stack: List<Route>
					scenario.onActivity {
						original = ViewModelProvider(it)[AppViewModel::class.java]
						stack = original.model.navigator.current.toList()
						assertEquals(3, stack.size)
						assertTrue(stack[0] is Route.Train && stack[1] is Route.Transfers && stack[2] is Route.StationBoard)
					}

					rotateAndAwait(landscape = true)
					awaitTag("listPane")
					awaitTag("detailPane")
					awaitVisible("Accessibility")
					awaitVisible("6 Av / 14 St")
					assertStack(scenario, original, stack)
					screenshot("transfer-station-board-landscape")

					// One actual native Back, not a model call or an in-app toolbar substitute.
					device.pressBack()
					awaitTag("transfersScreen")
					assertStack(scenario, original, stack.dropLast(1))
					rotateAndAwait(landscape = false)
					awaitTag("transfersScreen")
					assertStack(scenario, original, stack.dropLast(1))
					screenshot("transfer-after-rotation")

					device.pressBack()
					awaitTag("trainDetails")
					scrollToTag("trainDetails", "boardingStation", Direction.UP)
					awaitVisible("Boarding at 14 St-Union Sq")
					assertStack(scenario, original, stack.take(1))
					screenshot("transfer-boarding-origin-after-rotation")
				} catch (failure: Throwable) {
					runCatching { screenshot("FAILED-TransferRotationTest") }
					throw failure
				}
			}
		} finally {
			device.setOrientationNatural()
			device.unfreezeRotation()
		}
	}

	private fun assertStack(scenario: ActivityScenario<MainActivity>, original: AppViewModel, expected: List<Route>) {
		scenario.onActivity {
			val actual = ViewModelProvider(it)[AppViewModel::class.java]
			assertSame("Rotation must retain the view model", original, actual)
			assertEquals("Retained back stack", expected, actual.model.navigator.current.toList())
		}
		Log.i("TransferRotation", "retained stack: ${expected.map { it.javaClass.simpleName }}")
	}

	private fun awaitTag(tag: String): UiObject2 {
		return requireNotNull(device.wait(Until.findObject(By.res(tag)), 10_000)) { "Expected visible resource: $tag" }
			.also { Log.i("TransferRotation", "visible resource: $tag") }
	}

	private fun awaitVisible(text: String) {
		assertTrue("Expected visible text: $text", device.wait(Until.hasObject(By.text(text)), 10_000))
		Log.i("TransferRotation", "visible text: $text")
	}

	private fun scrollToTag(container: String, tag: String, direction: Direction = Direction.DOWN): UiObject2 {
		repeat(16) {
			device.wait(Until.findObject(By.res(tag)), 1_000)?.let { return it }
			awaitTag(container).scroll(direction, 0.6f)
		}
		error("Could not find $tag in $container")
	}

	private fun rotateAndAwait(landscape: Boolean) {
		Log.i("TransferRotation", "request landscape=$landscape")
		if (landscape) device.setOrientationLeft() else device.setOrientationNatural()
		val deadline = SystemClock.elapsedRealtime() + 10_000
		while ((device.displayWidth > device.displayHeight) != landscape && SystemClock.elapsedRealtime() < deadline) Thread.sleep(50)
		assertEquals("Actual display orientation", landscape, device.displayWidth > device.displayHeight)
	}

	private fun screenshot(name: String) {
		val directory = File(instrumentation.targetContext.getExternalFilesDir(null), "screenshots").apply { mkdirs() }
		val file = File(directory, "$name.png")
		assertTrue("Could not capture visible window: $name", device.takeScreenshot(file))
		Log.i("SubwaysScreenshots", file.absolutePath)
	}
}
