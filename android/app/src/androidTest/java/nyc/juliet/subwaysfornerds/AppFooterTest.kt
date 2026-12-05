package nyc.juliet.subwaysfornerds

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith

/**
 * Store listings require the app version and the MTA licensing statement on every screen. Each list is
 * scrolled to its end, because the footer is the last lazy row and exists only near the viewport. The
 * expected version comes from the installed package, so the footer can't drift from what the store sees.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class AppFooterTest {
	private val compose = createAndroidComposeRule<MainActivity>()
	@get:Rule val rules: RuleChain = RuleChain.outerRule(FixtureRule()).around(compose).around(FailureArtifacts(compose))

	@Test fun boardTrainDetailsAndSettingsEndWithTheFooter() {
		compose.waitForDepartures()
		assertFooterEnds("boardList", "app-footer-board-dark")
		compose.scrollToDeparture(FIRST_NORTH_L).performClick()
		compose.waitUntilAtLeastOneExists(hasTestTag("boardingStation"), 10_000)
		assertFooterEnds("trainDetails", "app-footer-train-dark")
		compose.onNodeWithTag("tab_settings").performClick()
		compose.waitUntilAtLeastOneExists(hasTestTag("settingsScreen"), 5_000)
		assertFooterEnds("settingsScreen", "app-footer-settings-dark")
	}

	@Test fun footerReadsInALightTheme() {
		val light = AppTheme.all.first { !it.dark }.id
		compose.waitUntilAtLeastOneExists(hasTestTag("boardScreen"), 10_000)
		compose.onNodeWithTag("tab_settings").performClick()
		compose.onNode(hasTestTag("settingsScreen") and hasScrollToNodeAction()).performScrollToNode(hasTestTag("theme_$light"))
		compose.onNodeWithTag("theme_$light").performClick()
		assertFooterEnds("settingsScreen", "app-footer-settings-light")
		compose.onNodeWithTag("tab_board").performClick()
		compose.waitForDepartures()
		assertFooterEnds("boardList", "app-footer-board-light")
	}

	/** The map isn't a list: the footer has its own row below the artwork, or sits under the notice when the artwork isn't installed. */
	@RequiresTrackMapFixture
	@Test fun trackMapShowsTheFooter() {
		compose.waitUntilAtLeastOneExists(hasTestTag("boardScreen"), 10_000)
		compose.onNodeWithTag("tab_map").performClick()
		compose.waitUntilAtLeastOneExists(hasTestTag("track-map-canvas") or hasTestTag("track-map-status"), 10_000)
		// Other tabs stay composed out of view, and the map's layout changes as its artwork loads, so the map's
		// footer is the one footer on screen: the row below the artwork, or under the notice without it.
		compose.waitUntil(10_000) { displayedFooter() != null }
		displayedFooter()!!
			.assert(hasText(versionLine))
			.assert(hasText(LICENSED))
		compose.onRoot().saveScreenshot("app-footer-map-dark")
	}

	private fun displayedFooter(): SemanticsNodeInteraction? {
		val footers = compose.onAllNodes(hasTestTag(FOOTER))
		return (0 until footers.fetchSemanticsNodes().size).map { footers[it] }.firstOrNull { runCatching { it.assertIsDisplayed() }.isSuccess }
	}

	/** Scrolls the list to its footer, then past it: the footer stays on screen because nothing follows it. */
	private fun assertFooterEnds(listTag: String, screenshot: String) {
		val list = compose.onNode(hasTestTag(listTag) and hasScrollToNodeAction())
		list.performScrollToNode(hasTestTag(FOOTER))
		repeat(2) { list.performTouchInput { swipeUp() }; compose.waitForIdle() }
		compose.onNode(hasTestTag(FOOTER) and hasAnyAncestor(hasTestTag(listTag)))
			.assertIsDisplayed()
			.assert(hasText(versionLine))
			.assert(hasText(LICENSED))
		// One accessibility element: once merged, no separate node in this list carries either line.
		compose.onAllNodes(hasText(LICENSED) and hasAnyAncestor(hasTestTag(listTag))).assertCountEquals(1)
		compose.onAllNodes(hasText(versionLine) and hasAnyAncestor(hasTestTag(listTag))).assertCountEquals(1)
		compose.onRoot().saveScreenshot(screenshot)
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
