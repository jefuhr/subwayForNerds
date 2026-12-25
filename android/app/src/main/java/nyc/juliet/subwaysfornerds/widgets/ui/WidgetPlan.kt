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
	val button = if (small) 26f else 30f
	val bulletGap = if (small) 3f else 4f
	val badgePadding = if (small) 3f else 4f
	/** A five-character clock, or "Passed", in bold. */
	val clockWidth = maxOf(time * 2.5f, detail * 3.4f)

	/** Sideways arrows are twice as wide as upright ones, so they are drawn a little smaller. */
	fun arrowSize(direction: String) = if (direction.startsWith("TO_")) destination else time
	fun arrowWidth(direction: String) = arrowSize(direction) * (if (direction.startsWith("TO_")) 1f else 0.5f)

	/** A round bullet is as wide as it is tall; a PATH or light rail badge is as wide as its name. */
	fun bulletWidth(route: String): Float =
		RouteSymbolGeometry.widgetBullet(route, named = false).badge?.let { it.length * bullet * 0.5f * 0.7f + 2 * badgePadding } ?: bullet

	fun sp(dp: Float): TextUnit = (dp / fontScale).sp

	/** Approximate height of one train row, used to choose how many fit. */
	fun rowHeight(destinationBelow: Boolean, withDetail: Boolean): Float =
		bullet + (if (destinationBelow) destination * 1.3f else 0f) + (if (withDetail) detail * 1.35f else 0f) + (if (compact) 4f else 7f)

	/** Height of one row of a mixed board: its bullet or clock, whichever is taller, its direction line and the gap below. */
	val mixedRowHeight = maxOf(bullet, time * 1.35f) + detail * 1.35f + WidgetPlan.MIXED_GAP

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

	private val columns = WidgetLayout.columns(snapshot, lockScreen)
	private val rowWidth = width - PADDING_X
	val columnGap = if (small) 8f else 12f
	val showBullets = !lockScreen || snapshot.lockScreen.showService
	private val arrow = columns.maxOf { metrics.arrowWidth(it.direction) } + ARROW_GAP
	private val widestBullet = if (showBullets) columns.flatMap { it.rows }.maxOfOrNull { metrics.bulletWidth(it.route) + metrics.bulletGap } ?: 0f else 0f

	/**
	 * Two columns only where each holds its arrow, widest bullet and a whole clock. Elsewhere the
	 * directions go one above the other at full width: an arrival with its minutes cut off is wrong, not just cramped.
	 */
	val stacked = body == Body.COLUMNS && arrow + widestBullet + metrics.clockWidth > (rowWidth - columnGap) / 2 + 0.5f

	/** Only a ride with stops repeats its report time, below them. One with nothing left to list needs it in the header or footer. */
	private val bodyRepeatsReport = body == Body.RIDE && snapshot.columns.any { it.rows.isNotEmpty() }
	/** Only text and no trains: a message, or a ride with nothing left to list. */
	private val textOnly = body == Body.MESSAGE || body == Body.RIDE && !bodyRepeatsReport
	/** Where the title would be squeezed out by the report time beside it, the time moves below the trains or message. */
	val reportBelow = small || lockScreen || !bodyRepeatsReport && titleIsSqueezed(now)
	/** Left out of a header without room for it when the body says it anyway. */
	val reportInHeader = !reportBelow && !(bodyRepeatsReport && titleIsSqueezed(now))
	/** Under a message there is room for a second line where the whole report time needs one. */
	val reportLines = if (textOnly && textWidth((WidgetLayout.reportLabel(snapshot, now)?.length ?: 0) + 2, metrics.footer) > rowWidth) 2 else 1
	val groupHeaders = WidgetLayout.shows(display, "groupHeaders") && snapshot.groupedBy != "direction" && !small

	private val hasDetail = columns.any { column -> column.rows.any { (if (lockScreen) it.lockDetail else it.homeDetail).isNotEmpty() || it.originLabel != null } }
	private val arrangement = arrange()
	/** Beside the bullet where [fitsBeside] allows, or on its own line. A row's spoken description always has it. */
	val destination: Destination get() = arrangement.destination
	val destinationBelow get() = destination == Destination.BELOW
	/** The line with the track, car type or boarding station, left out where it would push a direction off the widget. */
	val showDetail: Boolean get() = arrangement.detail

	/** Trains per direction for two columns, or in all for one merged list. */
	val rows: Int = when (body) {
		Body.COLUMNS -> maxOf(1, arrangement.rows)
		// The last row has no gap below it, unless the partial board line follows.
		Body.MIXED -> WidgetLayout.rowsThatFit(bodyHeight + MIXED_GAP, 0f, if (snapshot.message != null) MIXED_GAP + metrics.detail * 1.35f else 0f, metrics.mixedRowHeight, display.trainsPerDirection, minOf(MAX_CHILDREN, limits.rows))
		else -> 0
	}

	/** Whether a row has room for its destination between this line's bullet and the clock. */
	fun fitsBeside(route: String): Boolean = room(metrics.bulletWidth(route) + metrics.bulletGap) >= metrics.destination * MIN_DESTINATION

	/** Width left in a row after its arrow, a bullet this wide and the clock. */
	private fun room(bullet: Float): Float = (if (body == Body.COLUMNS && !stacked) (rowWidth - columnGap) / 2 else rowWidth) -
		(if (body == Body.COLUMNS) arrow else 0f) - bullet - metrics.clockWidth

	private class Arrangement(val destination: Destination, val detail: Boolean, val rows: Int)

	private fun arrange(): Arrangement {
		fun option(destination: Destination, detail: Boolean) = Arrangement(destination, detail, rowsThatFit(destination == Destination.BELOW, detail))
		val room = room(widestBullet)
		val wanted = WidgetLayout.shows(display, "destination")
		if (!stacked) {
			if (!wanted) return option(Destination.HIDDEN, hasDetail)
			val beside = !small && room >= metrics.destination * (if (metrics.largeText) 4f else MIN_DESTINATION)
			return option(if (beside) Destination.BESIDE else Destination.BELOW, hasDetail)
		}
		// Stacked directions share the height, so take what shows the most trains, then the most of each destination.
		val besideOrHidden = if (wanted) Destination.BESIDE else Destination.HIDDEN
		val allFitBeside = room >= metrics.destination * MIN_DESTINATION
		for (detail in listOf(hasDetail, false).distinct()) {
			val below = option(Destination.BELOW, detail)
			val other = option(besideOrHidden, detail)
			if (wanted && below.rows > 0 && (below.rows >= other.rows || !allFitBeside)) return below
			if (other.rows > 0) return other
		}
		return option(besideOrHidden, false)
	}

	/** Every train this size draws, for its cost. */
	fun trains(): List<WidgetDeparture> = when (body) {
		Body.COLUMNS -> columns.flatMap { it.rows.take(rows) }
		Body.MIXED -> WidgetLayout.mergedRows(snapshot).take(rows)
		else -> emptyList()
	}

	/** The height left for trains or a message between the header and the report time and notice below. */
	private val bodyHeight: Float get() {
		val header = maxOf(metrics.title * 1.6f, metrics.button) + (if (textOnly) messageGap else 6f)
		val footer = if (reportBelow) metrics.footer * (1.4f + (reportLines - 1) * LINE_HEIGHT) else 0f
		val notice = if (!small && !lockScreen && snapshot.notice != null && height >= NOTICE_HEIGHT) metrics.footer * 1.4f else 0f
		return height - PADDING_Y - header - footer - notice
	}

	/** Between the header and a message. */
	val messageGap: Float get() = if (small || body == Body.RIDE) 4f else 6f

	/** Lines of a message that fit, so a long one ends in "…" instead of being cut. A ride's train comes before it. */
	val messageLines: Int get() {
		val train = if (body == Body.RIDE) maxOf(metrics.bullet, metrics.destination * 1.35f) else 0f
		return (((bodyHeight - train) / metrics.destination - FONT_PADDING) / LINE_HEIGHT).toInt().coerceIn(1, 4)
	}

	/** The most trains per direction that fit the height, or 0 when not even one each does. */
	private fun rowsThatFit(destinationBelow: Boolean, detail: Boolean): Int {
		val available = bodyHeight
		val rowHeight = metrics.rowHeight(destinationBelow, detail)
		val maximum = minOf(if (lockScreen) 6 else MAX_ROWS, limits.rows)
		val cap = if (display.trainsPerDirection <= 0) maximum else minOf(display.trainsPerDirection, maximum)
		return (cap downTo 1).firstOrNull { count ->
			// Every change of group adds a line, so count the headers these trains really have.
			val heights = columns.map { column ->
				val shown = column.rows.take(count)
				if (shown.isEmpty()) metrics.detail * 1.35f else shown.size * rowHeight + headerCount(shown) * metrics.groupHeader * 1.5f
			}
			(if (stacked) heights.sum() else heights.max()) <= available
		} ?: 0
	}

	private fun headerCount(rows: List<WidgetDeparture>) = WidgetLayout.lines(rows, groupHeaders).count { it.header != null }

	/** Text lines beyond a train's own row: group headers, and details under a train. */
	fun extraLines(): Int = when (body) {
		Body.COLUMNS -> columns.sumOf { column ->
			val shown = column.rows.take(rows)
			headerCount(shown) + if (!showDetail) 0 else shown.count { (if (lockScreen) it.lockDetail else it.homeDetail).isNotEmpty() || it.originLabel != null }
		}
		Body.MIXED -> rows
		else -> 0
	}

	private fun titleIsSqueezed(now: Double) = titleRoom(WidgetLayout.reportLabel(snapshot, now)) < metrics.title * (if (metrics.largeText) 6f else 5f)

	/** Width left for the title beside the location icon, the report time and the refresh button. */
	private fun titleRoom(label: String?): Float {
		val report = if (label == null || !(WidgetLayout.shows(display, "updatedAt") || snapshot.estimated)) 0f else 6f + metrics.dot * 1.2f + textWidth(label.length, metrics.footer)
		return width - PADDING_X - report - (if (snapshot.notice != null) 12f else 0f) - (if (WidgetLayout.shows(display, "refreshButton")) 36f else 0f)
	}

	private fun textWidth(characters: Int, size: Float) = characters * size * 0.56f

	enum class Body { MESSAGE, RIDE, MIXED, COLUMNS }
	enum class Destination { BESIDE, BELOW, HIDDEN }

	companion object {
		const val MAX_ROWS = 14
		const val PADDING_X = 24f
		const val PADDING_Y = 20f
		const val ARROW_GAP = 3f
		/** One line of text, and the space above the first and below the last, in multiples of the text size. */
		const val LINE_HEIGHT = 1.17f
		const val FONT_PADDING = 0.16f
		/** Between the rows of a mixed board. */
		const val MIXED_GAP = 4f
		/** The notice gets a line of its own from this height. */
		const val NOTICE_HEIGHT = 250f
		/** The least width worth starting a destination in, in multiples of its text size: about four letters. */
		const val MIN_DESTINATION = 2.5f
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
	/** A train's views and text: about 3,300 on API 31, the largest measured, and some room for longer names. */
	private const val ROW_BYTES = 3_500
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
