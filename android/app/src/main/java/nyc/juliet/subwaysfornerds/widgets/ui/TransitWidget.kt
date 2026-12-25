package nyc.juliet.subwaysfornerds.widgets.ui

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProviderInfo
import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.ActionParameters
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.LocalAppWidgetOptions
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.appwidget.state.getAppWidgetState
import androidx.glance.appwidget.state.updateAppWidgetState
import androidx.glance.background
import androidx.glance.currentState
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ColumnScope
import androidx.glance.layout.Row
import androidx.glance.layout.RowScope
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxHeight
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.semantics.contentDescription
import androidx.glance.semantics.semantics
import androidx.glance.state.PreferencesGlanceStateDefinition
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextAlign
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import nyc.juliet.subwaysfornerds.R
import nyc.juliet.subwaysfornerds.core.Display
import nyc.juliet.subwaysfornerds.ui.components.regionalInk
import nyc.juliet.subwaysfornerds.ui.components.routeInk
import nyc.juliet.subwaysfornerds.ui.components.routeColor
import nyc.juliet.subwaysfornerds.ui.components.RouteSymbolGeometry
import nyc.juliet.subwaysfornerds.ui.components.routeSymbolBitmap
import nyc.juliet.subwaysfornerds.ui.theme.AppPalette
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetColumn
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetDeparture
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetRuntime
import nyc.juliet.subwaysfornerds.widgets.runtime.WidgetSnapshot

/** Renders the runtime's snapshot. Runtime owns refresh work; this class owns presentation. */
class TransitWidget : GlanceAppWidget() {
	/** A revision bumped on every runtime refresh; the composition reloads the snapshot when it changes. */
	override val stateDefinition = PreferencesGlanceStateDefinition

	override val sizeMode: SizeMode = SizeMode.Responsive(SIZES)

	override suspend fun provideGlance(context: Context, id: GlanceId) {
		// Glance owns a durable CoroutineWorker here. Await scheduling inside that owner rather
		// than blocking the receiver's main thread or taking its PendingResult a second time.
		runCatching { WidgetRuntime.scheduleAndAwait(context) }
		// The revision is read before the snapshot, so a refresh that lands in between still triggers a reload.
		val startRevision = getAppWidgetState(context, PreferencesGlanceStateDefinition, id)[SNAPSHOT_REVISION] ?: 0L
		val initial = WidgetRuntime.readAsync(context)
		provideContent {
			// A live session only recomposes on update, so the snapshot is reloaded whenever the revision moves.
			val revision = currentState(SNAPSHOT_REVISION) ?: 0L
			var snapshot by remember { mutableStateOf(initial) }
			var loadedRevision by remember { mutableStateOf(startRevision) }
			LaunchedEffect(revision) {
				if (revision != loadedRevision) {
					snapshot = WidgetRuntime.readAsync(context)
					loadedRevision = revision
				}
			}
			WidgetBody(snapshot, System.currentTimeMillis() / 1000.0, null, SIZES)
		}
	}

	override suspend fun onDelete(context: Context, glanceId: GlanceId) {
		// Glance awaits this callback before completing its receiver (or OEM fallback worker).
		runCatching { WidgetRuntime.scheduleAndAwait(context) }
		super.onDelete(context, glanceId)
	}

	companion object {
		val SNAPSHOT_REVISION = longPreferencesKey("snapshotRevision")
		/** Every size here travels in each update, so adding one spends the payload budget of all of them. */
		val SIZES = setOf(
			DpSize(110.dp, 110.dp), DpSize(180.dp, 110.dp), DpSize(250.dp, 110.dp),
			DpSize(180.dp, 180.dp), DpSize(250.dp, 180.dp), DpSize(250.dp, 280.dp), DpSize(320.dp, 380.dp),
		)
	}
}

/**
 * Widget placement starts periodic refresh and removing the last widget stops it; the runtime decides
 * the schedule from saved settings and the real widget count.
 *
 * Enable and disable hold their sole PendingResult while awaiting local WorkManager operations off
 * the main thread. Updates and deletions use Glance's existing asynchronous owner and the widget's
 * suspend hooks, so there is no second goAsync capture and no blocking main-thread wait.
 */
open class TransitWidgetReceiver : GlanceAppWidgetReceiver() {
	override val glanceAppWidget: GlanceAppWidget = TransitWidget()

	override fun onEnabled(context: Context) {
		super.onEnabled(context)
		whileBroadcastIsOpen(context) { app ->
			runCatching { WidgetRuntime.scheduleAndAwait(app) }
			runCatching { WidgetRuntime.requestRefreshAndAwait(app) }
		}
	}

	override fun onDisabled(context: Context) {
		super.onDisabled(context)
		whileBroadcastIsOpen(context) { app -> runCatching { WidgetRuntime.cancelScheduledRefreshAndAwait(app) } }
	}

	/** Runs off the main thread and finishes after every submitted operation completes, even on failure. */
	private fun whileBroadcastIsOpen(context: Context, work: suspend (Context) -> Unit) {
		val app = context.applicationContext
		val pending = goAsync()
		thread(name = "widget-schedule") {
			try { runBlocking { work(app) } } finally { pending?.finish() }
		}
	}
}

/** The hook runtime calls after every refresh or saved board: bump each widget's revision, then update it. */
object TransitWidgetUi {
	suspend fun updateAll(context: Context) {
		val manager = GlanceAppWidgetManager(context)
		val widget = TransitWidget()
		for (id in manager.getGlanceIds(TransitWidget::class.java)) {
			updateAppWidgetState(context, id) { preferences -> preferences[TransitWidget.SNAPSHOT_REVISION] = (preferences[TransitWidget.SNAPSHOT_REVISION] ?: 0L) + 1 }
			widget.update(context, id)
		}
	}
}

/** The refresh button: the runtime's one-shot refresh, which redraws widgets when it finishes. */
class RefreshWidgetAction : ActionCallback {
	override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
		WidgetRuntime.requestRefreshAndAwait(context)
	}
}

/** Colors for one theme; widgets keep the app theme rather than system dynamic colors. */
private class WidgetColors(theme: AppTheme) {
	private val palette = AppPalette.from(theme)
	val background = ColorProvider(theme.background)
	val card = ColorProvider(palette.card)
	val ink = ColorProvider(theme.ink)
	val muted = ColorProvider(palette.muted)
	val accent = ColorProvider(palette.action)
	val accentTint = ColorProvider(palette.accentTint)
	val warning = ColorProvider(palette.warning)
}

/** The same body for debug previews and screenshot tests, with a fixed clock and host category. */
@Composable
internal fun WidgetPreviewBody(snapshot: WidgetSnapshot, now: Double, lockScreen: Boolean, maxBytes: Int = WidgetBudget.MAX_BYTES) =
	WidgetBody(snapshot, now, lockScreen, setOf(LocalSize.current), maxBytes)

/** Draws one size. [sizes] are all the sizes sent in the same update, which share one payload budget of [maxBytes]. */
@Composable
private fun WidgetBody(snapshot: WidgetSnapshot, now: Double, forcedLockScreen: Boolean?, sizes: Set<DpSize>, maxBytes: Int = WidgetBudget.MAX_BYTES) {
	val context = LocalContext.current
	val options = LocalAppWidgetOptions.current
	val lockScreen = forcedLockScreen ?: (options.getInt(AppWidgetManager.OPTION_APPWIDGET_HOST_CATEGORY, -1) == AppWidgetProviderInfo.WIDGET_CATEGORY_KEYGUARD)
	val colors = WidgetColors(AppTheme.forId(snapshot.themeID))
	val size = LocalSize.current
	val fontScale = context.resources.configuration.fontScale
	val density = context.resources.displayMetrics.density
	val limits = WidgetBudget.limits(maxBytes) { choice -> WidgetBudget.estimate(sizes.map { WidgetPlan(snapshot, it.width.value, it.height.value, fontScale, lockScreen, now, choice) }, density) }
	val plan = WidgetPlan(snapshot, size.width.value, size.height.value, fontScale, lockScreen, now, limits)
	val metrics = plan.metrics
	val open = actionStartActivity(WidgetRuntime.navigationIntent(context, snapshot))
	Box(
		GlanceModifier.fillMaxSize().background(colors.background).cornerRadius(16.dp).padding(horizontal = 12.dp, vertical = 10.dp).clickable(open),
	) {
		Column(GlanceModifier.fillMaxSize()) {
			Header(snapshot, colors, plan, now)
			when (plan.body) {
				WidgetPlan.Body.MESSAGE -> {
					Spacer(GlanceModifier.height(plan.messageGap.dp))
					Row(GlanceModifier.fillMaxWidth().defaultWeight(), verticalAlignment = Alignment.Top) {
						Image(ImageProvider(R.drawable.commuter_cat), contentDescription = null, modifier = GlanceModifier.size(18.dp))
						Spacer(GlanceModifier.width(6.dp))
						Text(snapshot.message.orEmpty(), style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.destination)), maxLines = plan.messageLines)
					}
				}
				WidgetPlan.Body.RIDE -> RideBody(snapshot, colors, plan, now, size.height.value)
				WidgetPlan.Body.MIXED -> MixedBody(snapshot, colors, plan, now)
				WidgetPlan.Body.COLUMNS -> Columns(snapshot, colors, plan, now)
			}
			if (plan.reportBelow) Footer(snapshot, colors, plan, now)
			if (!plan.small && !lockScreen) snapshot.notice?.takeIf { size.height.value >= WidgetPlan.NOTICE_HEIGHT }?.let {
				Text(it, style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.footer)), maxLines = 1)
			}
		}
	}
}

/** Children in columns of ten or fewer: Glance drops the rest of a longer Column without an error the app sees. */
@Composable
private fun <T> Stack(items: List<T>, content: @Composable (T) -> Unit) {
	items.chunked(WidgetPlan.MAX_CHILDREN).forEach { chunk ->
		Column(GlanceModifier.fillMaxWidth()) { chunk.forEach { content(it) } }
	}
}

@Composable
private fun Header(snapshot: WidgetSnapshot, colors: WidgetColors, plan: WidgetPlan, now: Double) {
	val metrics = plan.metrics; val display = plan.display; val small = plan.small
	Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		if (WidgetLayout.shows(display, "stationName") || snapshot.stationID == null || snapshot.rideKey != null) {
			Text(
				if (snapshot.rideKey != null) "Your ride" else snapshot.stationName,
				style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.title), fontWeight = FontWeight.Medium),
				maxLines = 1,
				modifier = GlanceModifier.defaultWeight(),
			)
		} else Spacer(GlanceModifier.defaultWeight())
		if (snapshot.notice != null) {
			Image(
				ImageProvider(R.drawable.ic_widget_location_off), contentDescription = snapshot.notice,
				colorFilter = ColorFilter.tint(colors.muted), modifier = GlanceModifier.size(12.dp),
			)
		}
		if (plan.reportInHeader) {
			val showReport = WidgetLayout.shows(display, "updatedAt") || snapshot.estimated
			WidgetLayout.reportLabel(snapshot, now)?.takeIf { showReport }?.let { label ->
				Spacer(GlanceModifier.width(6.dp))
				Text("● ", style = TextStyle(color = if (snapshot.estimated) colors.warning else colors.accent, fontSize = metrics.sp(metrics.dot)))
				Text(label, style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.footer)), maxLines = 1)
			}
		}
		if (WidgetLayout.shows(display, "refreshButton") && !plan.lockScreen) {
			Spacer(GlanceModifier.width(6.dp))
			Box(
				GlanceModifier.size(metrics.button.dp).background(colors.accentTint).cornerRadius(15.dp).clickable(actionRunCallback<RefreshWidgetAction>())
					.semantics { contentDescription = "Refresh departures" },
				contentAlignment = Alignment.Center,
			) {
				Image(ImageProvider(R.drawable.ic_widget_refresh), contentDescription = null, colorFilter = ColorFilter.tint(colors.accent), modifier = GlanceModifier.size(if (small) 14.dp else 16.dp))
			}
		}
	}
}

/** Small, lock screen and narrow widgets put the report time below the trains or message; estimates always keep their label. */
@Composable
private fun Footer(snapshot: WidgetSnapshot, colors: WidgetColors, plan: WidgetPlan, now: Double) {
	val metrics = plan.metrics
	val show = snapshot.estimated || WidgetLayout.shows(snapshot.display, "updatedAt")
	val label = WidgetLayout.reportLabel(snapshot, now)?.takeIf { show } ?: return
	Row(verticalAlignment = Alignment.CenterVertically) {
		Text("● ", style = TextStyle(color = if (snapshot.estimated) colors.warning else colors.accent, fontSize = metrics.sp(metrics.dot)))
		Text(label, style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.footer)), maxLines = plan.reportLines)
	}
}

@Composable
private fun ColumnScope.Columns(snapshot: WidgetSnapshot, colors: WidgetColors, plan: WidgetPlan, now: Double) {
	val columns = WidgetLayout.columns(snapshot, plan.lockScreen)
	Spacer(GlanceModifier.height(if (plan.small) 4.dp else 6.dp))
	if (plan.stacked) Column(GlanceModifier.fillMaxWidth().defaultWeight()) {
		columns.forEach { column -> DirectionTrains(GlanceModifier.fillMaxWidth(), column, snapshot, colors, plan, now) }
	} else Row(GlanceModifier.fillMaxWidth().defaultWeight()) {
		columns.forEachIndexed { index, column ->
			if (index > 0) Spacer(GlanceModifier.width(plan.columnGap.dp))
			DirectionTrains(GlanceModifier.defaultWeight().fillMaxHeight(), column, snapshot, colors, plan, now)
		}
	}
}

/** One direction: its arrow, then its trains. */
@Composable
private fun DirectionTrains(modifier: GlanceModifier, column: WidgetColumn, snapshot: WidgetSnapshot, colors: WidgetColors, plan: WidgetPlan, now: Double) {
	val metrics = plan.metrics
	Row(modifier, verticalAlignment = Alignment.Top) {
		Text(
			WidgetLayout.arrow(column.direction),
			style = TextStyle(color = colors.accent, fontSize = metrics.sp(metrics.arrowSize(column.direction)), fontWeight = FontWeight.Bold),
			modifier = GlanceModifier.semantics { contentDescription = column.label },
		)
		Spacer(GlanceModifier.width(WidgetPlan.ARROW_GAP.dp))
		Column(GlanceModifier.defaultWeight()) {
			if (column.rows.isEmpty()) Text(if (plan.small) "No matches" else "No matching trains", style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)), maxLines = 1)
			Stack(WidgetLayout.lines(column.rows.take(plan.rows), plan.groupHeaders)) { line ->
				if (line.header != null) Text(line.header.uppercase(), style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.groupHeader), fontWeight = FontWeight.Medium), maxLines = 1)
				if (line.train != null) TrainRow(line.train, colors, plan, snapshot.timeFormat, now)
			}
		}
	}
}

@Composable
private fun TrainRow(row: WidgetDeparture, colors: WidgetColors, plan: WidgetPlan, format: String, now: Double) {
	val metrics = plan.metrics
	val detail = listOfNotNull(row.originLabel, (if (plan.lockScreen) row.lockDetail else row.homeDetail).takeIf { it.isNotEmpty() }).joinToString(" · ")
	val arrival = WidgetLayout.arrival(row, now, format)
	val description = WidgetLayout.rowDescription(row, now, format, detail)
	Column(GlanceModifier.fillMaxWidth().padding(bottom = if (metrics.compact) 3.dp else 5.dp).semantics { contentDescription = description }) {
		Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
			BulletAndDestination(row.route, row.destination.takeIf { plan.destination == WidgetPlan.Destination.BESIDE && plan.fitsBeside(row.route) }, colors, plan, plan.showBullets, FontWeight.Medium)
			Text(
				arrival,
				style = TextStyle(color = if (row.cached) colors.muted else colors.ink, fontSize = metrics.sp(if (arrival == "Passed") metrics.detail else metrics.time), fontWeight = FontWeight.Bold, textAlign = TextAlign.End),
				maxLines = 1,
			)
		}
		if (plan.destinationBelow) Text(row.destination, style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.destination)), maxLines = 1)
		if (plan.showDetail && detail.isNotEmpty()) Text(detail, style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)), maxLines = 1)
	}
}

/**
 * Everything before a row's clock. Exactly one child takes the leftover width, so the clock is
 * measured first and a long name is what gets shortened: the destination, or else the badge.
 */
@Composable
private fun RowScope.BulletAndDestination(route: String, destination: String?, colors: WidgetColors, plan: WidgetPlan, showBullet: Boolean, weight: FontWeight) {
	val metrics = plan.metrics
	val badge = showBullet && RouteSymbolGeometry.widgetBullet(route, named = false).badge != null
	if (destination == null && badge) {
		Box(GlanceModifier.defaultWeight().padding(end = metrics.bulletGap.dp), contentAlignment = Alignment.CenterStart) { Bullet(route, plan, named = false) }
		return
	}
	if (showBullet) { Bullet(route, plan, named = false); Spacer(GlanceModifier.width(metrics.bulletGap.dp)) }
	if (destination == null) Spacer(GlanceModifier.defaultWeight())
	else Text(destination, style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.destination), fontWeight = weight), maxLines = 1, modifier = GlanceModifier.defaultWeight())
}

/** Merged rows for boards with both subway and PATH directions; each row keeps its direction. */
@Composable
private fun ColumnScope.MixedBody(snapshot: WidgetSnapshot, colors: WidgetColors, plan: WidgetPlan, now: Double) {
	val rows = plan.trains()
	val metrics = plan.metrics; val display = plan.display
	Spacer(GlanceModifier.height(6.dp))
	Column(GlanceModifier.fillMaxWidth().defaultWeight()) {
		if (rows.isEmpty()) Text("No matching departures", style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)))
		Stack(rows) { row ->
			val detail = listOfNotNull(WidgetLayout.shortDirection(row.departure.direction), row.originLabel).joinToString(" · ")
			// A gap below the last row would take its height from that row's text.
			val gap = if (row === rows.last() && snapshot.message == null) 0f else WidgetPlan.MIXED_GAP
			Column(GlanceModifier.fillMaxWidth().padding(bottom = gap.dp).semantics { contentDescription = WidgetLayout.rowDescription(row, now, snapshot.timeFormat, detail) }) {
				Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
					val destination = if (WidgetLayout.shows(display, "destination")) row.destination else Display.routeLabel(row.route)
					BulletAndDestination(row.route, destination.takeIf { plan.fitsBeside(row.route) }, colors, plan, showBullet = true, FontWeight.Normal)
					Text(WidgetLayout.arrival(row, now, snapshot.timeFormat), style = TextStyle(color = if (row.cached) colors.muted else colors.ink, fontSize = metrics.sp(metrics.time), fontWeight = FontWeight.Bold))
				}
				Text(detail, style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)), maxLines = 1)
			}
		}
		if (snapshot.message != null) Text("Partial board · tap for station status", style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)), maxLines = 1)
	}
}

/** A followed ride: the estimated next stop and the stops after it, never an observed position. */
@Composable
private fun ColumnScope.RideBody(snapshot: WidgetSnapshot, colors: WidgetColors, plan: WidgetPlan, now: Double, heightDp: Float) {
	val metrics = plan.metrics
	val train = snapshot.ride?.train
	val rows = snapshot.columns.flatMap { it.rows }.sortedBy { it.arrival ?: Double.POSITIVE_INFINITY }
	val next = rows.firstOrNull()
	Spacer(GlanceModifier.height(4.dp))
	Row(verticalAlignment = Alignment.CenterVertically) {
		train?.route?.let { Bullet(it, plan); Spacer(GlanceModifier.width(6.dp)) }
		Text(train?.destination ?: "Saved ride", style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.destination), fontWeight = FontWeight.Medium), maxLines = 1)
	}
	if (next == null) {
		Text(snapshot.message ?: "No future saved estimates. Reconnect for an update.", style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.destination)), maxLines = plan.messageLines, modifier = GlanceModifier.defaultWeight())
		return
	}
	Text("Estimated next stop", style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)))
	Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Text(next.destination, style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.title), fontWeight = FontWeight.Bold), maxLines = 1, modifier = GlanceModifier.defaultWeight())
		Text(WidgetLayout.arrival(next, now, snapshot.timeFormat), style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.time), fontWeight = FontWeight.Bold))
	}
	val remaining = WidgetLayout.rowsThatFit(heightDp - 20f, metrics.title * 4f + 20f, metrics.footer * 2.6f, metrics.detail * 1.8f, 0, 5)
	// One column of their own, so the estimate and report time after them stay within the body's ten children.
	if (heightDp >= 220f) Stack(rows.drop(1).take(remaining)) { stop ->
		Row(GlanceModifier.fillMaxWidth()) {
			Text(stop.destination, style = TextStyle(color = colors.ink, fontSize = metrics.sp(metrics.detail)), maxLines = 1, modifier = GlanceModifier.defaultWeight())
			Text(WidgetLayout.arrival(stop, now, snapshot.timeFormat), style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)))
		}
	}
	Spacer(GlanceModifier.defaultWeight())
	if (snapshot.ride?.isComplete == false) Text("Partial saved trip", style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.detail)))
	if (!plan.lockScreen) WidgetLayout.reportLabel(snapshot, now)?.let { Text(it, style = TextStyle(color = colors.muted, fontSize = metrics.sp(metrics.footer)), maxLines = 2) }
}

/**
 * A line bullet: subway letters in their color, PATH and light rail names in a rounded badge.
 * Rows already start their description with the line's name, so their bullets pass `named = false`.
 */
@Composable
private fun Bullet(route: String, plan: WidgetPlan, named: Boolean = true) {
	val diameter = plan.metrics.bullet.dp
	val bullet = RouteSymbolGeometry.widgetBullet(route, named)
	if (bullet.badge != null) {
		// PATH and light rail names, and route names too long for a circle, in a badge that fits the name.
		val regional = Display.regionalRoute(route)
		val fill = regional?.let { Color(0xFF000000 or it.colors.first()) } ?: routeColor(route)
		val ink = if (regional != null) regionalInk(route) else routeInk(route)
		Box(
			GlanceModifier.height(diameter).background(ColorProvider(fill)).cornerRadius(diameter * 0.3f).padding(horizontal = plan.metrics.badgePadding.dp),
			contentAlignment = Alignment.Center,
		) {
			// A named badge reads as the line's full name, not its short label.
			Text(
				bullet.badge,
				style = TextStyle(color = ColorProvider(ink), fontSize = plan.metrics.sp(diameter.value * 0.5f), fontWeight = FontWeight.Bold),
				maxLines = 1,
				modifier = bullet.description?.let { name -> GlanceModifier.semantics { contentDescription = name } } ?: GlanceModifier,
			)
		}
	} else {
		// Drawn as a bitmap so the widget matches the MTA route symbols: Helvetica-style letters and express diamonds.
		val context = LocalContext.current
		val px = WidgetBudget.bulletPx(diameter.value, context.resources.displayMetrics.density, plan.bitmapPx)
		Image(ImageProvider(routeSymbolBitmap(context, route, px)), contentDescription = bullet.description, modifier = GlanceModifier.size(diameter))
	}
}
