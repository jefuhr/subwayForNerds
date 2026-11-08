package nyc.juliet.subwaysfornerds

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onRoot
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith

/** The track map is held back from the 0.8.0 store release, so default builds show no Map tab. */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class DeferredTrackMapTest {
	private val compose = createAndroidComposeRule<MainActivity>()
	@get:Rule val rules: RuleChain = RuleChain.outerRule(FixtureRule()).around(compose).around(FailureArtifacts(compose))

	@Test fun defaultBuildsLeaveOutTheMapTab() {
		assertFalse("This build enables the track map; store builds must not", BuildConfig.TRACK_MAP)
		compose.waitUntilAtLeastOneExists(hasTestTag("boardScreen"), 10_000)
		for (tab in listOf("tab_board", "tab_fleet", "tab_settings")) compose.waitUntilAtLeastOneExists(hasTestTag(tab), 5_000)
		compose.waitUntilDoesNotExist(hasTestTag("tab_map"), 1_000)
		compose.onRoot().saveScreenshot("deferred-track-map-tabs")
	}
}
