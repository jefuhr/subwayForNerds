package nyc.juliet.subwaysfornerds.widgets.ui

import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import nyc.juliet.subwaysfornerds.core.WidgetDisplay
import nyc.juliet.subwaysfornerds.ui.components.RouteSymbolGeometry
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetDeparture
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetSnapshot

/**
 * Sizes for one widget size, in dp as they appear on screen. Small widgets keep their size; larger
 * ones follow large text up to 135%. The launcher multiplies text in sp by the system font scale
 * again, so [sp] divides by it first: the cap is the total scale, not a scale on top of the system's.
 */
internal class WidgetMetrics(val small: Boolean, val compact: Boolean, private val fontScale: Float) {
	val scale = minOf(fontScale, if (small) 1f else MAX_SCALE)
	/** Large enough that a column can't hold a bullet, a destination and a clock side by side. */
	val largeText = !small && scale >= LARGE_TEXT
	val title = (if (small) 13f else if (compact) 14f else 15f) * scale
	val bullet = (if (small) 16f else if (compact) 18f else 20f) * scale
	val time = (if (small) 12f else if (compact) 14f else 15f) * scale
	val destination = (if (small) 10f else if (compact) 11.5f else 12.5f) * scale
	val detail = (if (small || compact) 9f else 10f) * scale
	val footer = (if (small) 9f else 10f) * scale
	val groupHeader = 8f * scale
	val dot = 7f * scale

	fun sp(dp: Float): TextUnit = (dp / fontScale).sp

	/** Approximate height of one train row, used to choose how many fit. */
	fun rowHeight(destinationBelow: Boolean, withDetail: Boolean): Float =
		bullet + (if (destinationBelow) destination * 1.3f else 0f) + (if (withDetail) detail * 1.35f else 0f) + (if (compact) 4f else 7f)

	companion object {
		const val MAX_SCALE = 1.35f
		const val LARGE_TEXT = 1.3f
	}
}

/** The largest bullet bitmap and the most rows per direction a widget update may use. */
internal data class WidgetLimits(val bitmapPx: Int = RouteSymbolGeometry.maxWidgetBitmapPx, val rows: Int = WidgetPlan.MAX_ROWS)

/**
 * What one responsive size shows: text sizes, where the destination and report time go, and which
 * trains. The composables draw it and [WidgetBudget] adds up its cost, so the two always agree.
 */
internal class WidgetPlan(
	private val snapshot: WidgetSnapshot, private val width: Float, private val height: Float, fontScale: Float,
	val lockScreen: Boolean, now: Double, private val limits: WidgetLimits = WidgetLimits(),
) {
	val small = width < 170f || height < 120f
	val display: WidgetDisplay = if (lockScreen) snapshot.lockScreen.display else snapshot.display
	val metrics = WidgetMetrics(small, display.compact, fontScale)
	val bitmapPx get() = limits.bitmapPx
	val body = when {
		snapshot.message != null && snapshot.columns.none { it.rows.isNotEmpty() } -> Body.MESSAGE
		snapshot.rideKey != null -> Body.RIDE
		WidgetLayout.mixed(snapshot) -> Body.MIXED
		else -> Body.COLUMNS
	}

	/** A narrow column at large text gives the destination its own line instead of squeezing it to a letter or two. */
	val destinationBelow = small || metrics.largeText && destinationRoom() < metrics.destination * 4
	/** Where the title would be squeezed out by the report time beside it, the time moves below the trains. */
	val reportBelow = small || lockScreen || snapshot.rideKey == null && metrics.largeText && titleRoom(WidgetLayout.reportLabel(snapshot, now)) < metrics.title * 6
	val groupHeaders = WidgetLayout.shows(display, "groupHeaders") && snapshot.groupedBy != "direction" && !small

	/** Trains per direction for two columns, or in all for one merged list. */
	val rows: Int = when (body) {
		Body.COLUMNS -> columnRows()
		Body.MIXED -> WidgetLayout.rowsThatFit(height - PADDING_Y, metrics.title * 1.6f, metrics.footer * 1.4f, metrics.rowHeight(false, true), display.trainsPerDirection, minOf(10, limits.rows))
		else -> 0
	}

	/** Every train this size draws, for its cost. */
	fun trains(): List<WidgetDeparture> = when (body) {
		Body.COLUMNS -> WidgetLayout.columns(snapshot, lockScreen).flatMap { it.rows.take(rows) }
		Body.MIXED -> WidgetLayout.mergedRows(snapshot).take(rows)
		else -> emptyList()
	}

	private fun columnRows(): Int {
		val columns = WidgetLayout.columns(snapshot, lockScreen)
		val withDetail = columns.any { column -> column.rows.any { (if (lockScreen) it.lockDetail else it.homeDetail).isNotEmpty() || it.originLabel != null } }
		val header = metrics.title * 1.6f + 6f
		val footer = if (reportBelow) metrics.footer * 1.4f else 0f
		val rowHeight = metrics.rowHeight(destinationBelow && WidgetLayout.shows(display, "destination"), withDetail)
		val fit = WidgetLayout.rowsThatFit(height - PADDING_Y, header, footer, rowHeight, display.trainsPerDirection, minOf(if (lockScreen) 6 else MAX_ROWS, limits.rows))
		if (!groupHeaders) return fit
		// Every change of group adds a line, so count the headers these trains really have.
		return (fit downTo 2).firstOrNull { count ->
			columns.all { column ->
				val shown = column.rows.take(count)
				shown.size * rowHeight + headerCount(shown) * metrics.groupHeader * 1.5f <= height - PADDING_Y - header - footer
			}
		} ?: 1
	}

	private fun headerCount(rows: List<WidgetDeparture>) = WidgetLayout.lines(rows, groupHeaders).count { it.header != null }

	/** Text lines beyond a train's own row: group headers, and details under a train. */
	fun extraLines(): Int = when (body) {
		Body.COLUMNS -> WidgetLayout.columns(snapshot, lockScreen).sumOf { column ->
			val shown = column.rows.take(rows)
			headerCount(shown) + shown.count { (if (lockScreen) it.lockDetail else it.homeDetail).isNotEmpty() || it.originLabel != null }
		}
		Body.MIXED -> rows
		else -> 0
	}

	/** Width left for a destination between the bullet and a five-character clock in one of two columns. */
	private fun destinationRoom(): Float =
		(width - PADDING_X - 12f) / 2 - (metrics.time * 0.6f + 3f) - (metrics.bullet + 4f) - textWidth(5, metrics.time)

	/** Width left for the title beside the location icon, the report time and the refresh button. */
	private fun titleRoom(label: String?): Float {
		val report = if (label == null || !(WidgetLayout.shows(display, "updatedAt") || snapshot.estimated)) 0f else 6f + metrics.dot * 1.2f + textWidth(label.length, metrics.footer)
		return width - PADDING_X - report - (if (snapshot.notice != null) 12f else 0f) - (if (WidgetLayout.shows(display, "refreshButton")) 36f else 0f)
	}

	private fun textWidth(characters: Int, size: Float) = characters * size * 0.56f

	enum class Body { MESSAGE, RIDE, MIXED, COLUMNS }

	companion object {
		const val MAX_ROWS = 14
		const val PADDING_X = 24f
		const val PADDING_Y = 20f
		/** Glance silently drops every child of a Column after the tenth. */
		const val MAX_CHILDREN = 10
	}
}

/**
 * Keeps an update under the binder limit before it is sent. The app is never told when an update is
 * too large: the system drops it and the widget keeps its old content, and sending it again fails the
 * same way. Every responsive size travels in one update, so its cost is the sum of all of them plus
 * each distinct bullet bitmap once. When that is too much, bullets get coarser first, then trains
 * drop off the bottom of the tallest sizes.
 */
internal object WidgetBudget {
	/** One-way binder calls fail above about 512 KB; the rest is room for what this only estimates. */
	const val MAX_BYTES = 400_000
	/** A train's views and text. A busy board's 66 rows measured 324,472 bytes, about 95,000 of them bitmaps. */
	private const val ROW_BYTES = 3_300
	private const val LINE_BYTES = 700
	/** The header, columns and actions of one size. */
	private const val SIZE_BYTES = 2_500
	private val bitmapSizes = listOf(RouteSymbolGeometry.maxWidgetBitmapPx, 64, 56, 48, 40)
	private val rowCounts = listOf(WidgetPlan.MAX_ROWS, 10, 8, 6, 4, 2)

	/** The best-looking limits whose estimate fits [maxBytes], or the smallest there are. */
	fun limits(maxBytes: Int = MAX_BYTES, estimate: (WidgetLimits) -> Int): WidgetLimits {
		val choices = rowCounts.flatMap { rows -> bitmapSizes.map { px -> WidgetLimits(px, rows) } }
		return choices.firstOrNull { estimate(it) <= maxBytes } ?: choices.last()
	}

	/** Estimated bytes of one update that carries every size in [plans]. */
	fun estimate(plans: List<WidgetPlan>, density: Float): Int {
		val bitmaps = mutableMapOf<String, Int>()
		var bytes = 0
		for (plan in plans) {
			bytes += SIZE_BYTES + plan.extraLines() * LINE_BYTES
			for (train in plan.trains()) {
				bytes += ROW_BYTES
				if (RouteSymbolGeometry.widgetBullet(train.route, named = false).badge != null) continue
				val px = bulletPx(plan.metrics.bullet, density, plan.bitmapPx)
				bitmaps[RouteSymbolGeometry.bitmapKey(train.route, px)] = px * px * 4
			}
		}
		return bytes + bitmaps.values.sum()
	}

	/** The bitmap side for a bullet drawn [diameter] dp wide; the view scales a smaller bitmap up. */
	fun bulletPx(diameter: Float, density: Float, limit: Int): Int = RouteSymbolGeometry.widgetBitmapPx(minOf((diameter * density).roundToInt(), limit))
}
