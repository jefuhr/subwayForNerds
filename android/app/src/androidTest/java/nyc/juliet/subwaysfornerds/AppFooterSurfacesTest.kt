package nyc.juliet.subwaysfornerds

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.ForcedSize
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnySibling
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.IOException
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import nyc.juliet.subwaysfornerds.ui.AppContainer
import nyc.juliet.subwaysfornerds.ui.AppModel
import nyc.juliet.subwaysfornerds.ui.AppRoot
import nyc.juliet.subwaysfornerds.ui.account.AccountModel
import nyc.juliet.subwaysfornerds.ui.map.OverlapChooser
import nyc.juliet.subwaysfornerds.ui.map.SlowZoneList
import nyc.juliet.subwaysfornerds.ui.map.TrackMapModel
import nyc.juliet.subwaysfornerds.ui.map.TrainList
import nyc.juliet.subwaysfornerds.ui.settings.SettingsActions
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import nyc.juliet.subwaysfornerds.ui.theme.SubwaysTheme
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The version and licensing footer on surfaces that fixture runs can't open through the app: the map's
 * panels need the locally prepared track map artwork, and the empty fleet detail column exists only side by
 * side. Each is composed directly, with a map model that has no snapshot.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class AppFooterSurfacesTest {
	@get:Rule(order = 0) val compose = createComposeRule()
	@get:Rule(order = 1) val failures = FailureArtifacts(compose)
	private val scope = MainScope()
	private val map = TrackMapModel(scope, { _, _ -> throw IOException("The panels are composed without a snapshot.") }, { FIXTURE_NOW })

	@After fun tearDown() { scope.cancel() }

	@Test fun mapTrainsListEndsWithTheFooter() {
		show { TrainList(map, emptyList(), emptyList(), FIXTURE_NOW, {}, Modifier.fillMaxSize()) }
		assertListEnds("track-map-train-list", "app-footer-map-trains")
	}

	@Test fun slowZoneListEndsWithTheFooter() {
		show { SlowZoneList(map, FIXTURE_NOW) }
		assertListEnds("track-map-slow-zone-list", "app-footer-map-slow-zones")
	}

	@Test fun overlapChooserEndsWithTheFooter() {
		show { OverlapChooser(emptyList(), {}, {}, {}) }
		assertListEnds("track-map-chooser", "app-footer-map-chooser")
	}

	/** At twice the font size the footer still ends Settings, fully on screen, and its text really grows. */
	@Test fun settingsFooterFitsAtTwiceTheFontSize() {
		val (model, account) = fixtureApp()
		compose.setContent {
			DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(2f)) {
				LaunchedEffect(Unit) { model.runWhileActive() }
				AppRoot(model, account, NoSettingsActions)
			}
		}
		compose.waitUntilAtLeastOneExists(hasTestTag("boardScreen"), 10_000)
		compose.onNodeWithTag("tab_settings").performClick()
		compose.waitUntilAtLeastOneExists(hasTestTag("settingsScreen"), 5_000)
		val list = compose.onNode(hasTestTag("settingsScreen") and hasScrollToNodeAction())
		list.performScrollToNode(hasTestTag(FOOTER))
		repeat(2) { list.performTouchInput { swipeUp() }; compose.waitForIdle() }
		val footer = compose.onNode(hasTestTag(FOOTER) and hasAnyAncestor(hasTestTag("settingsScreen")))
			.assertIsDisplayed()
			.assert(hasText(versionLine))
			.assert(hasText(LICENSED))
		val bounds = footer.getBoundsInRoot()
		val screen = compose.onNodeWithTag("settingsScreen").getBoundsInRoot()
		assertTrue("The footer is clipped: $bounds in $screen", bounds.bottom <= screen.bottom && bounds.right <= screen.right)
		// Two 11sp caption lines with 24dp of padding are about 54dp tall at 1x.
		assertTrue("The footer did not scale: ${bounds.bottom - bounds.top}", bounds.bottom - bounds.top > 80.dp)
		compose.onRoot().saveScreenshot("app-footer-settings-font-scale-2")
	}

	@Test fun tabletFleetPlaceholderEndsWithTheFooter() {
		val (model, account) = fixtureApp()
		compose.setContent {
			DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(DpSize(1100.dp, 800.dp))) {
				LaunchedEffect(Unit) { model.runWhileActive() }
				AppRoot(model, account, NoSettingsActions)
			}
		}
		compose.waitUntilAtLeastOneExists(hasTestTag("detailPane"), 10_000)
		compose.onNodeWithTag("tab_fleet").performClick()
		compose.waitUntilAtLeastOneExists(hasText("Choose a car or consist"), 10_000)
		// Screens composed out of view can keep footers of their own under the pane; this is the placeholder's.
		val footer = compose.onNode(hasTestTag(FOOTER) and hasAnyAncestor(hasTestTag("detailPane")) and hasAnySibling(hasText("Choose a car or consist")))
			.assertIsDisplayed()
			.assert(hasText(versionLine))
			.assert(hasText(LICENSED))
		// It reads as the bottom of the column, not as part of the centered placeholder.
		val pane = compose.onNodeWithTag("detailPane").getBoundsInRoot()
		assertTrue("The footer should end within 48dp of the pane's bottom", footer.getBoundsInRoot().bottom >= pane.bottom - 48.dp)
		compose.onRoot().saveScreenshot("app-footer-tablet-fleet-placeholder")
	}

	private fun fixtureApp(): Pair<AppModel, AccountModel> {
		FixtureEnvironment.install()
		val context = InstrumentationRegistry.getInstrumentation().targetContext
		lateinit var model: AppModel
		lateinit var account: AccountModel
		InstrumentationRegistry.getInstrumentation().runOnMainSync {
			model = AppModel(scope, AppContainer.overrides!!.invoke(context))
			account = AccountModel(scope, DisabledAccounts(), MemoryVault())
		}
		return model to account
	}

	private fun show(content: @Composable () -> Unit) = compose.setContent { SubwaysTheme(AppTheme.forId("subway")) { content() } }

	private fun assertListEnds(listTag: String, screenshot: String) {
		compose.onNode(hasTestTag(listTag) and hasScrollToNodeAction()).performScrollToNode(hasTestTag(FOOTER))
		compose.onNode(hasTestTag(FOOTER) and hasAnyAncestor(hasTestTag(listTag)))
			.assertIsDisplayed()
			.assert(hasText(versionLine))
			.assert(hasText(LICENSED))
		compose.onNodeWithTag(listTag).saveScreenshot(screenshot)
	}

	private object NoSettingsActions : SettingsActions {
		override fun exportSettings() {}
		override fun importSettings() {}
		override fun enableWidgetLocation() {}
		override fun openLocationSettings() {}
	}

	private companion object {
		const val FOOTER = "appFooter"
		const val LICENSED = "Officially licensed by the Metropolitan Transportation Authority."
		val versionLine: String by lazy {
			val context = InstrumentationRegistry.getInstrumentation().targetContext
			val info = context.packageManager.getPackageInfo(context.packageName, 0)
			"Subway Nerds ${info.versionName} (${info.longVersionCode})"
		}
	}
}
