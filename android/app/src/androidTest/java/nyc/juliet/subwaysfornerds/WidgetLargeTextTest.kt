package nyc.juliet.subwaysfornerds

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Rect
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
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
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetColumn
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetDeparture
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetSnapshot
import nyc.juliet.subwaysfornerds.widgets.ui.WidgetPreviewBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import kotlin.math.roundToInt

/**
 * The widget's real RemoteViews, inflated at 420, 540 and 567 dpi with 1x, 1.3x and 2x text (issue #56).
 * Each case uses its own configuration context, so the device's settings do not change.
 */
@OptIn(ExperimentalGlanceRemoteViewsApi::class)
@RunWith(AndroidJUnit4::class)
class WidgetLargeTextTest {
	private val instrumentation = InstrumentationRegistry.getInstrumentation()
	private val now = 1_800_000_000.0
	private val routes = listOf("1", "2", "3", "7", "7X", "N", "Q", "R", "W", "S")

	/** Clocks are five characters wide ("12:34"), the widest a widget shows. */
	private fun snapshot(estimated: Boolean = false, rows: Int = 14): WidgetSnapshot {
		val start = now + 9 * 3600 + 600
		return WidgetSnapshot(
			stationID = "611", stationName = "Times Sq-42 St", sourceTime = now - 20, generatedAt = now, estimated = estimated, estimateUsable = estimated,
			columns = listOf("NORTH" to "Van Cortlandt Park-242 St", "SOUTH" to "Coney Island-Stillwell Av").map { (direction, destination) ->
				WidgetColumn(direction, direction, (0 until rows).map { index ->
					val route = routes[index % routes.size]
					WidgetDeparture(Departure(key = "$direction$index", tripKey = "t$direction$index", route = route, destination = destination, direction = direction,
						stopId = "R16", partId = "R16", area = "", time = start + index * 60, pattern = "", patternSource = "reported", location = "", feed = "gtfs", timestamp = now - 20), cached = estimated)
				})
			},
		)
	}

	private class Rendered(val root: FrameLayout, val density: Float) {
		val views: List<View> = visible(root)
		val texts: List<TextView> = views.filterIsInstance<TextView>()
		val clocks: List<TextView> = texts.filter { Regex("\\d{1,2}:\\d{2}").matches(it.text) }
		val rows: Int = views.count { ", arriving " in it.contentDescription?.toString().orEmpty() }
		fun text(value: String): TextView = texts.single { it.text.toString() == value }
		private fun visible(view: View): List<View> = if (view.visibility != View.VISIBLE) emptyList() else
			listOf(view) + ((view as? ViewGroup)?.let { group -> (0 until group.childCount).flatMap { visible(group.getChildAt(it)) } } ?: emptyList())
	}

	/** Composes at [size], then lays the views out at [shown], which a launcher may make wider than the size it picked. */
	private fun render(snapshot: WidgetSnapshot, dpi: Int, fontScale: Float, size: DpSize, shown: DpSize = size, name: String? = null): Rendered {
		val base = instrumentation.targetContext
		val context: Context = base.createConfigurationContext(Configuration(base.resources.configuration).apply { densityDpi = dpi; this.fontScale = fontScale })
		val remote = runBlocking { GlanceRemoteViews().compose(context, size) { WidgetPreviewBody(snapshot, now, lockScreen = false) }.remoteViews }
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

	@Test fun clocksTitleAndDestinationsStayReadableAtEveryDensityAndTextSize() {
		val problems = mutableListOf<String>()
		// A 5x3 widget is about 300 dp wide on a 320 dp screen, so launchers pick the 250 dp layout and stretch it.
		val cases = listOf(DpSize(250.dp, 180.dp) to DpSize(250.dp, 180.dp), DpSize(250.dp, 180.dp) to DpSize(300.dp, 230.dp), DpSize(320.dp, 380.dp) to DpSize(320.dp, 380.dp))
		for (dpi in listOf(420, 540, 567)) for (fontScale in listOf(1f, 1.3f, 2f)) for (estimated in listOf(false, true)) for ((size, shown) in cases) {
			val case = "$dpi dpi ${fontScale}x ${shown.width.value.toInt()}x${shown.height.value.toInt()}${if (estimated) " estimated" else ""}"
			val rendered = render(snapshot(estimated), dpi, fontScale, size, shown, "widget-${case.replace(' ', '-')}")
			if (rendered.clocks.size < 2) problems += "$case shows ${rendered.clocks.size} clocks"
			rendered.clocks.filter { needed(it) > it.width + 1 }.forEach { problems += "$case cuts ${it.text}: needs ${needed(it)} px, has ${it.width}" }
			val limit = 14f * minOf(fontScale, 1.35f) * rendered.density
			rendered.clocks.filter { it.textSize > limit * 1.06f }.forEach { problems += "$case draws ${it.text} at ${it.textSize} px, over the $limit px cap" }
			if (fontScale == 1f) continue // The usual layout is unchanged.
			val title = rendered.text("Times Sq-42 St")
			if (title.width < title.textSize * 5) problems += "$case leaves the title ${title.width} px for ${title.textSize} px text"
			rendered.texts.filter { it.text.startsWith("Coney Island") || it.text.startsWith("Van Cortlandt") }.forEach {
				if (it.width < it.textSize * 4) problems += "$case leaves a destination ${it.width} px for ${it.textSize} px text"
			}
		}
		assertTrue(problems.joinToString("\n"), problems.isEmpty())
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
