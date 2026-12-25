package nyc.juliet.subwaysfornerds

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Rect
import android.graphics.drawable.BitmapDrawable
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.core.view.drawToBitmap
import androidx.glance.appwidget.ExperimentalGlanceRemoteViewsApi
import androidx.glance.appwidget.GlanceRemoteViews
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import nyc.juliet.subwaysfornerds.core.Departure
import nyc.juliet.subwaysfornerds.core.Display
import nyc.juliet.subwaysfornerds.core.WidgetDisplay
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetColumn
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetDeparture
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetSnapshot
import nyc.juliet.subwaysfornerds.widgets.ui.TransitWidget
import nyc.juliet.subwaysfornerds.widgets.ui.WidgetBudget
import nyc.juliet.subwaysfornerds.widgets.ui.WidgetPreviewBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import kotlin.math.roundToInt

/**
 * The widget's real RemoteViews, inflated at 420, 540 and 567 dpi with 1x to 2x text (issue #56).
 * Each case uses its own configuration context, so the device's settings do not change.
 */
@OptIn(ExperimentalGlanceRemoteViewsApi::class)
@RunWith(AndroidJUnit4::class)
class WidgetLargeTextTest {
	private val instrumentation = InstrumentationRegistry.getInstrumentation()
	private val now = 1_800_000_000.0
	private val routes = listOf("1", "2", "3", "7", "7X", "N", "Q", "R", "W", "S")

	/** Clocks are five characters wide ("12:34"), the widest a widget shows. */
	private fun snapshot(estimated: Boolean = false, rows: Int = 14, routes: List<String> = this.routes, directions: List<String> = listOf("NORTH", "SOUTH"),
		display: WidgetDisplay = WidgetDisplay(), detail: String = "", groupedBy: String = "direction", notice: String? = null): WidgetSnapshot {
		val start = now + 9 * 3600 + 600
		return WidgetSnapshot(
			stationID = "611", stationName = "Times Sq-42 St", sourceTime = now - 20, generatedAt = now, estimated = estimated, estimateUsable = estimated,
			display = display, groupedBy = groupedBy, notice = notice,
			columns = directions.mapIndexed { column, direction ->
				val destination = if (column % 2 == 0) "Van Cortlandt Park-242 St" else "Coney Island-Stillwell Av"
				WidgetColumn(direction, direction, (0 until rows).map { index ->
					val route = if (direction.startsWith("TO_") && routes.none { it.startsWith("PATH") }) "PATH-HOB-33" else routes[index % routes.size]
					WidgetDeparture(Departure(key = "$direction$index", tripKey = "t$direction$index", route = route, destination = destination, direction = direction,
						stopId = "R16", partId = "R16", area = "", time = start + index * 60, pattern = "", patternSource = "reported", location = "", feed = "gtfs", timestamp = now - 20), cached = estimated, homeDetail = detail, groupLabel = "Track ${index % 3}")
				})
			},
		)
	}

	private class Rendered(val root: FrameLayout, val density: Float) {
		val views: List<View> = visible(root)
		val texts: List<TextView> = views.filterIsInstance<TextView>()
		val clocks: List<TextView> = texts.filter { Regex("\\d{1,2}:\\d{2}").matches(it.text) }
		val rows: Int = views.count { ", arriving " in it.contentDescription?.toString().orEmpty() }
		val destinations: List<TextView> = texts.filter { it.text.startsWith("Coney Island") || it.text.startsWith("Van Cortlandt") }
		/** Sides of the drawn line bullets, in pixels. */
		val bulletPixels: List<Int> = views.filterIsInstance<ImageView>().mapNotNull { (it.drawable as? BitmapDrawable)?.bitmap?.width }
		fun text(value: String): TextView = texts.single { it.text.toString() == value }

		/** What is left of a view after every parent that clips it, in its own size: a view can measure right and still be cut off. */
		fun shown(view: View): Rect {
			val bounds = Rect(0, 0, view.width, view.height)
			var child = view
			while (child !== root) {
				val parent = child.parent as ViewGroup
				bounds.offset(child.left - parent.scrollX, child.top - parent.scrollY)
				if (parent.clipChildren && !bounds.intersect(0, 0, parent.width, parent.height)) return Rect()
				if (parent.clipToPadding && !bounds.intersect(parent.paddingLeft, parent.paddingTop, parent.width - parent.paddingRight, parent.height - parent.paddingBottom)) return Rect()
				child = parent
			}
			return bounds
		}
		private fun visible(view: View): List<View> = if (view.visibility != View.VISIBLE) emptyList() else
			listOf(view) + ((view as? ViewGroup)?.let { group -> (0 until group.childCount).flatMap { visible(group.getChildAt(it)) } } ?: emptyList())
	}

	/** Composes at [size], then lays the views out at [shown], which a launcher may make wider than the size it picked. */
	private fun render(snapshot: WidgetSnapshot, dpi: Int, fontScale: Float, size: DpSize, shown: DpSize = size, name: String? = null, maxBytes: Int = WidgetBudget.MAX_BYTES): Rendered {
		val base = instrumentation.targetContext
		val context: Context = base.createConfigurationContext(Configuration(base.resources.configuration).apply { densityDpi = dpi; this.fontScale = fontScale })
		val remote = runBlocking { GlanceRemoteViews().compose(context, size) { WidgetPreviewBody(snapshot, now, lockScreen = false, maxBytes = maxBytes) }.remoteViews }
		var result: Rendered? = null
		instrumentation.runOnMainSync {
			val density = context.resources.displayMetrics.density
			val frame = FrameLayout(context)
			frame.addView(remote.apply(context, frame))
			val width = (shown.width.value * density).roundToInt(); val height = (shown.height.value * density).roundToInt()
			frame.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
			frame.layout(0, 0, width, height)
			result = Rendered(frame, density)
			if (name != null) {
				val file = File(File(base.getExternalFilesDir(null), "screenshots").apply { mkdirs() }, "$name.png")
				file.outputStream().use { frame.drawToBitmap().compress(Bitmap.CompressFormat.PNG, 100, it) }
				Log.i("SubwaysScreenshots", file.absolutePath)
			}
		}
		return result!!
	}

	private fun needed(view: TextView) = view.paint.measureText(view.text.toString()) + view.paddingLeft + view.paddingRight

	/** Every size the widget sends, and larger spaces launchers fill with the size below them. */
	private val sizes: List<Pair<DpSize, DpSize>> = TransitWidget.SIZES.map { it to it } + listOf(
		DpSize(110.dp, 110.dp) to DpSize(165.dp, 200.dp), DpSize(180.dp, 180.dp) to DpSize(230.dp, 270.dp), DpSize(250.dp, 180.dp) to DpSize(300.dp, 230.dp),
	)
	private val path = listOf("TO_NY", "TO_NJ")
	private val usualBoards: Map<String, WidgetSnapshot> = mapOf(
		"compact" to snapshot(),
		"regular" to snapshot(display = WidgetDisplay(compact = false)),
		"path" to snapshot(routes = listOf("PATH-HOB-33"), directions = path),
	)
	private val otherBoards: Map<String, WidgetSnapshot> = mapOf(
		"estimated" to snapshot(estimated = true),
		"long-path" to snapshot(routes = listOf("PATH-NWK-WTC", "PATH-JSQ-33-HOB"), directions = path, display = WidgetDisplay(compact = false)),
		"mixed" to snapshot(directions = listOf("NORTH", "SOUTH") + path),
		"details" to snapshot(detail = "Track 4 · R211A", notice = "Location permission is off · saved station"),
		"groups" to snapshot(groupedBy = "track"),
		"short" to snapshot(rows = 1),
	)

	/** Everything wrong with one rendered board; the title, clocks and destinations must be readable, not only measured. */
	private fun problems(rendered: Rendered, snapshot: WidgetSnapshot, fontScale: Float, shown: DpSize): List<String> = buildList {
		val narrow = shown.width < 170.dp
		if (rendered.rows != rendered.clocks.size) add("${rendered.rows} trains but ${rendered.clocks.size} clocks")
		val mixed = snapshot.columns.size > 2
		for (direction in snapshot.columns.map { Display.directionLabel(it.direction) }) {
			if (!mixed && rendered.views.none { ", $direction, arriving " in it.contentDescription?.toString().orEmpty() }) add("no train for $direction")
		}
		if (rendered.clocks.isEmpty()) add("no clocks")
		for (clock in rendered.clocks) {
			val visible = rendered.shown(clock)
			if (visible.width() + 1 < needed(clock)) add("cuts ${clock.text}: needs ${needed(clock)} px, shows ${visible.width()}")
			if (visible.height() < clock.textSize) add("cuts ${clock.text}: ${clock.textSize} px text, shows ${visible.height()} px of its height")
			val limit = 15f * minOf(fontScale, 1.35f) * rendered.density
			if (clock.textSize > limit * 1.06f) add("draws ${clock.text} at ${clock.textSize} px, over the $limit px cap")
		}
		val title = rendered.text("Times Sq-42 St")
		if (rendered.shown(title).width() < title.textSize * 3) add("leaves the title ${rendered.shown(title).width()} px for ${title.textSize} px text")
		// A row may leave out a destination it has no room for, and still says it: any row at the narrowest sizes, a
		// "JSQ–33 via HOB" row, and an "NWK–WTC" row in the 180 dp layout at large text. Every other row has to show it.
		val excused = rendered.texts.count { it.text.startsWith("JSQ") || it.text.startsWith("NWK") && fontScale >= 1.3f && shown.width < 250.dp }
		if (!narrow && rendered.destinations.size < rendered.rows - excused) add("${rendered.destinations.size} destinations for ${rendered.rows} trains, $excused excused")
		for (destination in rendered.destinations) {
			val visible = rendered.shown(destination)
			if (visible.width() < destination.textSize * 2.2f || visible.height() < destination.textSize) add("leaves '${destination.text}' ${visible.width()}x${visible.height()} px for ${destination.textSize} px text")
		}
		for (badge in rendered.texts.filter { it.text.startsWith("HOB") || it.text.startsWith("NWK") }) {
			if (!narrow && (rendered.shown(badge).width() < badge.width || badge.layout.getEllipsisCount(0) > 0)) add("cuts the badge ${badge.text}")
		}
	}

	private fun checkBoards(boards: Map<String, WidgetSnapshot>, densities: List<Int>) {
		val found = mutableListOf<String>()
		var cases = 0; var failed = 0
		for (dpi in densities) for (fontScale in listOf(1f, 1.2f, 1.3f, 2f)) for ((kind, board) in boards) for ((size, shown) in sizes) {
			val case = "$dpi dpi ${fontScale}x ${shown.width.value.toInt()}x${shown.height.value.toInt()} $kind"
			val picture = "widget-${case.replace(' ', '-')}".takeIf { dpi == densities.last() && fontScale != 1.2f }
			val wrong = problems(render(board, dpi, fontScale, size, shown, picture), board, fontScale, shown).distinct()
			cases += 1
			if (wrong.isNotEmpty()) { failed += 1; found += wrong.take(3).map { "$case $it" } }
		}
		Log.i("SubwaysWidgets", "$failed of $cases cases have problems")
		assertTrue("$failed of $cases cases:\n${found.joinToString("\n")}", found.isEmpty())
	}

	@Test fun usualBoardsStayReadableAtEverySizeDensityAndTextSize() = checkBoards(usualBoards, listOf(420, 540, 567))

	@Test fun otherBoardsStayReadableAtEverySizeAndTextSize() = checkBoards(otherBoards, listOf(567))

	/** The renderer itself has to follow the budget: a correct estimate it never used would leave updates too large. */
	@Test fun aSmallBudgetReachesTheDrawnBulletsAndTrains() {
		val size = DpSize(320.dp, 380.dp)
		val full = render(snapshot(), 567, 1f, size)
		assertEquals(28, full.rows)
		assertEquals("18 dp bullets at 567 dpi", setOf(64), full.bulletPixels.toSet())
		val coarse = render(snapshot(), 567, 1f, size, maxBytes = 200_000, name = "widget-budget-coarse")
		assertEquals("bullets get coarser before trains go", 28, coarse.rows)
		assertEquals(28, coarse.bulletPixels.size)
		assertEquals(setOf(48), coarse.bulletPixels.toSet())
		val few = render(snapshot(), 567, 1f, size, maxBytes = 60_000, name = "widget-budget-few")
		assertEquals("then trains drop, evenly", 8, few.rows)
		assertEquals(setOf(40), few.bulletPixels.toSet())
	}

	@Test fun theTallestSizeDrawsAllFourteenTrainsEachWay() {
		val rendered = render(snapshot(), 420, 1f, DpSize(320.dp, 380.dp), name = "widget-fourteen-rows")
		assertEquals("Glance keeps only ten children of one column", 28, rendered.rows)
		assertEquals(28, rendered.clocks.size)
		val bottom = rendered.root.height
		rendered.clocks.forEach { clock ->
			val place = Rect(0, 0, clock.width, clock.height).also { rendered.root.offsetDescendantRectToMyCoords(clock, it) }
			assertTrue("${clock.text} at $place ends below the widget's $bottom px", place.bottom <= bottom)
		}
	}
}
