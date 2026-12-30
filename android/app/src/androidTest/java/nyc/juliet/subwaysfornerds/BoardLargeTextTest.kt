package nyc.juliet.subwaysfornerds

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.ForcedSize
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import nyc.juliet.subwaysfornerds.core.Settings
import nyc.juliet.subwaysfornerds.ui.AppContainer
import nyc.juliet.subwaysfornerds.ui.AppModel
import nyc.juliet.subwaysfornerds.ui.AppRoot
import nyc.juliet.subwaysfornerds.ui.account.AccountModel
import nyc.juliet.subwaysfornerds.ui.board.DockedPages
import nyc.juliet.subwaysfornerds.ui.board.StationTitle
import nyc.juliet.subwaysfornerds.ui.settings.SettingsActions
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import nyc.juliet.subwaysfornerds.ui.theme.SubwaysTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The station pager and the station name at large text on a phone-size screen (issue #56). */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class BoardLargeTextTest {
	@get:Rule(order = 0) val compose = createComposeRule()
	@get:Rule(order = 1) val failures = FailureArtifacts(compose)
	private val actions = object : SettingsActions {
		override fun exportSettings() {}
		override fun importSettings() {}
		override fun enableWidgetLocation() {}
		override fun openLocationSettings() {}
	}

	private fun bounds(tag: String): Rect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot

	/** Two favorites make station pages, so the real board shows its pager dock. */
	private fun showBoard(fontScale: Float, check: () -> Unit) {
		FixtureEnvironment.install(Settings(favorites = listOf(FIXTURE_STATION, "610")))
		val scope = MainScope()
		try {
			lateinit var model: AppModel
			lateinit var account: AccountModel
			val instrumentation = InstrumentationRegistry.getInstrumentation()
			instrumentation.runOnMainSync {
				model = AppModel(scope, AppContainer.overrides!!.invoke(instrumentation.targetContext))
				account = AccountModel(scope, DisabledAccounts(), MemoryVault())
			}
			compose.setContent {
				DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(DpSize(320.dp, 640.dp))) {
					DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale)) {
						LaunchedEffect(Unit) { model.runWhileActive() }
						AppRoot(model, account, actions)
					}
				}
			}
			compose.waitUntilAtLeastOneExists(hasTestTag("stationPager"), 15_000)
			compose.waitUntilAtLeastOneExists(hasTestTag("boardList"), 15_000)
			compose.waitForIdle()
			check()
		} finally { scope.cancel() }
	}

	@Test fun atLargeTextThePagerNeverCoversTheBoard() = showBoard(2f) {
		compose.onRoot().saveScreenshot("board-pager-font-200")
		val list = bounds("boardList")
		val dock = bounds("stationPager")
		assertTrue("The board $list must end above the pager $dock", list.bottom <= dock.top + 0.5f)
		assertTrue("The board keeps most of the screen: $list", list.height > dock.height * 3)
	}

	@Test fun atUsualTextThePagerStillFloatsOverTheBoard() = showBoard(1f) {
		compose.onRoot().saveScreenshot("board-pager-font-100")
		val list = bounds("boardList")
		val dock = bounds("stationPager")
		assertTrue("The board $list keeps the full height behind the pager $dock", list.bottom > dock.bottom)
	}

	@Test fun theLastRowScrollsClearOfADockOfAnyHeight() {
		compose.setContent {
			CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1f)) {
				Box(Modifier.size(320.dp, 480.dp)) {
					DockedPages(dock = { modifier -> Box(modifier.size(200.dp, 120.dp).testTag("dock")) }) { bottomInset ->
						LazyColumn(Modifier.fillMaxSize().testTag("list"), contentPadding = PaddingValues(bottom = bottomInset)) {
							items(30) { Box(Modifier.fillMaxWidth().height(48.dp).testTag("row$it")) }
						}
					}
				}
			}
		}
		compose.onNodeWithTag("list").performScrollToIndex(29)
		compose.waitForIdle()
		assertTrue("The last row ${bounds("row29")} is under the dock ${bounds("dock")}", bounds("row29").bottom <= bounds("dock").top + 0.5f)
	}

	private fun showTitle(name: String, fontScale: Float): TextLayoutResult {
		compose.setContent {
			CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
				// What a 320 dp screen leaves beside the arrow, station info, alerts and the star.
				SubwaysTheme(AppTheme.forId("subway")) { Box(Modifier.width(138.dp)) { StationTitle(name, Modifier.testTag("title")) } }
			}
		}
		val results = mutableListOf<TextLayoutResult>()
		val node = compose.onNodeWithTag("title").fetchSemanticsNode()
		node.config[SemanticsActions.GetTextLayoutResult].action?.invoke(results)
		assertEquals("The whole name stays in semantics", listOf(name), node.config[SemanticsProperties.Text].map { it.text })
		return results.single()
	}

	@Test fun aLongNameTakesTwoLinesAtMostAtLargeText() {
		val layout = showTitle("Cortlandt St / Chambers St / World Trade Center / Park Place", 2f)
		assertEquals(2, layout.lineCount)
		assertTrue("The cut is marked with an ellipsis", layout.isLineEllipsized(1))
	}

	@Test fun aLongNameIsNotCutAtUsualText() {
		val layout = showTitle("Cortlandt St / Chambers St / World Trade Center / Park Place", 1f)
		assertTrue("This name needs more than two lines here: ${layout.lineCount}", layout.lineCount > 2)
		assertFalse(layout.hasVisualOverflow)
	}
}
