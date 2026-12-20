package nyc.juliet.subwaysfornerds.ui.components

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.util.LruCache
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.core.content.res.ResourcesCompat
import nyc.juliet.subwaysfornerds.R
import nyc.juliet.subwaysfornerds.core.Display
import nyc.juliet.subwaysfornerds.core.RouteSymbol

/**
 * Subway bullets are drawn to match the MTA route symbols (issue #38): Helvetica Bold
 * letters (TeX Gyre Heros, a GUST-licensed Helvetica clone, since Android has no Helvetica),
 * a diamond for express service, and black letters only on the yellow N/Q/R/W.
 */
val RouteFont = FontFamily(Font(R.font.tex_gyre_heros_bold, FontWeight.Bold))

fun routeSymbolFor(route: String): RouteSymbol = Display.routeSymbol(route) ?: RouteSymbol(Display.displayRoute(route), express = false, darkInk = false)

/** What a widget shows for a line ([badge] text, or a drawn symbol when null) and what it says ([description]). */
data class WidgetBullet(val badge: String?, val description: String?)

object RouteSymbolGeometry {
	/** Sides at the default text size, in dp; the app scales them with the rider's font size. */
	const val smallSide = 26f
	const val regularSide = 34f
	/** The diamond is drawn this far past each edge of its frame so it reads at the same weight as the round bullets. */
	const val diamondOverhang = 0.09f
	/**
	 * Widget bitmaps stop growing here: a 20 dp bullet at 135% text on a 420 dpi screen is 71 px.
	 * Every bitmap travels inside the widget's RemoteViews, which must stay well under the binder limit.
	 */
	const val maxWidgetBitmapPx = 72

	/** Letters fill about half the circle, like the MTA's; diamonds and three-letter names use less. */
	fun labelSize(symbol: RouteSymbol, side: Float): Float =
		side * 0.62f * (if (symbol.express) 0.78f else 1f) * (if (symbol.label.length > 1) 0.56f else 1f)

	/** Width and height of the drawn shape, point to point for a diamond. */
	fun drawnSide(symbol: RouteSymbol, side: Float): Float = if (symbol.express) side * (1 + 2 * diamondOverhang) else side

	/**
	 * Padding between the bullet's frame and a selection ring of the given stroke width that leaves a
	 * 1 dp gap around the drawn circle or the diamond's points. It also holds the points inside a faded
	 * bullet's layer. Circles keep the 3 dp they had before express diamonds.
	 */
	fun selectionPadding(symbol: RouteSymbol?, side: Float, ring: Float): Float =
		(symbol?.let { drawnSide(it, side) - side } ?: 0f) / 2 + ring + 1

	/** A square standing on its corner, drawn slightly outside its frame so it reads at the same weight as the round bullets. */
	fun diamond(width: Float, height: Float = width): List<Pair<Float, Float>> {
		val dx = width * diamondOverhang; val dy = height * diamondOverhang
		return listOf(width / 2 to -dy, width + dx to height / 2, width / 2 to height + dy, -dx to height / 2)
	}

	/** Up to three letters fit a circle or diamond ("SIR"); longer names are drawn as a measured badge. */
	fun fitsInSymbol(symbol: RouteSymbol): Boolean = symbol.label.length <= 3

	fun widgetBitmapPx(px: Int): Int = px.coerceIn(1, maxWidgetBitmapPx)

	/**
	 * A widget bullet: a drawn symbol, or a text badge for PATH, light rail and names too long for a
	 * circle. It is named only when asked; departure rows already start with the line's name.
	 */
	fun widgetBullet(route: String, named: Boolean): WidgetBullet {
		val regional = Display.regionalRoute(route)
		val symbol = routeSymbolFor(route)
		val badge = regional?.label ?: symbol.label.takeUnless { fitsInSymbol(symbol) }
		return WidgetBullet(badge, if (named) regional?.name ?: symbol.accessibilityName else null)
	}

	/** Widget bitmaps depend only on the line and the size: colors and letters are the same in every theme. */
	fun bitmapKey(route: String, px: Int): String = "$route@$px"
}

object RouteDiamondShape : Shape {
	override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
		val points = RouteSymbolGeometry.diamond(size.width, size.height)
		return Outline.Generic(Path().apply {
			moveTo(points[0].first, points[0].second)
			points.drop(1).forEach { (x, y) -> lineTo(x, y) }
			close()
		})
	}
}

/**
 * Drawn widget bullets, shared by every row and every responsive size. RemoteViews sends each
 * distinct Bitmap object once, so a new bitmap per row per size multiplied the update's size.
 */
private val widgetBitmaps = object : LruCache<String, Bitmap>(64) {}

/** The bullet as a bitmap, for widgets: Glance can neither load a bundled font nor clip to a diamond. */
fun routeSymbolBitmap(context: Context, route: String, sizePx: Int): Bitmap {
	val px = RouteSymbolGeometry.widgetBitmapPx(sizePx)
	val key = RouteSymbolGeometry.bitmapKey(route, px)
	widgetBitmaps.get(key)?.let { return it }
	return drawRouteSymbol(context, route, px).also { widgetBitmaps.put(key, it) }
}

private fun drawRouteSymbol(context: Context, route: String, sizePx: Int): Bitmap {
	val symbol = routeSymbolFor(route)
	val bitmap = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
	val canvas = Canvas(bitmap)
	val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = routeColor(route).toArgb() }
	// The diamond reaches past its frame, so shrink the frame until it fits the bitmap.
	val frame = if (symbol.express) sizePx / (1 + 2 * RouteSymbolGeometry.diamondOverhang) else sizePx.toFloat()
	val offset = (sizePx - frame) / 2
	if (symbol.express) {
		val points = RouteSymbolGeometry.diamond(frame)
		val path = android.graphics.Path().apply {
			moveTo(points[0].first + offset, points[0].second + offset)
			points.drop(1).forEach { (x, y) -> lineTo(x + offset, y + offset) }
			close()
		}
		canvas.drawPath(path, fill)
	} else canvas.drawCircle(sizePx / 2f, sizePx / 2f, sizePx / 2f, fill)
	val ink = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		color = routeInk(route).toArgb()
		typeface = ResourcesCompat.getFont(context, R.font.tex_gyre_heros_bold)
		textSize = RouteSymbolGeometry.labelSize(symbol, frame)
		textAlign = Paint.Align.CENTER
	}
	canvas.drawText(symbol.label, sizePx / 2f, sizePx / 2f - (ink.ascent() + ink.descent()) / 2, ink)
	return bitmap
}
