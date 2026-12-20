package nyc.juliet.subwaysfornerds

import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import nyc.juliet.subwaysfornerds.core.Display
import nyc.juliet.subwaysfornerds.ui.board.LineGroupActions
import nyc.juliet.subwaysfornerds.ui.board.LineSwitch
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import nyc.juliet.subwaysfornerds.ui.theme.SubwaysTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Settings > Lines at twice the font size in a phone-width card (a 1080 px screen at 540 dpi leaves
 * about 296 dp inside the card): every switch keeps its name, the name wraps between words rather than
 * one letter per line, the switch never covers the name or badge, and both group actions stay on screen.
 */
@RunWith(AndroidJUnit4::class)
class LineSwitchLayoutTest {
	@get:Rule(order = 0) val compose = createComposeRule()
	@get:Rule(order = 1) val failures = FailureArtifacts(compose)

	private val routes = listOf("A", "6X", "PATH-JSQ-33-HOB", "PATH-HOB-WTC", "PATH-NWK-WTC", "NJT-FUTURE")
	private val cardWidth = 296.dp

	private fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
		compose.setContent {
			val density = LocalDensity.current
			CompositionLocalProvider(LocalDensity provides Density(density.density, 2f)) {
				SubwaysTheme(AppTheme.forId("subway")) {
					Column(Modifier.width(cardWidth).testTag("card").semantics { testTagsAsResourceId = true }) { content() }
				}
			}
		}
	}

	private fun node(tag: String, merged: Boolean = false): SemanticsNode = compose.onNodeWithTag(tag, useUnmergedTree = !merged).fetchSemanticsNode()
	private fun bounds(tag: String): Rect = node(tag).boundsInRoot
	private fun names(node: SemanticsNode): List<String> =
		node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty() + node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }

	/** What TalkBack and UI Automator get for a tagged control: its own text and description, then its children's. */
	private fun spokenNames(tag: String): List<String>? {
		val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
		fun find(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
			if (node == null) return null
			if (node.viewIdResourceName == tag) return node
			for (i in 0 until node.childCount) find(node.getChild(i))?.let { return it }
			return null
		}
		fun spoken(node: AccessibilityNodeInfo): List<String> =
			listOfNotNull(node.text?.toString(), node.contentDescription?.toString()) + (0 until node.childCount).mapNotNull { node.getChild(it) }.flatMap { spoken(it) }
		repeat(20) {
			compose.waitForIdle()
			find(automation.rootInActiveWindow)?.let { return spoken(it) }
			Thread.sleep(250)
		}
		return null
	}

	private fun layout(tag: String): TextLayoutResult {
		val results = mutableListOf<TextLayoutResult>()
		node(tag).config[SemanticsActions.GetTextLayoutResult].action?.invoke(results)
		return results.single()
	}

	@Test fun eachLineSwitchKeepsItsNameAndRoomForItAtTwiceTheFontSize() {
		// One row at a time, so each is on screen for the platform accessibility check.
		var shown by mutableStateOf(routes.first())
		show { LineSwitch(shown, enabled = true) {} }
		for (route in routes) {
			shown = route
			compose.waitForIdle()
			val card = bounds("card")
			val name = Display.routeAccessibilityName(route)
			assertEquals("globalLine_$route names", listOf(name), names(node("globalLine_$route", merged = true)))
			val spoken = spokenNames("globalLine_$route")
			Log.i("LineSwitchLayoutTest", "$route: accessibility node says $spoken")
			assertNotNull("globalLine_$route is missing from the accessibility tree", spoken)
			assertEquals("globalLine_$route accessible name", listOf(name), spoken)

			val text = layout("globalLineName_$route")
			val breaks = (0 until text.lineCount - 1).map { text.getLineEnd(it) }
			Log.i("LineSwitchLayoutTest", "$route: ${text.lineCount} lines, breaks $breaks in \"$name\"")
			for (end in breaks) {
				val before = name[end - 1]
				assertTrue("$route name breaks inside a word at $end (${text.lineCount} lines): \"$name\"", before == ' ' || before == '–' || before == '-')
			}

			val row = bounds("globalLine_$route")
			val parts = mapOf("badge" to bounds("globalLineBullet_$route"), "name" to bounds("globalLineName_$route"), "switch" to bounds("globalLineSwitch_$route"))
			for ((part, box) in parts) assertTrue("$route $part $box leaves the row $row or card $card", box.left >= row.left && box.right <= row.right + 0.5f && box.right <= card.right + 0.5f)
			val list = parts.entries.toList()
			for (i in list.indices) for (j in i + 1 until list.size) {
				val overlap = list[i].value.intersect(list[j].value)
				assertTrue("$route ${list[i].key} ${list[i].value} overlaps ${list[j].key} ${list[j].value}", overlap.width <= 0.5f || overlap.height <= 0.5f)
			}
		}
	}

	@Test fun bothGroupActionsStayOnScreenAtTwiceTheFontSize() {
		val groups = listOf("Subway & SIR", "PATH", "NJ Transit")
		show { groups.forEach { LineGroupActions(it, enable = {}, hide = {}) } }
		val card = bounds("card")
		for (group in groups) {
			val enable = bounds("enableGroup_$group")
			val hide = bounds("hideGroup_$group")
			Log.i("LineSwitchLayoutTest", "$group: enable $enable hide $hide card $card")
			assertEquals("Enable $group", listOf("Enable $group"), names(node("enableGroup_$group", merged = true)))
			assertEquals("Hide $group", listOf("Hide $group"), names(node("hideGroup_$group", merged = true)))
			for ((label, box) in listOf("Enable" to enable, "Hide" to hide)) assertTrue("$label $group $box leaves the card $card", box.left >= card.left - 0.5f && box.right <= card.right + 0.5f)
			val overlap = enable.intersect(hide)
			assertTrue("Enable and Hide $group overlap: $enable, $hide", overlap.width <= 0.5f || overlap.height <= 0.5f)
			assertTrue("Hide $group is squeezed to $hide beside $enable", hide.height <= enable.height * 2.5f && hide.width >= enable.width / 3f)
		}
	}
}
