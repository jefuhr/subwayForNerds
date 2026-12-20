package nyc.juliet.subwaysfornerds

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.sp
import androidx.test.ext.junit.runners.AndroidJUnit4
import nyc.juliet.subwaysfornerds.ui.board.DirectionOption
import nyc.juliet.subwaysfornerds.ui.board.StationFilterRow
import nyc.juliet.subwaysfornerds.ui.components.RouteBullet
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import nyc.juliet.subwaysfornerds.ui.theme.SubwaysTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Route bullets at the default and the largest font size, and the board's line filters around them
 * (the Android follow-up to the iOS route bullet fixes). Uses only public composables that existed
 * before the fix, so the same file shows the failures on the old code.
 */
@RunWith(AndroidJUnit4::class)
class RouteBulletLayoutTest {
	@get:Rule(order = 0) val compose = createComposeRule()
	@get:Rule(order = 1) val failures = FailureArtifacts(compose)

	private val subway = AppTheme.forId("subway")
	private val green = Color(0xFF009952)

	private fun show(fontScale: Float, content: @androidx.compose.runtime.Composable () -> Unit) {
		compose.setContent {
			val density = LocalDensity.current
			CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale)) {
				SubwaysTheme(subway) { content() }
			}
		}
	}

	private fun sizeDp(tag: String): Pair<Float, Float> {
		val node = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
		val density = compose.density.density
		return node.size.width / density to node.size.height / density
	}

	@Test fun bulletsKeepTheirDefaultSize() {
		show(1f) {
			Row {
				RouteBullet("4", Modifier.testTag("b4"), small = true)
				RouteBullet("6X", Modifier.testTag("b6X"), small = true)
				RouteBullet("A", Modifier.testTag("bA"))
			}
		}
		assertSize(26f, 26f, sizeDp("b4"), "small 4")
		assertSize(26f, 26f, sizeDp("b6X"), "small 6X")
		assertSize(34f, 34f, sizeDp("bA"), "regular A")
	}

	@Test fun bulletsGrowWithTheirLetterAndKeepTheirShapeAtTwiceTheFontSize() {
		val routes = listOf("4", "6X", "Q", "SI", "W")
		show(2f) {
			Column {
				Row { routes.forEach { RouteBullet(it, Modifier.testTag("b$it"), small = true) } }
				RouteBullet("A", Modifier.testTag("bA"))
			}
		}
		// The side grows the way a 26 sp (or 34 sp) letter does, including Compose's nonlinear font scaling.
		val small = Density(compose.density.density, 2f).run { 26.sp.toDp().value }
		val regular = Density(compose.density.density, 2f).run { 34.sp.toDp().value }
		for (route in routes) {
			val (width, height) = sizeDp("b$route")
			android.util.Log.i("RouteBulletLayoutTest", "$route bullet at twice the font size: ${width}x$height dp; expected $small dp")
			// Circles stay round and diamonds stay even: the frame is square.
			assertEquals("$route is ${width}x$height dp", width, height, 0.75f)
			assertEquals("$route did not grow with its letter: ${width}x$height dp", small, width, 0.75f)
		}
		val (width, height) = sizeDp("bA")
		assertEquals("A is ${width}x$height dp", width, height, 0.75f)
		assertEquals("A did not grow with its letter: ${width}x$height dp", regular, width, 0.75f)
	}

	@Test fun lineFiltersNameTheLineOnceLikeItsBullet() {
		showFilters(selected = listOf("6X"), fontScale = 1f)
		for ((route, name) in listOf("6X" to "Filter line 6 express", "6" to "Filter line 6", "SI" to "Filter line SIR")) {
			val node = compose.onNodeWithTag("routeFilter_$route").fetchSemanticsNode()
			assertEquals("$route filter names", listOf(name), names(node))
		}
	}

	@Test fun theSelectionRingClearsTheExpressPoints() {
		showFilters(selected = listOf("6X"), fontScale = 1f)
		val (top, background) = topPointPixel("6X")
		assertTrue("The top point of the selected 6X is ${hex(top)}, not line green (background ${hex(background)})", close(top, green.toArgbInt(), 60))
	}

	@Test fun aFadedExpressFilterKeepsItsPoints() {
		showFilters(selected = listOf("6"), fontScale = 1f)
		val (top, background) = topPointPixel("6X")
		val expected = blend(green.toArgbInt(), background, 0.4f)
		assertTrue("The top point of the faded 6X is ${hex(top)}, expected about ${hex(expected)} over ${hex(background)}", close(top, expected, 40))
	}

	@OptIn(ExperimentalTestApi::class)
	@Test fun theRingClearsThePointsInWholePixelsAtEveryDensity() {
		// Compose rounds the frame and the padding to pixels separately, and `Modifier.border` rounds its
		// 2 dp stroke up to whole pixels and draws it inside the ring's bounds. So this measures the laid-out
		// pixels rather than comparing to ideal dp. It finds the bullet and its ring from the filter's
		// layout alone (the bullet's layout parent is the ring), so it runs unchanged against older code.
		val cases = listOf(1f, 2f).flatMap { scale ->
			listOf(1f, 1.5f, 2.625f, 2.75f, 3.375f, 3.5f).map { density -> density to scale }
		}
		val routes = listOf("6", "6X", "FX")
		compose.setContent {
			SubwaysTheme(subway) {
				// Lay out every case in one composition so each density has its own stable test nodes.
				Column(Modifier.verticalScroll(rememberScrollState())) {
					for ((index, case) in cases.withIndex()) {
						CompositionLocalProvider(LocalDensity provides Density(case.first, case.second)) {
							StationFilterRow(
								directions = listOf(DirectionOption("ALL", "All directions")), direction = "ALL", onDirection = {},
								routes = routes, selectedRoutes = routes, onToggleRoute = {}, onAllRoutes = {}, tagPrefix = "density${index}_",
							)
						}
					}
				}
			}
		}
		compose.waitUntilAtLeastOneExists(hasTestTag("density0_routeFilter_6"), timeoutMillis = 5_000)
		for ((index, case) in cases.withIndex()) {
			val (d, scale) = case
			for (route in routes) {
				val target = compose.onNodeWithTag("density${index}_routeFilter_$route", useUnmergedTree = true).fetchSemanticsNode()
				val bullet = innermost(target)
				val ringLayout = checkNotNull(bullet.layoutInfo.parentInfo) { "$route bullet has no layout parent" }
				val frame = bullet.size.width to bullet.size.height
				val ring = ringLayout.width to ringLayout.height
				val stroke = kotlin.math.ceil(2f * d)
				val what = "$route at density $d, font $scale: frame $frame, ring $ring, stroke $stroke, target ${target.size} px"
				android.util.Log.i("RouteBulletLayoutTest", what)
				assertEquals("square frame, $what", frame.first, frame.second)
				assertEquals("round ring, $what", ring.first, ring.second)
				val overhang = if (route.endsWith("X")) 0.09f * frame.first else 0f
				val gap = (ring.first - frame.first) / 2f - stroke - overhang
				// About 1 dp, less up to 1 px for rounding the padding and the stroke; never touching.
				assertTrue("the ring must clear the drawn shape (gap $gap px), $what", gap > 0f && gap >= d - 1f)
				assertTrue("the touch target must hold the ring, $what", target.size.width >= ring.first && target.size.height >= ring.second)
			}
		}
	}

	/**
	 * The bullet inside a line filter: the deepest node above the bullet's letter. The unmerged tree still
	 * lists the letter's text node under the bullet even though the bullet clears its semantics.
	 */
	private fun innermost(node: SemanticsNode): SemanticsNode {
		val child = node.children.singleOrNull() ?: return node
		return if (SemanticsProperties.Text in child.config) node else innermost(child)
	}

	@Test fun aNameTooLongForACircleStaysInsideItsBadge() {
		// Magenta is no route's fill or ink, so overflowing white or black letters both show up against it.
		val magenta = Color(0xFFFF00FF)
		show(1f) {
			Row(Modifier.testTag("strip").background(magenta)) {
				RouteBullet("NJT-FUTURE", Modifier.testTag("fallback"), small = true)
				Spacer(Modifier.width(24.dp))
			}
		}
		val bullet = compose.onNodeWithTag("fallback").fetchSemanticsNode()
		assertEquals(listOf("Line NJT-FUTURE"), names(bullet))
		val strip = compose.onNodeWithTag("strip").fetchSemanticsNode()
		val image = compose.onNodeWithTag("strip").captureToImage().asAndroidBitmap()
		val right = (bullet.boundsInRoot.right - strip.boundsInRoot.left).roundToInt()
		val gapEnd = minOf(image.width, right + (20 * compose.density.density).roundToInt())
		var painted = 0
		for (x in (right + 1) until gapEnd) for (y in 0 until image.height) if (!close(image.getPixel(x, y), android.graphics.Color.MAGENTA, 24)) painted++
		assertEquals("Pixels drawn past the badge's right edge (${bullet.size} px badge)", 0, painted)
	}

	private fun showFilters(selected: List<String>, fontScale: Float) = show(fontScale) {
		StationFilterRow(
			directions = listOf(DirectionOption("ALL", "All directions")), direction = "ALL", onDirection = {},
			routes = listOf("6", "6X", "SI"), selectedRoutes = selected, onToggleRoute = {}, onAllRoutes = {},
		)
	}

	/**
	 * The pixel just inside the top point of a diamond centered in its filter: 14.6 dp above the
	 * center, where the old ring (14 to 16 dp) and the old faded layer's edge (13 dp) both fall.
	 * Also returns the filter's corner, which is background.
	 */
	private fun topPointPixel(route: String): Pair<Int, Int> {
		val image = compose.onNodeWithTag("routeFilter_$route", useUnmergedTree = true).captureToImage().asAndroidBitmap()
		val density = compose.density.density
		val x = image.width / 2
		val y = (image.height / 2f - 14.6f * density).roundToInt()
		return image.getPixel(x, y) to image.getPixel(2, 2)
	}

	/** Everything TalkBack reads for a control: its merged descriptions and text, as one focus stop. */
	private fun names(node: SemanticsNode): List<String> =
		node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty() +
			node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }

	private fun assertSize(width: Float, height: Float, actual: Pair<Float, Float>, what: String) {
		assertEquals("$what width", width, actual.first, 0.75f)
		assertEquals("$what height", height, actual.second, 0.75f)
	}

	private fun Color.toArgbInt(): Int = android.graphics.Color.argb((alpha * 255).roundToInt(), (red * 255).roundToInt(), (green * 255).roundToInt(), (blue * 255).roundToInt())
	private fun channel(color: Int, shift: Int) = color shr shift and 255
	private fun close(a: Int, b: Int, tolerance: Int) = listOf(16, 8, 0).all { abs(channel(a, it) - channel(b, it)) <= tolerance }
	private fun blend(top: Int, under: Int, alpha: Float): Int {
		fun mix(shift: Int) = (channel(top, shift) * alpha + channel(under, shift) * (1 - alpha)).roundToInt()
		return android.graphics.Color.rgb(mix(16), mix(8), mix(0))
	}
	private fun hex(color: Int) = "#%06X".format(color and 0xFFFFFF)
}
