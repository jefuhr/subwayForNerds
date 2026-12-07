package nyc.juliet.subwaysfornerds.core

import kotlinx.serialization.Serializable

/** The wire baseline is never projected; nativeBaseline is device-local accepted intent. */
@Serializable data class AccountSyncBaseline(val userID: String, val revision: Long, val settings: Settings, val nativeBaseline: Settings? = null)
data class AccountSyncPreview(val settings: Settings, val conflicts: List<SettingsConflict>, val expectedRevision: Long, val requiresInitialChoice: Boolean, val needsUpload: Boolean,
	val outgoingSettings: Settings = settings, val base: Settings = settings, val remoteNative: Settings = settings)
data class SettingsConflictDraft(val base: Settings, val local: Settings, val remote: SettingsRevision)
class SyncDraftChangedException : IllegalStateException("Settings changed while choosing conflicts. Review the current changes before syncing.")

/** Produces decisions only; callers own atomic device storage and conditional account writes. */
object AccountSync {
	fun preview(userID: String, local: Settings, baseline: AccountSyncBaseline?, remote: SettingsRevision, choices: Map<String, String> = emptyMap()): AccountSyncPreview {
		if (remote.revision < 0) throw IllegalArgumentException("Invalid account revision")
		val device = BetaAvailability.settings(NerdsCodec.validate(local))
		val server = remote.settings?.let(NerdsCodec::validate)
		val prior = baseline?.takeIf { it.userID == userID }
		if (prior != null && prior.revision > remote.revision) throw IllegalStateException("Account revision moved backwards. Reload before syncing.")
		val base = prior?.let { it.nativeBaseline?.let(BetaAvailability::settings) ?: overlay(it.settings, device, it.settings) } ?: device
		val projected = server?.let { if (prior == null) BetaAvailability.settings(it) else overlay(it, base, prior.settings) } ?: device
		if (prior == null && server != null && device != projected) return AccountSyncPreview(device, emptyList(), remote.revision, true, false, server, base, projected)
		val merged = if (prior != null && server != null) SettingsMerge.merge(base, device, projected, choices) else SettingsMergeResult(device, emptyList())
		val outgoing = if (server == null) merged.settings else if (merged.settings == projected) server else forAccount(merged.settings, server)
		return AccountSyncPreview(merged.settings, merged.conflicts, remote.revision, false, merged.conflicts.isEmpty() && outgoing != server, outgoing, base, projected)
	}
	fun acceptedProjection(wire: Settings, desired: Settings): Settings = overlay(wire, desired, null)
	private fun overlay(wire: Settings, native: Settings, previous: Settings?): Settings {
		val projected = BetaAvailability.settings(wire)
		fun permitted(id: String) = BetaAvailability.allows(id) && (!id.startsWith("combined:") || id in projected.combinedStations)
		fun hiddenOnly(routes: List<String>?) = !routes.isNullOrEmpty() && routes.none(BetaAvailability::allows)
		fun rows(source: Map<String, StationSettings>, desired: Map<String, StationSettings>, old: Map<String, StationSettings>?, visible: Map<String, StationSettings>): Map<String, StationSettings> =
			visible + desired.mapNotNull { (id, row) ->
				val remote = source[id]
				if (permitted(id) && row.routes.isEmpty() && remote != null && hiddenOnly(remote.routes) && (old == null || hiddenOnly(old[id]?.routes))) id to remote.copy(routes = emptyList()) else null
			}
		return projected.copy(stations = rows(wire.stations, native.stations, previous?.stations, projected.stations),
			widgets = projected.widgets.copy(stations = rows(wire.widgets.stations, native.widgets.stations, previous?.widgets?.stations, projected.widgets.stations)),
			transfers = projected.transfers.copy(stations = projected.transfers.stations + native.transfers.stations.mapNotNull { (id, row) ->
				val remote = wire.transfers.stations[id]
				if (permitted(id) && row.routes.isEmpty() && remote != null && hiddenOnly(remote.routes) && (previous == null || hiddenOnly(previous.transfers.stations[id]?.routes))) id to remote.copy(routes = emptyList()) else null
			}))
	}
	private fun forAccount(native: Settings, web: Settings): Settings {
		val projected = BetaAvailability.settings(web)
		fun restore(visible: List<String>, original: List<String>, allowed: List<String>): List<String> {
			val hidden = original.toSet() - allowed.toSet()
			return original.filter { it in hidden || it in visible } + visible.filter { it !in original }
		}
		val groups = native.combinedStations.toMutableMap()
		for ((id, group) in web.combinedStations) {
			val visible = projected.combinedStations[id]
			if (visible == null) groups[id] = group
			else groups[id]?.let { groups[id] = it.copy(stationIDs = restore(it.stationIDs, group.stationIDs, visible.stationIDs)) }
		}
		fun rows(visible: Map<String, StationSettings>, original: Map<String, StationSettings>, allowed: Map<String, StationSettings>): Map<String, StationSettings> {
			val restored = visible.toMutableMap()
			for ((id, row) in original) {
				val current = visible[id]
				if (current != null) restored[id] = current.copy(routes = restore(current.routes, row.routes, allowed[id]?.routes.orEmpty()))
				else if (id !in allowed) restored[id] = row
				else row.routes.filterNot(BetaAvailability::allows).takeIf { it.isNotEmpty() }?.let { restored[id] = row.copy(routes = it) }
			}
			return restored
		}
		val transfers = native.transfers.stations.toMutableMap()
		for ((id, row) in web.transfers.stations) {
			val current = transfers[id]
			if (current != null) transfers[id] = current.copy(routes = restore(current.routes, row.routes, projected.transfers.stations[id]?.routes.orEmpty()))
			else if (id !in projected.transfers.stations) transfers[id] = row
			else row.routes.filterNot(BetaAvailability::allows).takeIf { it.isNotEmpty() }?.let { transfers[id] = row.copy(routes = it) }
		}
		return native.copy(favorites = restore(native.favorites, web.favorites, projected.favorites),
			trainFavorites = BetaAvailability.restoreTrainFavorites(native.trainFavorites, web.trainFavorites),
			hiddenRoutes = restore(native.hiddenRoutes, web.hiddenRoutes, projected.hiddenRoutes),
			combinedStations = groups, stations = rows(native.stations, web.stations, projected.stations),
			widgets = native.widgets.copy(stations = rows(native.widgets.stations, web.widgets.stations, projected.widgets.stations)),
			transfers = native.transfers.copy(stations = transfers))
	}
	fun resolve(draft: SettingsConflictDraft, currentLocal: Settings, currentRemote: SettingsRevision, choices: Map<String, String>): SettingsMergeResult {
		if (NerdsCodec.validate(draft.local) != NerdsCodec.validate(currentLocal) || draft.remote.revision != currentRemote.revision || draft.remote.settings?.let(NerdsCodec::validate) != currentRemote.settings?.let(NerdsCodec::validate)) throw SyncDraftChangedException()
		return SettingsMerge.merge(draft.base, currentLocal, currentRemote.settings ?: throw SyncDraftChangedException(), choices)
	}
	fun rebase(sent: Settings, currentLocal: Settings, accepted: SettingsRevision): SettingsMergeResult = SettingsMerge.merge(sent, currentLocal, accepted.settings ?: throw IllegalArgumentException("Accepted account settings are missing"))
}
