import Foundation

/// Native public-beta presentation boundary. Wire models and portable file
/// decoding deliberately continue to represent every supported system.
public enum BetaAvailability {
	public static func allows(_ id: String?) -> Bool {
		guard let id else { return true }
		let key = id.lowercased()
		return key != "njt" && !key.hasPrefix("njt-") && !key.hasPrefix("njt:")
	}

	public static func station(_ value: Station) -> Station? {
		guard allows(value.id), value.routes.isEmpty || value.routes.contains(where: { allows($0) }) else { return nil }
		var result = value
		result.routes = value.routes.filter { allows($0) }
		result.parts = value.parts.compactMap { part in
			guard allows(part.id), allows(part.stationId), part.routes.isEmpty || part.routes.contains(where: { allows($0) }) else { return nil }
			var part = part; part.routes = part.routes.filter { allows($0) }; return part
		}
		return result
	}

	public static func settings(_ value: PortableSettings) -> PortableSettings {
		var result = value
		result.combinedStations = value.combinedStations.compactMapValues { group in
			var group = group; var seen = Set<String>()
			group.stationIDs = group.stationIDs.filter { allows($0) && seen.insert($0).inserted }
			return group.stationIDs.count >= 2 ? group : nil
		}
		func permitted(_ key: String) -> Bool { allows(key) && (!key.hasPrefix("combined:") || result.combinedStations[key] != nil) }
		result.favorites = value.favorites.filter(permitted)
		result.hiddenRoutes = value.hiddenRoutes.filter { allows($0) }
		// Empty routes in a native override mean all available routes. A
		// nonempty remote list that projects to empty means *none* of its
		// routes are available; carrying direction/view over would revive
		// an unrelated native filter (including after deletion/import).
		func filters(_ input: [String: StationPreference]) -> [String: StationPreference] {
			input.filter { permitted($0.key) }.compactMapValues { original in
				var row = original; row.routes = original.routes.filter { allows($0) }
				return original.routes.isEmpty || !row.routes.isEmpty ? row : nil
			}
		}
		result.stations = filters(value.stations)
		result.widgets.stations = filters(value.widgets.stations)
		result.transfers.stations = value.transfers.stations.filter { permitted($0.key) }.compactMapValues { original in
			var row = original; row.routes = original.routes.filter { allows($0) }
			return original.routes.isEmpty || !row.routes.isEmpty ? row : nil
		}
		return result
	}

	public static func selectedStation(_ id: String, original: PortableSettings, projected: PortableSettings, catalog: [Station]) -> String {
		if allows(id), !id.hasPrefix("combined:") || projected.combinedStations[id] != nil { return id }
		return original.combinedStations[id]?.stationIDs.first(where: { member in catalog.contains { $0.id == member } })
			?? projected.favorites.first(where: { favorite in catalog.contains { $0.id == favorite } })
			?? catalog.first?.id ?? "602"
	}

	/// Reattach the account's hidden-only state before publication. Without this
	/// step the projected native settings would look like explicit deletions.
	public static func forAccount(_ native: PortableSettings, preserving web: PortableSettings) -> PortableSettings {
		var result = native
		let projectedWeb = settings(web)
		func restoreMembership(_ visible: [String], _ original: [String], _ projected: [String]) -> [String] {
			let hidden = Set(original).subtracting(projected)
			return original.filter { hidden.contains($0) || visible.contains($0) } + visible.filter { !original.contains($0) }
		}
		result.favorites = restoreMembership(native.favorites, web.favorites, projectedWeb.favorites)
		result.hiddenRoutes = restoreMembership(native.hiddenRoutes, web.hiddenRoutes, projectedWeb.hiddenRoutes)
		for (id, group) in web.combinedStations {
			if projectedWeb.combinedStations[id] == nil { result.combinedStations[id] = group }
			else if var current = result.combinedStations[id] {
				current.stationIDs = restoreMembership(current.stationIDs, group.stationIDs, projectedWeb.combinedStations[id]!.stationIDs)
				result.combinedStations[id] = current
			}
		}
		func restoreFilters(_ visible: [String: StationPreference], _ original: [String: StationPreference], _ projected: [String: StationPreference]) -> [String: StationPreference] {
			var output = visible
			for (id, value) in original {
				if var current = visible[id] {
					current.routes = restoreMembership(current.routes, value.routes, projected[id]?.routes ?? []); output[id] = current
				} else if projected[id] == nil { output[id] = value }
				else {
					// An import or a native reset may remove the entire visible
					// override. Retain only the web-only route membership, with
					// its original direction/view, rather than deleting it.
					var hidden = value
					hidden.routes = value.routes.filter { !allows($0) }
					if !hidden.routes.isEmpty { output[id] = hidden }
				}
			}
			return output
		}
		result.stations = restoreFilters(native.stations, web.stations, projectedWeb.stations)
		result.widgets.stations = restoreFilters(native.widgets.stations, web.widgets.stations, projectedWeb.widgets.stations)
		for (id, value) in web.transfers.stations {
			if var current = native.transfers.stations[id] {
				current.routes = restoreMembership(current.routes, value.routes, projectedWeb.transfers.stations[id]?.routes ?? []); result.transfers.stations[id] = current
			} else if projectedWeb.transfers.stations[id] == nil { result.transfers.stations[id] = value }
			else {
				var hidden = value
				hidden.routes = value.routes.filter { !allows($0) }
				if !hidden.routes.isEmpty { result.transfers.stations[id] = hidden }
			}
		}
		return result
	}

	public static func widgetState(_ value: WidgetSharedState) -> WidgetSharedState {
		var settings = PortableSettings()
		settings.favorites = value.favorites; settings.stations = value.appFilters; settings.widgets = value.widgets
		settings.combinedStations = value.combinedStations; settings.hiddenRoutes = value.hiddenRoutes
		let projected = self.settings(settings)
		var result = value
		result.favorites = projected.favorites; result.appFilters = projected.stations; result.widgets = projected.widgets
		result.combinedStations = projected.combinedStations; result.hiddenRoutes = projected.hiddenRoutes
		result.stations = value.stations.compactMap(station)
		return result
	}

	private static func position(_ value: VehiclePosition) -> Bool {
		allows(value.id) && allows(value.provider) && allows(value.route) && allows(value.stopId)
	}
	private static func changes(_ value: [TripChange]?, removedStops: Set<String> = [], indexMap: [Int: Int]? = nil, unknownIndexSpace: Bool = false) -> [TripChange]? {
		value?.compactMap { change in
			guard change.affectedStops.allSatisfy({ allows($0) && !removedStops.contains($0) }),
				change.evidence.allSatisfy({ allows($0.source) }),
				!mentionsNJT(change.label), change.description.map({ !mentionsNJT($0) }) != false else { return nil }
			var projected = change
			if let indexMap {
				let indices = change.stopIndices.compactMap { indexMap[$0] }
				guard indices.count == change.stopIndices.count else { return nil }
				projected.stopIndices = indices
			} else if unknownIndexSpace, !change.stopIndices.isEmpty {
				// Board summaries have full-trip indices, not indices into
				// their truncated onward list. Do not invent a new mapping.
				return nil
			}
			return projected
		}
	}
	private static func zoneAllowed(_ value: SlowZone, removedStops: Set<String>) -> Bool {
		allows(value.from) && allows(value.to) && !removedStops.contains(value.from) && !removedStops.contains(value.to)
	}
	public static func departure(_ value: Departure) -> Departure? {
		guard allows(value.key), allows(value.tripKey), allows(value.feed), allows(value.route), allows(value.stopId), allows(value.partId) else { return nil }
		var result = value
		result.onward = value.onward.filter { allows($0.stationId) && allows($0.stopId) }
		let excluded = value.onward.filter { !allows($0.stationId) || !allows($0.stopId) }
		let removed = Set(excluded.flatMap { [$0.stationId, $0.stopId] })
		result.alerts = value.alerts.filter { allows($0) && !mentionsNJT($0) }
		result.changes = changes(value.changes, removedStops: removed, unknownIndexSpace: !excluded.isEmpty)
		if let zone = value.slowZone, !zoneAllowed(zone, removedStops: removed) { result.slowZone = nil }
		if let vehicle = value.vehiclePosition, !position(vehicle) { result.vehiclePosition = nil }
		return result
	}
	private static func containsHidden(_ value: JSONValue?) -> Bool {
		switch value {
		case .string(let value): return !allows(value)
		case .array(let values): return values.contains { containsHidden($0) }
		case .object(let values): return values.contains { !allows($0.key) || containsHidden($0.value) }
		default: return false
		}
	}
	private static func containsExcludedAlertText(_ value: JSONValue) -> Bool {
		switch value {
		case .string(let text): return !allows(text) || mentionsNJT(text)
		case .array(let values): return values.contains(where: containsExcludedAlertText)
		case .object(let values): return values.contains { !allows($0.key) || mentionsNJT($0.key) || containsExcludedAlertText($0.value) }
		default: return false
		}
	}
	public static func alert(_ value: ServiceAlert) -> ServiceAlert? {
		// The source disclosure renders the entire Codable alert, not just
		// its title/description. Inspect that same complete shape (including
		// nested translations, selectors, labels and dynamic keys) so new
		// string fields cannot bypass the availability check.
		guard let encoded = try? JSONEncoder().encode(value),
			let disclosure = try? JSONDecoder().decode(JSONValue.self, from: encoded),
			!containsExcludedAlertText(disclosure) else { return nil }
		return value
	}
	private static func mentionsNJT(_ text: String) -> Bool {
		// Match provider identities and domains in prose, including common
		// punctuation/spacing and underscore-delimited feed identifiers.
		text.range(of: #"(?<![a-z0-9])(?:N[.\s]*J[.\s_-]*Transit|New[\s._-]+Jersey[\s._-]+Transit|NJT)(?![a-z0-9])"#, options: [.regularExpression, .caseInsensitive]) != nil
	}
	public static func board(_ value: Board) -> Board? {
		guard let station = station(value.station) else { return nil }
		var result = value; result.station = station
		var suppressedReferences = Set<String>()
		result.alerts = value.alerts.compactMap { original in
			guard let allowed = alert(original) else {
				suppressedReferences.insert(original.id); suppressedReferences.insert(original.title)
				return nil
			}
			return allowed
		}
		result.departures = value.departures.compactMap(departure).map { original in
			var row = original
			row.alerts = row.alerts.filter { !suppressedReferences.contains($0) }
			row.changes = row.changes?.filter { $0.alertIds.allSatisfy { !suppressedReferences.contains($0) } }
			return row
		}
		result.sources = value.sources.filter { allows($0.id) }
		result.njt = nil; result.vehiclePositions = value.vehiclePositions?.filter(position)
		return result
	}
	public static func detail(_ value: TripDetail) -> TripDetail? {
		let train = value.train
		guard allows(train.key), allows(train.feed), allows(train.route), allows(train.tripId) else { return nil }
		var result = value
		var indexMap: [Int: Int] = [:]
		var removedStops = Set<String>()
		for (index, stop) in train.stops.enumerated() {
			if allows(stop.id), allows(stop.stationId) { indexMap[index] = indexMap.count }
			else { removedStops.insert(stop.id); if let id = stop.stationId { removedStops.insert(id) } }
		}
		let mapping = indexMap.count == train.stops.count ? nil : indexMap
		result.train.stops = train.stops.enumerated().compactMap { index, original in
			guard indexMap[index] != nil else { return nil }
			var stop = original
			stop.changes = changes(stop.changes, removedStops: removedStops, indexMap: mapping)
			return stop
		}
		result.train.alerts = train.alerts.filter { allows($0) && !mentionsNJT($0) }
		result.train.changes = changes(train.changes, removedStops: removedStops, indexMap: mapping)
		result.train.slowZones = train.slowZones?.compactMap { zone in
			guard zoneAllowed(zone.zone, removedStops: removedStops) else { return nil }
			guard let mapping else { return zone }
			guard let end = mapping[zone.toIndex] else { return nil }
			var projected = zone; projected.toIndex = end; return projected
		}
		if let position = train.position, !allows(position.stopId) || position.stopId.map(removedStops.contains) == true { result.train.position = nil }
		if let vehicle = train.vehiclePosition, !position(vehicle) || vehicle.stopId.map(removedStops.contains) == true { result.train.vehiclePosition = nil }
		if let pattern = train.scheduledPattern { result.train.scheduledPattern?.stops = pattern.stops.filter { allows($0) && !removedStops.contains($0) } }
		if result.train.stops != train.stops || containsHidden(value.raw) { result.raw = nil }
		if let source = value.source, !allows(source.state.id) || containsHidden(source.header) { result.source = nil }
		return result
	}
	public static func trip(_ value: CachedTrip) -> CachedTrip? {
		guard allows(value.tripKey), allows(value.boardingStationID) else { return nil }
		var result = value
		if let original = value.detail { guard let permitted = detail(original) else { return nil }; result.detail = permitted }
		if let original = value.departure { guard let permitted = departure(original) else { return nil }; result.departure = permitted }
		return result
	}
	public static func transfers(_ value: TransferResult) -> TransferResult {
		var result = value; result.station = value.station.flatMap(station)
		result.connections = value.connections.compactMap(departure); result.sources = value.sources.filter { allows($0.id) }
		if value.station != nil && result.station == nil { result.connections = []; result.message = nil }
		return result
	}

	public static func context(_ value: StationContext) -> StationContext {
		var result = value
		func permitted(_ row: [String: String]) -> Bool { row.values.allSatisfy { allows($0) } }
		result.entrances = value.entrances.filter(permitted)
		result.equipment = value.equipment.filter(permitted)
		result.outages = value.outages.filter(permitted)
		result.sources = value.sources.filter { allows($0.id) }
		return result
	}
	private static func fleetLabelAllowed(_ value: String) -> Bool {
		allows(value) && !mentionsNJT(value)
	}
	/// A missing array is "all"; an explicit selection that loses every
	/// value must be reselected rather than silently broadening its scope.
	public static func packSelection(_ value: FleetPackSelection) -> FleetPackSelection? {
		var result = value
		result.equipment = value.equipment.filter(fleetLabelAllowed)
		result.yards = value.yards.filter(fleetLabelAllowed)
		guard value.equipment.isEmpty || !result.equipment.isEmpty,
			value.yards.isEmpty || !result.yards.isEmpty else { return nil }
		return result
	}
	public static func packScopeDescription(_ value: FleetPackSelection) -> String {
		let equipment = value.equipment.filter(fleetLabelAllowed)
		let yards = value.yards.filter(fleetLabelAllowed)
		let types = value.equipment.isEmpty ? "All car types" : equipment.isEmpty ? "Unavailable car types" : equipment.joined(separator: ", ")
		let homeYards = value.yards.isEmpty ? "All estimated home yards" : yards.isEmpty ? "Unavailable home yards" : yards.map { $0 == "unknown" ? "Unknown home yard" : $0 }.joined(separator: ", ")
		return "\(types) · \(homeYards) · \(value.historyDays) days of history"
	}
	private static func observation(_ value: FleetObservation, excludedIDs: Set<String>) -> FleetObservation? {
		guard allows(value.route), allows(value.tripKey) else { return nil }
		var result = value
		if let next = value.next, !allows(next.stationId) { result.next = nil }
		result.cars = value.cars.filter { allows($0) && !excludedIDs.contains($0) }
		guard value.cars.isEmpty || !result.cars.isEmpty else { return nil }
		if !fleetLabelAllowed(value.consistId) { result.consistId = "" }
		return result
	}
	private static func carAllowed(_ value: FleetCar) -> Bool {
		fleetLabelAllowed(value.id) && fleetLabelAllowed(value.equipment) && fleetLabelAllowed(value.category) && fleetLabelAllowed(value.number)
	}
	public static func excludedCarIDs(_ cars: [FleetCar]) -> Set<String> {
		Set(cars.filter { !carAllowed($0) }.map(\.id))
	}
	private static func car(_ value: FleetCar, excludedIDs: Set<String>) -> FleetCar? {
		guard carAllowed(value) else { return nil }
		var result = value
		result.last = value.last.flatMap { observation($0, excludedIDs: excludedIDs) }
		result.facts = value.facts?.filter { fleetLabelAllowed($0.key) && fleetLabelAllowed($0.value) }
		result.aliases = value.aliases.filter(fleetLabelAllowed)
		if let fixedSet = value.fixedSet, !fleetLabelAllowed(fixedSet) { result.fixedSet = nil }
		if let yard = value.yard, !fleetLabelAllowed(yard.name) { result.yard = nil }
		if let yard = value.estimatedYard, !fleetLabelAllowed(yard.name) { result.estimatedYard = nil }
		return result
	}
	public static func fleet(_ value: FleetPage, inventoryExcludedIDs: Set<String> = []) -> FleetPage {
		var result = value
		let excludedIDs = inventoryExcludedIDs.union(excludedCarIDs(value.rows.flatMap(\.cars)))
		result.rows = value.rows.compactMap { original in
			guard allows(original.id), fleetLabelAllowed(original.kind) else { return nil }
			var row = original; row.cars = original.cars.compactMap { car($0, excludedIDs: excludedIDs) }
			guard !row.cars.isEmpty else { return nil }
			if row.cars.count != original.cars.count { row.reporting = row.cars.contains { $0.reporting == true } }
			return row
		}
		result.facets.route = value.facets.route.filter { allows($0) }
		result.facets.equipment = value.facets.equipment.filter(fleetLabelAllowed)
		result.facets.yard = value.facets.yard.filter(fleetLabelAllowed)
		result.coverage = value.coverage.filter { fleetLabelAllowed($0.category) }
		return result
	}
	public static func fleet(_ value: FleetDetail, inventoryExcludedIDs: Set<String> = []) -> FleetDetail {
		let excludedIDs = inventoryExcludedIDs.union(excludedCarIDs(value.cars))
		var result = value
		result.cars = value.cars.compactMap { car($0, excludedIDs: excludedIDs) }
		result.history = value.history.compactMap { observation($0, excludedIDs: excludedIDs) }
		return result
	}
}
