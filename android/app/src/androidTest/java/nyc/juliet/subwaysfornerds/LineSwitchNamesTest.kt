package nyc.juliet.subwaysfornerds

import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith

/** Settings > Lines: each line switch is named once, by its visible name, not again by its bullet. */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class LineSwitchNamesTest {
	private val compose = createAndroidComposeRule<MainActivity>()
	@get:Rule val rules: RuleChain = RuleChain.outerRule(FixtureRule()).around(compose).around(FailureArtifacts(compose))

	@Test fun eachLineSwitchHasOneName() {
		compose.waitUntilAtLeastOneExists(hasTestTag("boardScreen"), 10_000)
		compose.onNodeWithTag("tab_settings").performClick()
		compose.onNodeWithTag("settingsScreen").performScrollToNode(hasTestTag("lineVisibilitySettings"))
		compose.onNodeWithTag("lineVisibilitySettings").performClick()
		compose.waitUntilAtLeastOneExists(hasTestTag("linesScreen"), 5_000)
		for ((route, name) in listOf("A" to "Line A", "L" to "Line L")) {
			compose.onNode(hasTestTag("linesScreen") and hasScrollToNodeAction()).performScrollToNode(hasTestTag("globalLine_$route"))
			val node = compose.onNodeWithTag("globalLine_$route").fetchSemanticsNode()
			assertEquals("globalLine_$route names", listOf(name), names(node))
		}
	}

	/** Everything TalkBack reads for a control: its merged descriptions and text, as one focus stop. */
	private fun names(node: SemanticsNode): List<String> =
		node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty() +
			node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }
}
