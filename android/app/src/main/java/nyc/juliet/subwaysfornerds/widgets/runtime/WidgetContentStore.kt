package nyc.juliet.subwaysfornerds.widgets.runtime

import java.io.File
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import nyc.juliet.subwaysfornerds.core.*
import nyc.juliet.subwaysfornerds.data.AtomicStorage
import nyc.juliet.subwaysfornerds.data.OfflinePlanner
import nyc.juliet.subwaysfornerds.data.ActiveRideRecord
import nyc.juliet.subwaysfornerds.data.CachedTrip

@Serializable internal data class SavedWidgetMember(val station: Station, val board: Board?, val cached: Boolean, val savedAt: Double? = null, val error: String? = null) {
	fun member() = MemberBoardSnapshot(station, board, cached, savedAt, error)
}
@Serializable internal data class WidgetContent(
	val version: Int = 1, val endpoint: String, val stationID: String?, val board: Board? = null,
	val members: List<SavedWidgetMember> = emptyList(), val definition: CombinedStation? = null,
	val rideKey: String? = null, val rideStartedAt: Double? = null, val rideID: String? = null, val cached: Boolean = true,
	val notice: String? = null, val message: String? = null, val refreshedAt: Double,
)

internal data class WidgetPublicationState(val endpoint: String, val stationID: String?, val definition: CombinedStation?, val activeRide: ActiveRideRecord?)

/** The same eligibility drives reading, refresh and the final activation guard. */
internal fun supportedWidgetRide(settings: Settings, active: ActiveRideRecord?, trip: CachedTrip?): ActiveRideRecord? =
	active?.takeIf { BetaAvailability.allows(it.key) && BetaAvailability.allows(it.boardingStationID) && settings.offline.widgetsFollowActiveRide && !it.key.startsWith("path|") && trip?.key == it.key && trip.train?.key == it.key }

internal fun acceptsWidgetContent(value: WidgetContent, latest: WidgetPublicationState): Boolean {
	if (value.endpoint != latest.endpoint) return false
	if (value.rideKey != null) return latest.activeRide?.let { it.key == value.rideKey && it.id == value.rideID } == true
	return latest.activeRide == null && value.stationID == latest.stationID && value.definition == latest.definition
}

/** Only final local activation is serialized; no network work runs while this lock is held. */
internal class WidgetContentStore(directory: File, private val betaAvailability: Boolean = false) {
	private val storage = AtomicStorage(directory)
	fun read(): WidgetContent? = storage.locked { readLocked() }
	fun activate(next: WidgetContent, guard: (WidgetContent?) -> Boolean = { true }): Boolean = storage.locked {
		val current = readLocked()
		val projected = project(next) ?: return@locked false
		if (!guard(current)) return@locked false
		// Re-read and source-merge inside the same activation lock. A slow response
		// may finish after the foreground has already published a newer report.
		val merged = merge(projected, current)
		storage.write("content.json", TransitJson.encodeToString(merged).toByteArray())
		true
	}
	private fun merge(next: WidgetContent, current: WidgetContent?): WidgetContent {
		if (current == null || next.endpoint != current.endpoint || next.stationID != current.stationID || next.definition != current.definition || next.rideID != current.rideID) return next
		fun mergeBoard(incoming: Board?, stored: Board?): Board? = if (incoming == null) stored else OfflinePlanner.mergeBoard(incoming, stored).board
		val members = next.members.map { incoming ->
			val stored = current.members.firstOrNull { it.station.id == incoming.station.id }
			incoming.copy(board = mergeBoard(incoming.board, stored?.board), savedAt = listOfNotNull(incoming.savedAt, stored?.savedAt).maxOrNull())
		}
		return next.copy(board = mergeBoard(next.board, current.board), members = members, refreshedAt = maxOf(next.refreshedAt, current.refreshedAt))
	}
	private fun readLocked(): WidgetContent? = storage.read("content.json")?.let {
		val value = TransitJson.decodeFromString<WidgetContent>(it.decodeToString()).also { record -> require(record.version == 1) }
		val projected = project(value)
		if (projected == null) storage.delete("content.json")
		else if (projected != value) storage.write("content.json", TransitJson.encodeToString(projected).toByteArray())
		projected
	}
	private fun project(value: WidgetContent): WidgetContent? {
		if (!betaAvailability) return value
		if (!BetaAvailability.allows(value.stationID) || !BetaAvailability.allows(value.rideKey)) return null
		val board = value.board?.let { BetaAvailability.board(it) ?: return null }
		val definition = value.definition?.let { group ->
			val ids = group.stationIDs.filter(BetaAvailability::allows).distinct()
			if (ids.size < 2) return null
			group.copy(stationIDs = ids)
		}
		val members = value.members.mapNotNull { member ->
			val station = BetaAvailability.station(member.station) ?: return@mapNotNull null
			member.copy(station = station, board = member.board?.let(BetaAvailability::board), error = member.error?.takeIf(BetaAvailability::labelAllowed))
		}
		return value.copy(board = board, members = members, definition = definition, notice = value.notice?.takeIf(BetaAvailability::labelAllowed), message = value.message?.takeIf(BetaAvailability::labelAllowed))
	}
}
