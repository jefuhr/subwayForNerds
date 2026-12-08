package nyc.juliet.subwaysfornerds.core

import java.text.Normalizer
import kotlinx.serialization.json.*

/** Public beta presentation policy. The wire and portable codecs remain lossless. */
object BetaAvailability {
	private val hiddenID = Regex("^njt(?:$|[-_:|])", RegexOption.IGNORE_CASE)
	fun allows(id: String?): Boolean = id == null || !hiddenID.containsMatchIn(id)
	// Normalize compatibility punctuation and width; recognize Unicode spacing and format
	// separators. Require operator token boundaries so unrelated words and geography survive.
	private val mentionsNjt = Regex("(?<![\\p{L}\\p{N}])(?:N[\\p{Z}\\s\\p{Cf}.\\p{Pd}_]*J[\\p{Z}\\s\\p{Cf}.\\p{Pd}_]*T(?:ransit)?|New[\\p{Z}\\s\\p{Cf}.\\p{Pd}_]+Jersey[\\p{Z}\\s\\p{Cf}.\\p{Pd}_]+Transit)(?![\\p{L}\\p{N}])", RegexOption.IGNORE_CASE)
	fun labelAllowed(value: String?): Boolean {
		if (value == null) return true
		val normalized = Normalizer.normalize(value, Normalizer.Form.NFKC)
		return allows(normalized) && !mentionsNjt.containsMatchIn(normalized)
	}
	fun station(value: Station): Station? {
		if (!allows(value.id) || !labelAllowed(value.name) || value.routes.isNotEmpty() && value.routes.none(::allows)) return null
		return value.copy(routes = value.routes.filter(::allows), municipality = value.municipality?.takeIf(::labelAllowed), parts = value.parts.mapNotNull { part ->
			part.takeIf { allows(it.id) && allows(it.stationId) && labelAllowed(it.line) && labelAllowed(it.name) && (it.routes.isEmpty() || it.routes.any(::allows)) }?.copy(routes = part.routes.filter(::allows),
				adaNotes = part.adaNotes.takeIf(::labelAllowed).orEmpty(), north = part.north.takeIf(::labelAllowed).orEmpty(), south = part.south.takeIf(::labelAllowed).orEmpty())
		})
	}
	fun catalog(value: List<Station>): List<Station> = value.mapNotNull(::station)
	fun settings(value: Settings): Settings {
		val combined = value.combinedStations.mapNotNull { (id, group) ->
			val members = group.stationIDs.filter(::allows).distinct()
			if (members.size >= 2) id to group.copy(stationIDs = members) else null
		}.toMap()
		fun permitted(id: String) = allows(id) && (!id.startsWith("combined:") || id in combined)
		fun filters(rows: Map<String, StationSettings>) = rows.mapNotNull { (id, row) ->
			val routes = row.routes.filter(::allows)
			if (permitted(id) && (row.routes.isEmpty() || routes.isNotEmpty())) id to row.copy(routes = routes) else null
		}.toMap()
		return value.copy(combinedStations = combined, favorites = value.favorites.filter(::permitted),
			hiddenRoutes = value.hiddenRoutes.filter(::allows), stations = filters(value.stations),
			widgets = value.widgets.copy(stations = filters(value.widgets.stations)),
			trainFavorites = trainFavorites(value.trainFavorites),
			transfers = value.transfers.copy(stations = value.transfers.stations.mapNotNull { (id, row) ->
				val routes = row.routes.filter(::allows)
				if (permitted(id) && (row.routes.isEmpty() || routes.isNotEmpty())) id to row.copy(routes = routes) else null
			}.toMap()))
	}
	/** A consist is an exact membership, not a smaller consist with hidden cars removed. */
	fun trainFavorites(value: TrainFavorites, inventoryExcluded: Set<String> = emptySet()): TrainFavorites = value.copy(
		cars = value.cars.filter { labelAllowed(it) && it !in inventoryExcluded },
		consists = value.consists.filter { ids -> ids.all { labelAllowed(it) && it !in inventoryExcluded } },
	)

	/** Restore only hidden memberships, never a deleted visible car or whole visible consist. */
	fun restoreTrainFavorites(visible: TrainFavorites, original: TrainFavorites): TrainFavorites {
		val allowed = trainFavorites(original)
		fun <T> restore(native: List<T>, old: List<T>, projected: List<T>): List<T> =
			(old.filter { it !in projected || it in native } + native.filter { it !in old }).distinct()
		return visible.copy(cars = restore(visible.cars, original.cars, allowed.cars).sorted(),
			consists = restore(visible.consists, original.consists, allowed.consists).sortedBy { JsonArray(it.map(::JsonPrimitive)).toString() })
	}
	fun selectedStation(id: String, original: Settings, projected: Settings, catalog: List<Station> = emptyList()): String {
		if (allows(id) && (!id.startsWith("combined:") || id in projected.combinedStations)) return id
		return original.combinedStations[id]?.stationIDs?.firstOrNull { allows(it) && (catalog.isEmpty() || catalog.any { station -> station.id == it }) }
			?: projected.favorites.firstOrNull { allows(it) && (catalog.isEmpty() || catalog.any { station -> station.id == it }) }
			?: catalog.firstOrNull()?.id ?: "602"
	}

	private fun containsHidden(value: JsonElement?, prose: Boolean = false, removed: Set<String> = emptySet()): Boolean {
		fun hidden(text: String) = text in removed || (if (prose) !labelAllowed(text) else !allows(text))
		return when (value) {
			is JsonObject -> value.any { (key, member) -> hidden(key) || containsHidden(member, prose, removed) }
			is JsonArray -> value.any { containsHidden(it, prose, removed) }
			is JsonPrimitive -> value.isString && hidden(value.content)
			else -> false
		}
	}
	private fun position(value: VehiclePosition, removed: Set<String> = emptySet()) =
		value.stopId !in removed && !containsHidden(TransitJson.encodeToJsonElement(VehiclePosition.serializer(), value), prose = true)
	private fun source(value: SourceState): SourceState? = value.takeIf { labelAllowed(it.id) }?.let {
		if (labelAllowed(it.error)) it else it.copy(error = "Feed unavailable")
	}
	fun consist(value: Consist?, feed: String, inventoryExcluded: Set<String> = emptySet()): Consist? {
		if (value == null || !labelAllowed(value.source)) return null
		val cars = value.cars.filter { labelAllowed(it.number) && labelAllowed(it.type) &&
			TrainFavoriteRules.carID(it.number, it.type, feed) !in inventoryExcluded }
		return value.copy(cars = cars, completeMembership = value.completeMembership && cars.size == value.cars.size)
			.takeIf { value.cars.isEmpty() || cars.isNotEmpty() }
	}
	private fun changes(value: List<TripChange>?, removed: Set<String> = emptySet(), indices: Map<Int, Int>? = null, unknownIndexSpace: Boolean = false, knownStopIDs: Set<String> = emptySet()): List<TripChange>? =
		value?.mapNotNull { change ->
			if (!change.affectedStops.all { allows(it) && it !in removed } ||
				containsHidden(TransitJson.encodeToJsonElement(TripChange.serializer(), change), prose = true)) return@mapNotNull null
			val remapped = indices?.let { map -> change.stopIndices.mapNotNull { map[it] } } ?: change.stopIndices
			if (remapped.size != change.stopIndices.size) return@mapNotNull null
			if (unknownIndexSpace && remapped.isNotEmpty()) {
				// The original positions are unsafe, but exact surviving identities can
				// still drive board annotations or later partial-trip reconstruction.
				if (change.affectedStops.isEmpty() || !change.affectedStops.all { it in knownStopIDs }) return@mapNotNull null
				change.copy(stopIndices = emptyList())
			} else change.copy(stopIndices = remapped)
		}
	private fun zoneAllowed(zone: SlowZoneEstimate, removed: Set<String>) =
		listOf(zone.from, zone.to, zone.segment, zone.kind, zone.since, zone.through).all(::labelAllowed) && zone.from !in removed && zone.to !in removed
	private data class StopIdentity(val stopID: String, val stationID: String?, val name: String) {
		val allowed: Boolean get() = labelAllowed(stopID) && labelAllowed(stationID) && labelAllowed(name)
	}

	/** Negative platform evidence is not negative evidence about a permitted sibling's parent.
	 * An otherwise opaque parent with no surviving child is unsafe as an annotation reference.
	 * Evidence of a surviving child (even in a different row) or a visible station protects it. */
	private fun removedStopReferences(stops: List<StopIdentity>, visibleStations: Set<String> = emptySet()): Set<String> {
		val excluded = stops.filterNot { it.allowed }
		val stopIDs = excluded.map { it.stopID }.toSet()
		val parents = stops.filter { it.allowed && it.stopID !in stopIDs }.mapNotNull { it.stationID }.toSet() + visibleStations
		return stopIDs + excluded.mapNotNull { it.stationID }.filter { !labelAllowed(it) || it !in parents }
	}
	private fun onwardAllowed(stop: OnwardStop) = StopIdentity(stop.stopId, stop.stationId, stop.name).allowed
	private fun removedOnward(rows: List<Departure>, original: Station? = null, visible: Station? = null): Set<String> {
		val parts = original?.parts.orEmpty().filterNot { part -> visible?.parts?.any { it.id == part.id } == true }
		val parents = setOfNotNull(visible?.id) + visible?.parts.orEmpty().map { it.stationId }
		return removedStopReferences(rows.flatMap { row -> row.onward.map { StopIdentity(it.stopId, it.stationId, it.name) } }, parents) +
			parts.map { it.id }
	}
	fun departure(value: Departure): Departure? = projectDeparture(value)
	fun projectDeparture(value: Departure, inventoryExcluded: Set<String> = emptySet()): Departure? =
		departure(value, removedOnward(listOf(value)), inventoryExcluded)
	private fun departureAllowed(value: Departure, knownRemoved: Set<String>): Boolean =
		listOf(value.key, value.tripKey, value.feed, value.route, value.stopId, value.partId, value.location, value.area, value.destination, value.direction).all(::labelAllowed) &&
			value.stopId !in knownRemoved && value.partId !in knownRemoved

	private fun removedBoardingPlatforms(rows: List<Departure>, removed: Set<String>, station: Station?): Set<String> {
		val permittedRows = rows.filter { departureAllowed(it, removed) }
		val permittedParts = station?.parts.orEmpty().map { it.id }.toSet()
		val permitted = permittedRows.map { it.stopId }.toSet() +
			rows.filter { it.partId in permittedParts }.map { it.stopId } +
			permittedRows.flatMap { row -> row.onward.filter(::onwardAllowed).map { it.stopId } }
		// Rejecting a row for prose or trip identity is not evidence about the platform.
		// An excluded boarding part or service can identify an opaque alias only in
		// the absence of independent positive boarding/part/onward evidence.
		val excluded = rows.filter { it.partId in removed || !labelAllowed(it.partId) ||
			!labelAllowed(it.stopId) || !labelAllowed(it.feed) || !labelAllowed(it.route) }
		return removed + excluded.map { it.stopId }.filterNot { it in permitted }
	}
	private fun departure(value: Departure, knownRemoved: Set<String>, inventoryExcluded: Set<String> = emptySet()): Departure? {
		if (!departureAllowed(value, knownRemoved)) return null
		val (retained, excluded) = value.onward.partition { onwardAllowed(it) && it.stationId !in knownRemoved && it.stopId !in knownRemoved }
		val removed = knownRemoved
		return value.copy(onward = retained, stopsAway = value.stopsAway.takeIf { excluded.isEmpty() },
			pattern = value.pattern.takeIf(::labelAllowed).orEmpty(), patternSource = value.patternSource.takeIf(::labelAllowed).orEmpty(),
			scheduledTrack = value.scheduledTrack?.takeIf(::labelAllowed), actualTrack = value.actualTrack?.takeIf(::labelAllowed),
			relationship = value.relationship?.takeIf(::labelAllowed), basis = value.basis?.takeIf(::labelAllowed), alerts = value.alerts.filter(::labelAllowed),
			changes = changes(value.changes, removed, unknownIndexSpace = excluded.isNotEmpty(),
				knownStopIDs = setOf(value.stopId) + retained.map { it.stopId }),
			slowZone = value.slowZone?.takeIf { zoneAllowed(it, removed) }, vehiclePosition = value.vehiclePosition?.takeIf { position(it, removed) }, consist = consist(value.consist, value.feed, inventoryExcluded))
	}
	fun alert(value: ServiceAlert): ServiceAlert? = alert(value, emptySet())
	private fun alert(value: ServiceAlert, removed: Set<String>): ServiceAlert? {
		if (containsHidden(TransitJson.encodeToJsonElement(ServiceAlert.serializer(), value), prose = true)) return null
		val stops = value.stops.filterNot { it in removed }
		val selectors = value.selectors.filterNot { it.stop in removed }
		val affected = value.affectedSelectors?.filterNot { it.stop in removed }
		val targetedRemoved = stops.size != value.stops.size || selectors.size != value.selectors.size || affected != value.affectedSelectors
		val rawRemoved = containsHidden(value.raw, prose = true, removed = removed)
		if ((targetedRemoved || rawRemoved) && stops.isEmpty() && selectors.isEmpty() && affected.orEmpty().isEmpty()) return null
		return value.copy(stops = stops, selectors = selectors, affectedSelectors = affected,
			raw = value.raw?.takeUnless { rawRemoved || targetedRemoved })
	}
	fun board(value: Board): Board? = board(value, emptySet())
	fun board(value: Board, inventoryExcluded: Set<String>): Board? {
		val station = station(value.station) ?: return null
		val removed = removedBoardingPlatforms(value.departures, removedOnward(value.departures, value.station, station), station)
		val alerts = value.alerts.mapNotNull { alert(it, removed) }
		val suppressedIDs = value.alerts.map { it.id }.toSet() - alerts.map { it.id }.toSet()
		val suppressedTitles = value.alerts.filter { it.id in suppressedIDs }.map { it.title }.toSet() - alerts.map { it.title }.toSet()
		return value.copy(station = station, alerts = alerts, departures = value.departures.mapNotNull { departure(it, removed, inventoryExcluded) }.map { row ->
			row.copy(alerts = row.alerts.filter { it !in suppressedTitles && it !in suppressedIDs }, changes = row.changes?.filter { change -> change.alertIds.none { it in suppressedIDs } })
		}, sources = value.sources.mapNotNull(::source), njt = null, vehiclePositions = value.vehiclePositions?.filter { position(it, removed) })
	}
	/** One index map for every snapshot-relative annotation. GTFS stop sequences are wire
	 * identities, not indexes: retain them unchanged for transfer requests. */
	fun detail(value: TripDetail): TripDetail? = detail(value, emptySet())
	fun detail(value: TripDetail, inventoryExcluded: Set<String>): TripDetail? {
		val train = value.train
		if (!listOf(train.key, train.feed, train.route, train.tripId, train.destination, train.direction).all(::labelAllowed)) return null
		val removed = removedStopReferences(train.stops.map { StopIdentity(it.id, it.stationId, it.name) })
		val retained = train.stops.withIndex().filter { (_, stop) ->
			StopIdentity(stop.id, stop.stationId, stop.name).allowed && stop.id !in removed && stop.stationId !in removed
		}
		val indices = retained.mapIndexed { index, original -> original.index to index }.toMap()
		val removedIndices = train.stops.indices.filterNot { it in indices }.toSet()
		val stops = retained.map { (_, stop) ->
			stop.copy(changes = changes(stop.changes, removed, indices),
				scheduledTrack = stop.scheduledTrack?.takeIf(::labelAllowed), actualTrack = stop.actualTrack?.takeIf(::labelAllowed),
				relationship = stop.relationship?.takeIf(::labelAllowed))
		}
		val zones = train.slowZones?.mapNotNull { zone ->
			val end = indices[zone.toIndex] ?: return@mapNotNull null
			if (!zoneAllowed(zone, removed)) return@mapNotNull null
			val endStop = train.stops[zone.toIndex]
			if (zone.to != endStop.id && zone.to != endStop.stationId) return@mapNotNull null
			val from = (zone.toIndex - 1 downTo 0).firstOrNull { i ->
				zone.from == train.stops[i].id || zone.from == train.stops[i].stationId
			}
			// A current zone can begin before the snapshot. Otherwise do not imply a
			// segment between two surviving stops when its original span was redacted.
			if (from == null && zone.current != true || removedIndices.any { it in (from ?: 0)..zone.toIndex }) return@mapNotNull null
			zone.copy(toIndex = end)
		}
		val projected = train.copy(stops = stops, alerts = train.alerts.filter(::labelAllowed),
			changes = changes(train.changes, removed, indices), slowZones = zones,
			position = train.position?.takeIf { it.stopId !in removed && !containsHidden(TransitJson.encodeToJsonElement(TrainPosition.serializer(), it), prose = true) },
			vehiclePosition = train.vehiclePosition?.takeIf { position(it, removed) },
			consist = consist(train.consist, train.feed, inventoryExcluded),
			// The shape identifies the original complete pattern. Removing a stop while
			// retaining that shape would invent a different pattern.
			scheduledPattern = train.scheduledPattern?.takeIf { pattern ->
				removedIndices.isEmpty() && pattern.stops.none { it in removed } && !containsHidden(TransitJson.encodeToJsonElement(ScheduledPattern.serializer(), pattern), prose = true)
			},
			trainId = train.trainId?.takeIf(::labelAllowed), startTime = train.startTime?.takeIf(::labelAllowed),
			serviceDate = train.serviceDate?.takeIf(::labelAllowed), relationship = train.relationship?.takeIf(::labelAllowed))
		// Opaque source data has no reliable index/identity mapping, including legacy stop
		// aliases without an operator prefix. Drop both raw disclosures on projection.
		val changed = projected != train
		return value.copy(train = projected,
			raw = value.raw?.takeUnless { changed || containsHidden(it, prose = true) },
			source = value.source?.let { original -> source(original.state)?.let { original.copy(state = it,
				header = original.header?.takeUnless { changed || containsHidden(it, prose = true) }) } })
	}
	fun transfers(value: TransferResult): TransferResult = transfers(value, emptySet())
	fun transfers(value: TransferResult, inventoryExcluded: Set<String>): TransferResult {
		val station = value.station?.let(::station)
		val hidden = value.station != null && station == null
		val removed = removedBoardingPlatforms(value.connections, removedOnward(value.connections, value.station, station), station)
		return value.copy(station = station, connections = if (hidden) emptyList() else value.connections.mapNotNull { departure(it, removed, inventoryExcluded) },
			sources = value.sources.mapNotNull(::source), message = value.message?.takeIf { !hidden && labelAllowed(it) })
	}
	fun context(value: StationContext): StationContext {
		fun permitted(row: Map<String, String>) = row.all { (key, text) -> labelAllowed(key) && labelAllowed(text) }
		return value.copy(entrances = value.entrances.filter(::permitted), equipment = value.equipment.filter(::permitted), outages = value.outages.filter(::permitted), sources = value.sources.mapNotNull(::source))
	}

	fun packSelection(value: FleetPackSelection): FleetPackSelection? {
		val equipment = value.equipment.filter(::labelAllowed); val yards = value.yards.filter(::labelAllowed)
		if (value.equipment.isNotEmpty() && equipment.isEmpty() || value.yards.isNotEmpty() && yards.isEmpty()) return null
		return value.copy(equipment = equipment, yards = yards)
	}
	fun packScopeDescription(value: FleetPackSelection): String {
		val types = value.equipment.filter(::labelAllowed)
		val yards = value.yards.filter(::labelAllowed).map { if (it == "unknown") "Unknown home yard" else it }
		return "${if (value.equipment.isEmpty()) "All car types" else types.ifEmpty { listOf("Unavailable car types") }.joinToString(", ")} · ${if (value.yards.isEmpty()) "All estimated home yards" else yards.ifEmpty { listOf("Unavailable home yards") }.joinToString(", ")} · ${value.historyDays} days of history"
	}
	private fun observation(value: FleetObservation, excluded: Set<String>): FleetObservation? {
		if (!listOf(value.route, value.tripKey, value.location).all(::labelAllowed)) return null
		val cars = value.cars.filter { labelAllowed(it) && it !in excluded }
		if (value.cars.isNotEmpty() && cars.isEmpty()) return null
		return value.copy(cars = cars, next = value.next?.takeIf { allows(it.stationId) && labelAllowed(it.name) }, consistId = value.consistId.takeIf(::labelAllowed).orEmpty())
	}
	fun carAllowed(value: FleetCar): Boolean = listOf(value.id, value.equipment, value.category, value.number).all(::labelAllowed)
	fun excludedCarIDs(cars: List<FleetCar>): Set<String> = cars.filterNot(::carAllowed).map { it.id }.toSet()
	private fun evidence(value: Evidence) = listOf(value.url, value.note, value.date).all(::labelAllowed)
	private fun yard(value: YardEvidence?) = value?.takeIf { listOf(it.name, it.url, it.note, it.date).all(::labelAllowed) }
	private fun car(value: FleetCar, excluded: Set<String>): FleetCar? {
		if (!carAllowed(value) || value.id in excluded) return null
		return value.copy(lifecycle = value.lifecycle.takeIf(::labelAllowed) ?: "Unknown", last = value.last?.let { observation(it, excluded) }, facts = value.facts?.filter { (key, text) -> labelAllowed(key) && labelAllowed(text) },
			aliases = value.aliases.filter(::labelAllowed), fixedSet = value.fixedSet?.takeIf(::labelAllowed),
			yard = yard(value.yard), estimatedYard = yard(value.estimatedYard), evidence = value.evidence.filter(::evidence), conflicts = value.conflicts?.filter(::labelAllowed))
	}
	fun fleet(value: FleetPage, inventoryExcluded: Set<String> = emptySet()): FleetPage {
		val excluded = inventoryExcluded + excludedCarIDs(value.rows.flatMap { it.cars })
		val rows = value.rows.mapNotNull { row ->
			val cars = row.cars.mapNotNull { car(it, excluded) }
			if (!labelAllowed(row.id) || row.id in excluded || !labelAllowed(row.kind) || cars.isEmpty()) null else row.copy(cars = cars, reporting = if (cars.size == row.cars.size) row.reporting else cars.any { it.reporting == true })
		}
		return value.copy(rows = rows, facets = value.facets.copy(equipment = value.facets.equipment.filter(::labelAllowed), route = value.facets.route.filter(::labelAllowed), yard = value.facets.yard.filter(::labelAllowed)),
			coverage = value.coverage.filter { labelAllowed(it.category) && labelAllowed(it.note) }, sources = value.sources.filter(::evidence), error = value.error?.takeIf(::labelAllowed))
	}
	/** A detail has a requested subject as well as historical co-members. Do not turn an
	 * excluded subject into a page about an otherwise harmless companion. */
	fun fleetSubjectAllowed(kind: String, id: String, cars: List<FleetCar>, inventoryExcluded: Set<String> = emptySet()): Boolean {
		val excluded = inventoryExcluded + excludedCarIDs(cars)
		if (!labelAllowed(id) || id in excluded) return false
		// Missing metadata is not proof about a car subject. For a known consist,
		// however, an entirely excluded membership is not a visible consist.
		return kind in listOf("car", "cars") || cars.isEmpty() || cars.any { it.id !in excluded && carAllowed(it) }
	}
	fun fleet(value: FleetDetail, inventoryExcluded: Set<String> = emptySet()): FleetDetail {
		val excluded = inventoryExcluded + excludedCarIDs(value.cars)
		val cars = value.cars.mapNotNull { car(it, excluded) }
		return value.copy(cars = cars, history = value.history.mapNotNull { observation(it, excluded) }, rawHistoryCount = value.rawHistoryCount,
			completeMembership = value.completeMembership && cars.size == value.cars.size)
	}
}
