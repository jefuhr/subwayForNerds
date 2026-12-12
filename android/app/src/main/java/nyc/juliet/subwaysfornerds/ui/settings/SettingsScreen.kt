package nyc.juliet.subwaysfornerds.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import nyc.juliet.subwaysfornerds.R
import nyc.juliet.subwaysfornerds.core.PRODUCTION_API_BASE
import nyc.juliet.subwaysfornerds.core.Units
import nyc.juliet.subwaysfornerds.ui.AppModel
import nyc.juliet.subwaysfornerds.ui.Labels
import nyc.juliet.subwaysfornerds.ui.account.AccountModel
import nyc.juliet.subwaysfornerds.ui.components.ActionButton
import nyc.juliet.subwaysfornerds.ui.components.ChipRow
import nyc.juliet.subwaysfornerds.ui.components.ChoiceChip
import nyc.juliet.subwaysfornerds.ui.components.LinkButton
import nyc.juliet.subwaysfornerds.ui.components.ListScreen
import nyc.juliet.subwaysfornerds.ui.components.NavigationRow
import nyc.juliet.subwaysfornerds.ui.components.Notice
import nyc.juliet.subwaysfornerds.ui.components.RowContainer
import nyc.juliet.subwaysfornerds.ui.components.section
import nyc.juliet.subwaysfornerds.ui.fleet.SwitchRow
import nyc.juliet.subwaysfornerds.ui.navigation.Route
import nyc.juliet.subwaysfornerds.ui.theme.AppTheme
import nyc.juliet.subwaysfornerds.ui.theme.TextRoles
import nyc.juliet.subwaysfornerds.ui.theme.palette

/** Activity-level actions settings can ask for: system dialogs, file pickers and Custom Tabs. */
interface SettingsActions {
	fun exportSettings()
	fun importSettings()
	/** Asks for foreground location, then explains and opens the background permission page. */
	fun enableWidgetLocation()
	fun openLocationSettings()
}

@Composable
fun SettingsScreen(model: AppModel, account: AccountModel, actions: SettingsActions, open: (Route) -> Unit, wide: Boolean) {
	ListScreen("Settings", tag = "settingsScreen") {
		section("brand") {
			row {
				Row(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
					Image(painterResource(R.drawable.ic_brand_mark), contentDescription = null, modifier = Modifier.size(44.dp))
					Text("subways for nerds.", style = TextRoles.headline)
				}
			}
		}
		section("board", header = "Board") {
			row { NavigationRow("Combined stations", { open(Route.CombinedStations) }, Modifier.testTag("combinedStationsSettings")) }
			row { NavigationRow("Lines", { open(Route.Lines) }, Modifier.testTag("lineVisibilitySettings")) }
			row { NavigationRow("Station selection", { open(Route.StationSelectionSettings(widget = false)) }, Modifier.testTag("stationSelectionSettings"), value = Labels.stationModeTitle(model.settings.stationSelection.mode)) }
			row { NavigationRow("Favorite trains", { open(Route.FavoriteTrains) }, Modifier.testTag("favoriteTrainsSettings")) }
			row { SwitchRow("Save transfer filters separately", model.settings.transfers.separateFilters, { model.setSeparateTransferFilters(it) }, Modifier.testTag("separateTransferFilters"), subtitle = TransferText.mode(model.settings.transfers)) }
		}
		section("departureRows", header = "Departure rows") {
			val rows = model.departureRows
			row { SwitchRow("Track source (reported/scheduled)", rows.showTrackProvenance, { model.setShowTrackProvenance(it) }, Modifier.testTag("departureRowsTrackSource")) }
			row { SwitchRow("Position on one line", rows.combinePosition, { model.setCombinePosition(it) }, Modifier.testTag("departureRowsCombinePosition")) }
			row { SwitchRow("Car numbers", rows.showConsist, { model.setShowConsist(it) }, Modifier.testTag("departureRowsCarNumbers")) }
			row { SwitchRow("Gap after previous train", rows.showHeadway, { model.setShowHeadway(it) }, Modifier.testTag("departureRowsGap")) }
		}
		section("units", header = "Units") {
			row {
				ChipRow(Modifier.padding(horizontal = 12.dp).semantics { contentDescription = "Distance units" }) {
					Labels.distanceUnits.forEach { unit ->
						ChoiceChip(Units.shortTitle(unit), model.distanceUnit == unit, { model.setDistanceUnit(unit) }, Modifier.testTag("distanceUnits_$unit"), contentDescription = Labels.distanceTitle(unit))
					}
				}
			}
			row {
				ChipRow(Modifier.padding(horizontal = 12.dp).semantics { contentDescription = "Time format" }) {
					Labels.timeFormats.forEach { format -> ChoiceChip(Labels.timeFormatTitle(format), model.timeFormat == format, { model.setTimeFormat(format) }, Modifier.testTag("timeFormat_$format")) }
				}
			}
		}
		section("theme", header = "Theme") { row { ThemeGrid(model, wide) } }
		section("widgets", header = "Widgets") {
			val widgetSelection = model.settings.widgets.stationSelection
			row { NavigationRow("Widget station", { open(Route.StationSelectionSettings(widget = true)) }, Modifier.testTag("widgetStationSelectionSettings"), value = if (widgetSelection.followApp) "Same as app" else Labels.stationModeTitle(widgetSelection.selection.mode)) }
			row { NavigationRow("Home screen display", { open(Route.WidgetDisplay(lockScreen = false)) }, Modifier.testTag("widgetDisplaySettings")) }
			row { NavigationRow("Lock screen display", { open(Route.WidgetDisplay(lockScreen = true)) }, Modifier.testTag("widgetLockScreenSettings")) }
			row { SwitchRow("Match app filters", model.settings.widgets.matchAppFilters, { model.setWidgetMatchApp(it) }, Modifier.testTag("widgetMatchAppFilters")) }
			if (!model.settings.widgets.matchAppFilters) model.favoriteStations.forEach { station ->
				row(station.id) { NavigationRow(station.name, { open(Route.WidgetFilters(station.id)) }, Modifier.testTag("widgetFilters_${station.id}")) }
			}
			val selection = if (widgetSelection.followApp) model.settings.stationSelection else widgetSelection.selection
			if (model.favorites.isEmpty() && selection.mode == "favorite") row { RowContainer { Text("Add a favorite station or choose Closest station above.", style = TextRoles.footnote, color = palette.muted) } }
			if (model.debugBuild) row { NavigationRow("Widget previews", { open(Route.WidgetPreviews) }, Modifier.testTag("widgetPreviews")) }
		}
		section("widgetLocation", header = "Widget location") {
			val status = model.widgetLocationStatus
			row {
				SwitchRow(
					"Use location for widgets", status.enabled,
					{ if (it) actions.enableWidgetLocation() else model.setWidgetBackgroundLocation(false) },
					Modifier.testTag("widgetBackgroundLocation"),
					subtitle = status.summary,
				)
			}
			if (status.enabled && !status.backgroundAllowed) row { ActionButton("Allow background location", { actions.enableWidgetLocation() }, Modifier.padding(start = 4.dp).testTag("allowBackgroundLocation")) }
		}
		section("offline", header = "Offline") {
			row {
				NavigationRow(
					"Offline boards and trains", { open(Route.OfflineSettings) }, Modifier.testTag("offlineSettings"),
					value = if (model.savedTrips.isEmpty()) "${model.offlinePreferences.departuresPerLineDirection} per line" else "${model.savedTrips.size} saved",
				)
			}
		}
		section("transfer", header = "Move your settings") {
			row { ActionButton("Export settings", { actions.exportSettings() }, Modifier.padding(start = 4.dp).testTag("exportSettings")) }
			row { ActionButton("Import settings", { actions.importSettings() }, Modifier.padding(start = 4.dp).testTag("importSettings")) }
			model.settingsError?.let { message -> row { RowContainer { Text(message, style = TextRoles.footnote, color = palette.danger, modifier = Modifier.testTag("settingsError")) } } }
		}
		accountSection(model, account)
		section("system", header = "System") {
			row {
				NavigationRow(
					"System status", { open(Route.SystemStatus) }, Modifier.testTag("systemStatusSettings"),
					value = if (model.connected) "Online" else model.deviceNetworkStatus.state.name.lowercase().replace('_', ' ').replaceFirstChar { it.uppercase() },
				)
			}
		}
		if (model.debugBuild) section("debug", header = "Development server") {
			row { EndpointEditor(model) }
		}
		section("about", header = "About") {
			row { LinkButton("Web app", "https://juliet.nyc/subwaysForNerds/", Modifier.padding(start = 4.dp)) }
			row { LinkButton("Usage statistics", "https://juliet.nyc/subwaysForNerds/stats", Modifier.padding(start = 4.dp)) }
			row { LinkButton("A juliet.nyc project", "https://juliet.nyc", Modifier.padding(start = 4.dp)) }
			row { LinkButton("Report an issue on GitHub", "https://github.com/jefuhr/subwayForNerds/issues/new", Modifier.padding(start = 4.dp).testTag("createGithubIssue")) }
		}
	}
}

@Composable
fun LabeledValue(label: String, value: String, modifier: Modifier = Modifier) {
	Row(modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
		Text(label, style = TextRoles.subheadline, modifier = Modifier.weight(1f))
		Text(value, style = TextRoles.subheadline, color = palette.muted)
	}
}

/** Ten theme tiles: two columns on phones, five on wide windows, one at the largest text sizes. */
@Composable
private fun ThemeGrid(model: AppModel, wide: Boolean) {
	val fontScale = LocalDensity.current.fontScale
	val columns = if (fontScale >= 1.6f) 1 else if (wide) 5 else 2
	Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
		AppTheme.all.chunked(columns).forEach { rowThemes ->
			Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
				rowThemes.forEach { theme -> ThemeTile(theme, theme.id == model.settings.theme, { model.setTheme(theme.id) }, Modifier.weight(1f)) }
				repeat(columns - rowThemes.size) { androidx.compose.foundation.layout.Spacer(Modifier.weight(1f)) }
			}
		}
	}
}

@Composable
private fun ThemeTile(theme: AppTheme, isSelected: Boolean, onClick: () -> Unit, modifier: Modifier) {
	val shape = RoundedCornerShape(10.dp)
	Row(
		modifier
			.heightIn(min = 48.dp)
			.background(if (isSelected) palette.accentTint else palette.ink.copy(alpha = 0.05f), shape)
			.border(BorderStroke(if (isSelected) 1.5.dp else 0.dp, if (isSelected) palette.accent else Color.Transparent), shape)
			.clickable(role = Role.RadioButton, onClick = onClick)
			.semantics { selected = isSelected; contentDescription = "${theme.name}. ${theme.note}" }
			.testTag("theme_${theme.id}")
			.padding(8.dp),
		verticalAlignment = Alignment.CenterVertically,
		horizontalArrangement = Arrangement.spacedBy(8.dp),
	) {
		Box(Modifier.size(24.dp).background(theme.background, CircleShape).border(1.dp, palette.ink.copy(alpha = 0.25f), CircleShape), contentAlignment = Alignment.Center) {
			Box(Modifier.size(14.dp).background(theme.accent, CircleShape))
		}
		Text(theme.name, style = TextRoles.footnote.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold))
	}
}

@Composable
private fun EndpointEditor(model: AppModel) {
	var endpoint by rememberSaveable { mutableStateOf(model.endpoint) }
	var error by rememberSaveable { mutableStateOf<String?>(null) }
	Column(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
		OutlinedTextField(
			value = endpoint, onValueChange = { endpoint = it }, label = { Text("API URL") }, singleLine = true,
			keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
			colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = palette.accent, unfocusedBorderColor = palette.line),
			modifier = Modifier.fillMaxWidth().testTag("apiEndpoint"),
		)
		Row {
			TextButton(onClick = { error = runCatching { model.useEndpoint(endpoint) }.exceptionOrNull()?.message; if (error == null) endpoint = model.endpoint }) { Text("Save API address", color = palette.action) }
			androidx.compose.foundation.layout.Spacer(Modifier.weight(1f))
			TextButton(onClick = { endpoint = PRODUCTION_API_BASE; error = runCatching { model.useEndpoint(endpoint) }.exceptionOrNull()?.message }) { Text("Use production server", color = palette.action) }
		}
		error?.let { Notice(it) }
	}
}
