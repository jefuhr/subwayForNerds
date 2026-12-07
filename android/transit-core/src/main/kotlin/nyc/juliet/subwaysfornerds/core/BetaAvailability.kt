package nyc.juliet.subwaysfornerds.core

import kotlinx.serialization.json.*

/** Public beta presentation policy. The wire and portable codecs remain lossless. */
object BetaAvailability {
	private val hiddenID = Regex("^njt(?:$|[-_:|])", RegexOption.IGNORE_CASE)
	fun allows(id: String?): Boolean = id == null || !hiddenID.containsMatchIn(id)
	private val mentionsNjt = Regex("(?<![a-z0-9])(?:N[.\\s]*J[.\\s_-]*Transit|New[\\s._-]+Jersey[\\s._-]+Transit|NJT)(?![a-z0-9])", RegexOption.IGNORE_CASE)
	fun labelAllowed(value: String?): Boolean = allows(value) && (value == null || !mentionsNjt.containsMatchIn(value))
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
			transfers = value.transfers.copy(stations = value.transfers.stations.mapNotNull { (id, row) ->
				val routes = row.routes.filter(::allows)
				if (permitted(id) && (row.routes.isEmpty() || routes.isNotEmpty())) id to row.copy(routes = routes) else null
			}.toMap()))
	}
	fun selectedStation(id: String, original: Settings, projected: Settings, catalog: List<Station> = emptyList()): String {
		if (allows(id) && (!id.startsWith("combined:") || id in projected.combinedStations)) return id
		return original.combinedStations[id]?.stationIDs?.firstOrNull { allows(it) && (catalog.isEmpty() || catalog.any { station -> station.id == it }) }
			?: projected.favorites.firstOrNull { allows(it) && (catalog.isEmpty() || catalog.any { station -> station.id == it }) }
			?: catalog.firstOrNull()?.id ?: "602"
	}

	private fun containsHidden(value: JsonElement?, prose: Boolean = false): Boolean {
		fun hidden(text: String) = if (prose) !labelAllowed(text) else !allows(text)
		return when (value) {
			is JsonObject -> value.any { (key, member) -> hidden(key) || containsHidden(member, prose) }
			is JsonArray -> value.any { containsHidden(it, prose) }
			is JsonPrimitive -> value.isString && hidden(value.content)
			else -> false
		}
	}
	private fun position(value: VehiclePosition) = listOf(value.id, value.provider, value.route, value.stopId, value.stopName).all(::labelAllowed)
	private fun source(value: SourceState): SourceState? = value.takeIf { labelAllowed(it.id) }?.let {
		if (labelAllowed(it.error)) it else it.copy(error = "Feed unavailable")
	}
	private fun consist(value: Consist?): Consist? {
		if (value == null || !labelAllowed(value.source)) return null
		val cars = value.cars.filter { labelAllowed(it.number) && labelAllowed(it.type) }
		return value.copy(cars = cars).takeIf { value.cars.isEmpty() || cars.isNotEmpty() }
	}
	private fun changes(value: List<TripChange>?, removed: Set<String> = emptySet(), indices: Map<Int, Int>? = null, unknownIndexSpace: Boolean = false): List<TripChange>? =
		value?.mapNotNull { change ->
			if (!change.affectedStops.all { allows(it) && it !in removed } ||
				containsHidden(TransitJson.encodeToJsonElement(TripChange.serializer(), change), prose = true)) return@mapNotNull null
			val remapped = indices?.let { map -> change.stopIndices.mapNotNull { map[it] } } ?: change.stopIndices
			if (remapped.size != change.stopIndices.size || unknownIndexSpace && remapped.isNotEmpty()) null else change.copy(stopIndices = remapped)
		}
	private fun zoneAllowed(zone: SlowZoneEstimate, removed: Set<String>) =
		allows(zone.from) && allows(zone.to) && zone.from !in removed && zone.to !in removed
	fun departure(value: Departure): Departure? {
		if (!listOf(value.key, value.tripKey, value.feed, value.route, value.stopId, value.partId, value.location, value.area, value.destination).all(::labelAllowed)) return null
		val (retained, excluded) = value.onward.partition { allows(it.stationId) && allows(it.stopId) && labelAllowed(it.name) }
		val removed = excluded.flatMap { listOf(it.stationId, it.stopId) }.toSet()
		return value.copy(onward = retained, alerts = value.alerts.filter(::labelAllowed),
			changes = changes(value.changes, removed, unknownIndexSpace = excluded.isNotEmpty()),
			slowZone = value.slowZone?.takeIf { zoneAllowed(it, removed) }, vehiclePosition = value.vehiclePosition?.takeIf(::position), consist = consist(value.consist))
	}
	fun alert(value: ServiceAlert): ServiceAlert? = value.takeUnless {
		containsHidden(TransitJson.encodeToJsonElement(ServiceAlert.serializer(), it), prose = true)
	}
	fun board(value: Board): Board? {
		val station = station(value.station) ?: return null
		val alerts = value.alerts.mapNotNull(::alert)
		val suppressed = (value.alerts - alerts.toSet()).flatMap { listOf(it.id, it.title) }.toSet()
		return value.copy(station = station, alerts = alerts, departures = value.departures.mapNotNull(::departure).map { row ->
			row.copy(alerts = row.alerts.filter { it !in suppressed }, changes = row.changes?.filter { change -> change.alertIds.none { it in suppressed } })
		}, sources = value.sources.mapNotNull(::source), njt = null, vehiclePositions = value.vehiclePositions?.filter(::position))
	}
	fun detail(value: TripDetail): TripDetail? {
		val train = value.train
		if (!listOf(train.key, train.feed, train.route, train.tripId, train.destination).all(::labelAllowed)) return null
		val retained = train.stops.withIndex().filter { allows(it.value.id) && allows(it.value.stationId) && labelAllowed(it.value.name) }
		val indices = retained.mapIndexed { index, original -> original.index to index }.toMap().takeIf { it.size != train.stops.size }
		val removed = train.stops.filter { !allows(it.id) || !allows(it.stationId) || !labelAllowed(it.name) }.flatMap { listOfNotNull(it.id, it.stationId) }.toSet()
		val stops = retained.map { (_, stop) -> stop.copy(changes = changes(stop.changes, removed, indices)) }
		val zones = train.slowZones?.mapNotNull { zone ->
			if (!zoneAllowed(zone, removed)) null
			else if (indices == null) zone else indices[zone.toIndex]?.let { zone.copy(toIndex = it) }
		}
		return value.copy(train = train.copy(stops = stops, alerts = train.alerts.filter(::labelAllowed),
			changes = changes(train.changes, removed, indices), slowZones = zones,
			position = train.position?.takeIf { allows(it.stopId) && labelAllowed(it.name) && it.stopId !in removed },
			vehiclePosition = train.vehiclePosition?.takeIf { position(it) && it.stopId !in removed },
			consist = consist(train.consist), scheduledPattern = train.scheduledPattern?.let { pattern -> pattern.copy(stops = pattern.stops.filter { allows(it) && it !in removed }) }),
			raw = value.raw?.takeUnless { stops != train.stops || containsHidden(it, prose = true) },
			source = value.source?.takeIf { !containsHidden(it.header, prose = true) }?.let { original -> source(original.state)?.let { original.copy(state = it) } })
	}
	fun transfers(value: TransferResult): TransferResult {
		val station = value.station?.let(::station)
		val hidden = value.station != null && station == null
		return value.copy(station = station, connections = if (hidden) emptyList() else value.connections.mapNotNull(::departure),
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
		if (!carAllowed(value)) return null
		return value.copy(lifecycle = value.lifecycle.takeIf(::labelAllowed) ?: "Unknown", last = value.last?.let { observation(it, excluded) }, facts = value.facts?.filter { (key, text) -> labelAllowed(key) && labelAllowed(text) },
			aliases = value.aliases.filter(::labelAllowed), fixedSet = value.fixedSet?.takeIf(::labelAllowed),
			yard = yard(value.yard), estimatedYard = yard(value.estimatedYard), evidence = value.evidence.filter(::evidence), conflicts = value.conflicts?.filter(::labelAllowed))
	}
	fun fleet(value: FleetPage, inventoryExcluded: Set<String> = emptySet()): FleetPage {
		val excluded = inventoryExcluded + excludedCarIDs(value.rows.flatMap { it.cars })
		val rows = value.rows.mapNotNull { row ->
			val cars = row.cars.mapNotNull { car(it, excluded) }
			if (!labelAllowed(row.id) || !labelAllowed(row.kind) || cars.isEmpty()) null else row.copy(cars = cars, reporting = if (cars.size == row.cars.size) row.reporting else cars.any { it.reporting == true })
		}
		return value.copy(rows = rows, facets = value.facets.copy(equipment = value.facets.equipment.filter(::labelAllowed), route = value.facets.route.filter(::labelAllowed), yard = value.facets.yard.filter(::labelAllowed)),
			coverage = value.coverage.filter { labelAllowed(it.category) && labelAllowed(it.note) }, sources = value.sources.filter(::evidence), error = value.error?.takeIf(::labelAllowed))
	}
	fun fleet(value: FleetDetail, inventoryExcluded: Set<String> = emptySet()): FleetDetail {
		val excluded = inventoryExcluded + excludedCarIDs(value.cars)
		return value.copy(cars = value.cars.mapNotNull { car(it, excluded) }, history = value.history.mapNotNull { observation(it, excluded) }, rawHistoryCount = value.rawHistoryCount)
	}
}
