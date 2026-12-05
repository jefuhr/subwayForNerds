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
		func filters(_ input: [String: StationPreference]) -> [String: StationPreference] {
			input.filter { permitted($0.key) }.mapValues { var row = $0; row.routes = row.routes.filter { allows($0) }; return row }
		}
		result.stations = filters(value.stations)
		result.widgets.stations = filters(value.widgets.stations)
		result.transfers.stations = value.transfers.stations.filter { permitted($0.key) }.mapValues { var row = $0; row.routes = row.routes.filter { allows($0) }; return row }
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
				if let prior = projected[id], var current = visible[id] {
					current.routes = restoreMembership(current.routes, value.routes, prior.routes); output[id] = current
				} else if projected[id] == nil { output[id] = value }
			}
			return output
		}
		result.stations = restoreFilters(native.stations, web.stations, projectedWeb.stations)
		result.widgets.stations = restoreFilters(native.widgets.stations, web.widgets.stations, projectedWeb.widgets.stations)
		for (id, value) in web.transfers.stations {
			if let prior = projectedWeb.transfers.stations[id], var current = native.transfers.stations[id] {
				current.routes = restoreMembership(current.routes, value.routes, prior.routes); result.transfers.stations[id] = current
			} else if projectedWeb.transfers.stations[id] == nil { result.transfers.stations[id] = value }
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
	private static func changes(_ value: [TripChange]?) -> [TripChange]? {
		value?.filter { change in
			change.affectedStops.allSatisfy { allows($0) } && change.evidence.allSatisfy { allows($0.source) }
		}
	}
	public static func departure(_ value: Departure) -> Departure? {
		guard allows(value.key), allows(value.tripKey), allows(value.feed), allows(value.route), allows(value.stopId), allows(value.partId) else { return nil }
		var result = value
		result.onward = value.onward.filter { allows($0.stationId) && allows($0.stopId) }
		result.alerts = value.alerts.filter { allows($0) }
		result.changes = changes(value.changes)
		if let vehicle = value.vehiclePosition, !position(vehicle) { result.vehiclePosition = nil }
		return result
	}
	private static func selector(_ value: AlertSelector) -> Bool {
		allows(value.route) && allows(value.stop) && allows(value.trip)
	}
	private static func containsHidden(_ value: JSONValue?) -> Bool {
		switch value {
		case .string(let value): return !allows(value)
		case .array(let values): return values.contains { containsHidden($0) }
		case .object(let values): return values.contains { !allows($0.key) || containsHidden($0.value) }
		default: return false
		}
	}
	public static func alert(_ value: ServiceAlert) -> ServiceAlert? {
		guard allows(value.id),
			value.routes.isEmpty || value.routes.contains(where: { allows($0) }),
			value.stops.isEmpty || value.stops.contains(where: { allows($0) }),
			value.selectors.isEmpty || value.selectors.contains(where: selector),
			value.affectedSelectors?.isEmpty != false || value.affectedSelectors?.contains(where: selector) == true else { return nil }
		var result = value
		result.routes = value.routes.filter { allows($0) }; result.stops = value.stops.filter { allows($0) }
		result.selectors = value.selectors.filter(selector); result.affectedSelectors = value.affectedSelectors?.filter(selector)
		if containsHidden(value.raw) || result.routes != value.routes || result.stops != value.stops || result.selectors != value.selectors || result.affectedSelectors != value.affectedSelectors { result.raw = nil }
		return result
	}
	public static func board(_ value: Board) -> Board? {
		guard let station = station(value.station) else { return nil }
		var result = value; result.station = station
		result.departures = value.departures.compactMap(departure)
		result.sources = value.sources.filter { allows($0.id) }
		result.alerts = value.alerts.compactMap(alert)
		result.njt = nil; result.vehiclePositions = value.vehiclePositions?.filter(position)
		return result
	}
	public static func detail(_ value: TripDetail) -> TripDetail? {
		let train = value.train
		guard allows(train.key), allows(train.feed), allows(train.route), allows(train.tripId) else { return nil }
		var result = value
		result.train.stops = train.stops.filter { allows($0.id) && allows($0.stationId) }.map { var stop = $0; stop.changes = changes(stop.changes); return stop }
		result.train.alerts = train.alerts.filter { allows($0) }
		result.train.changes = changes(train.changes)
		if let position = train.position, !allows(position.stopId) { result.train.position = nil }
		if let vehicle = train.vehiclePosition, !position(vehicle) { result.train.vehiclePosition = nil }
		if let pattern = train.scheduledPattern { result.train.scheduledPattern?.stops = pattern.stops.filter { allows($0) } }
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
	private static func observation(_ value: FleetObservation) -> FleetObservation? {
		guard allows(value.route), allows(value.tripKey) else { return nil }
		var result = value
		if let next = value.next, !allows(next.stationId) { result.next = nil }
		return result
	}
	private static func car(_ value: FleetCar) -> FleetCar {
		var result = value; result.last = value.last.flatMap(observation); return result
	}
	public static func fleet(_ value: FleetPage) -> FleetPage {
		var result = value
		result.rows = value.rows.map { var row = $0; row.cars = row.cars.map(car); return row }
		result.facets.route = value.facets.route.filter { allows($0) }
		result.facets.equipment = value.facets.equipment.filter { allows($0) }
		result.facets.yard = value.facets.yard.filter { allows($0) }
		return result
	}
	public static func fleet(_ value: FleetDetail) -> FleetDetail {
		var result = value; result.cars = value.cars.map(car); result.history = value.history.compactMap(observation); return result
	}
}
