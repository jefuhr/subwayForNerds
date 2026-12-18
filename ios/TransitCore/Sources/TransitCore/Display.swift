import Foundation

public enum Freshness: String, Codable, Sendable { case live, stale, expired, unavailable }

public struct Countdown: Sendable, Equatable {
	public let value: String
	public let unit: String
	public init(value: String, unit: String) { self.value = value; self.unit = unit }
}

/// How an MTA route symbol is drawn (issue #38): a circle, or a diamond for
/// express service, with black letters only on the yellow N/Q/R/W.
public struct RouteSymbol: Sendable, Equatable {
	public let label: String
	public let express: Bool
	public let darkInk: Bool
	public init(label: String, express: Bool, darkInk: Bool) { self.label = label; self.express = express; self.darkInk = darkInk }
	public var accessibilityName: String { "Line \(spokenLabel)" }
	var spokenLabel: String { "\(label)\(express ? " express" : "")" }
}

/// Sizes of a drawn route symbol. Every measure is proportional to the bullet's side,
/// so the label and its circle or diamond grow together at every Dynamic Type size.
public enum RouteBulletGeometry {
	/// Sides at the default text size; the app scales them with the caption and body styles.
	public static let smallSide = 25.0
	public static let regularSide = 34.0
	/// The diamond is drawn this far past each edge of its frame so it reads at the
	/// same weight as the round bullets.
	public static let diamondOverhang = 0.09
	/// Letters fill about half the circle, like the MTA's; diamonds and three-letter names use less.
	public static func labelSize(_ symbol: RouteSymbol, side: Double) -> Double {
		side * 0.62 * (symbol.express ? 0.78 : 1) * (symbol.label.count > 1 ? 0.56 : 1)
	}
	/// Width and height of the drawn shape, point to point for a diamond.
	public static func drawnSide(_ symbol: RouteSymbol, side: Double) -> Double {
		symbol.express ? side * (1 + 2 * diamondOverhang) : side
	}
	/// Room a small bullet needs above and below beyond what a row gives it at the default
	/// size: a diamond's points reach further past its frame as the side grows. Zero at the
	/// default size and for circles, so default layouts are unchanged.
	public static func extraPointRoom(_ symbol: RouteSymbol?, side: Double) -> Double {
		guard let symbol, symbol.express else { return 0 }
		return max(0, side - smallSide) * diamondOverhang
	}
	/// Padding between the bullet's frame and a selection ring of the given stroke width
	/// that leaves a 1 pt gap around the drawn circle or the diamond's points.
	public static func selectionPadding(_ symbol: RouteSymbol?, side: Double, ring: Double) -> Double {
		(symbol.map { drawnSide($0, side: side) - side } ?? 0) / 2 + ring + 1
	}
}

public struct RegionalRoute: Sendable, Equatable {
	public let label: String
	public let name: String
	public let colors: [UInt32]
}

public enum TransitLinks {
	public static let njtDepartures = URL(string: "https://www.njtransit.com/dv-to")!
	public static let njtSchedules = URL(string: "https://www.njtransit.com/light-rail-to")!
	public static let njtAlerts = URL(string: "https://www.njtransit.com/travel-alerts-to")!
	public static let njtAccessibility = URL(string: "https://www.njtransit.com/ride-lightrail")!
}

/// A row's position text, split so the location can read stronger than its details.
public struct PositionLine: Sendable, Equatable {
	public let location: String
	public let detail: String
	public init(location: String, detail: String) { self.location = location; self.detail = detail }
	public var text: String { [location, detail].filter { !$0.isEmpty }.joined(separator: " · ") }
}

public enum Display {
	public static func freshness(_ timestamp: TimeInterval?, now: TimeInterval, staleAfter: TimeInterval? = nil) -> Freshness {
		guard let timestamp, timestamp.isFinite, timestamp > 0, timestamp <= now else { return .unavailable }
		return now - timestamp > 300 ? .expired : now - timestamp > (staleAfter ?? 90) ? .stale : .live
	}

	public static func countdown(_ time: TimeInterval?, timestamp: TimeInterval, now: TimeInterval, cached: Bool = false, timeFormat: TimeFormat = .twelveHour, staleAfter: TimeInterval? = nil) -> Countdown {
		guard let time else { return Countdown(value: "—", unit: "no estimate") }
		guard !cached, freshness(timestamp, now: now, staleAfter: staleAfter) == .live else { return Countdown(value: clockTime(time, format: timeFormat), unit: "last estimate") }
		let seconds = time - now
		if seconds < -30 { return Countdown(value: "—", unit: "awaiting update") }
		return Countdown(value: seconds < 60 ? "<1" : String(Int(floor(seconds / 60))), unit: "min")
	}

	public static func predictionStaleAfter(_ staleAfter: TimeInterval?, feed: String) -> TimeInterval {
		staleAfter ?? (feed.hasPrefix("njt-") ? 60 : 90)
	}
	public static func freshness(_ row: Departure, now: TimeInterval) -> Freshness {
		freshness(row.timestamp, now: now, staleAfter: predictionStaleAfter(row.staleAfter, feed: row.feed))
	}
	public static func freshness(_ train: Train, now: TimeInterval) -> Freshness {
		freshness(train.timestamp, now: now, staleAfter: predictionStaleAfter(train.staleAfter, feed: train.feed))
	}
	public static func freshness(_ source: SourceState, now: TimeInterval) -> Freshness {
		freshness(source.timestamp, now: now, staleAfter: predictionStaleAfter(source.staleAfter, feed: source.id))
	}

	/// A fresh poll alone cannot establish arrivals. GPS never supplies an arrival time.
	public static func hasLivePredictions(_ board: Board, now: TimeInterval, cached: Bool = false) -> Bool {
		guard !cached, !board.usesExternalDepartures else { return false }
		if let njt = board.njt, njt.configured {
			guard njt.predictions.error == nil, freshness(njt.predictions, now: now) == .live else { return false }
		}
		return board.departures.contains { boardable($0) && $0.time != nil && freshness($0, now: now) == .live && ($0.time ?? 0) >= now - 30 }
	}

	public static func njtPredictionMessage(_ board: Board, now: TimeInterval, cached: Bool = false) -> String? {
		guard let njt = board.njt, njt.configured, board.departures.isEmpty else { return nil }
		if cached || njt.predictions.error != nil || freshness(njt.predictions, now: now) != .live {
			return "NJ Transit arrival predictions are unavailable. Check official departure tools for current information."
		}
		return "No arrival predictions are currently reported. Check official departure tools for upcoming trains."
	}

	/// Keep older GPS on disk but exclude it from current location views.
	public static func currentVehiclePositions(_ positions: [VehiclePosition], now: TimeInterval) -> [VehiclePosition] {
		positions.filter {
			$0.timestamp.isFinite && $0.timestamp > 0 && $0.timestamp <= now && now - $0.timestamp <= 300 &&
			$0.lat.isFinite && $0.lon.isFinite && abs($0.lat) <= 90 && abs($0.lon) <= 180
		}
	}
	public static func vehiclePositionLabel(_ position: VehiclePosition, now: TimeInterval, cached: Bool = false) -> String {
		let name = position.stopName?.trimmingCharacters(in: .whitespacesAndNewlines)
		let place = name.flatMap { $0.isEmpty ? nil : $0 } ?? String(format: "GPS %.5f, %.5f", position.lat, position.lon)
		return (cached || now - position.timestamp > 60 ? "Last known · " : "") + place + " · source " + ageLabel(position.timestamp, now: now)
	}

	/// Widgets format every row of every timeline entry, so the formatter is created once.
	/// DateFormatter is thread-safe for formatting.
	private static func clockFormatter(format: String) -> DateFormatter {
		let formatter = DateFormatter()
		formatter.locale = Locale(identifier: "en_US_POSIX")
		formatter.timeZone = TimeZone(identifier: "America/New_York")
		formatter.dateFormat = format
		return formatter
	}
	private static let twelveHourFormatter = clockFormatter(format: "h:mm a")
	private static let twentyFourHourFormatter = clockFormatter(format: "HH:mm")

	public static func clockTime(_ seconds: TimeInterval?, format: TimeFormat = .twelveHour) -> String {
		guard let seconds else { return "—" }
		return (format == .twelveHour ? twelveHourFormatter : twentyFourHourFormatter).string(from: Date(timeIntervalSince1970: seconds))
	}

	/// MTA outage dates are published wall-clock strings, not timestamp instants.
	/// Reformat only their recognized clock portion without inventing a time zone
	/// or changing the date, and keep freeform return notices verbatim.
	public static func publishedClockText(_ text: String, format: TimeFormat = .twelveHour) -> String {
		guard format == .twentyFourHour,
			let expression = try? NSRegularExpression(pattern: #"^((?:0?[1-9]|1[0-2])/(?:0?[1-9]|[12][0-9]|3[01])/[0-9]{4}\s+)([0-9]{1,2}):([0-9]{2})\s+([AP]M)\z"#, options: .caseInsensitive),
			let match = expression.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return text }
		let value = text as NSString
		guard let hour = Int(value.substring(with: match.range(at: 2))), (1...12).contains(hour),
			let minute = Int(value.substring(with: match.range(at: 3))), (0...59).contains(minute) else { return text }
		let clockHour = hour % 12 + (value.substring(with: match.range(at: 4)).uppercased() == "PM" ? 12 : 0)
		return value.substring(with: match.range(at: 1)) + String(format: "%02d:%02d", clockHour, minute)
	}

	public static func ageLabel(_ timestamp: TimeInterval?, now: TimeInterval) -> String {
		guard let timestamp, timestamp != 0 else { return "not received" }
		let seconds = max(0, Int(now - timestamp))
		if seconds < 60 { return "\(seconds)s ago" }
		if seconds < 3600 { return "\(seconds / 60)m ago" }
		return "\(seconds / 3600)h ago"
	}

	public static func boardable(_ departure: Departure) -> Bool {
		!["SKIPPED", "CANCELED", "DELETED", "NO_DATA"].contains(departure.relationship ?? "")
	}

	/// The API's area usually already ends in its track; preserve that boarding
	/// context and add provenance without repeating the same track number.
	/// `showProvenance` adds the trailing "reported" or "scheduled" qualifier.
	public static func boardingLabel(_ departure: Departure, showProvenance: Bool = true) -> String {
		func nonempty(_ value: String?) -> String? {
			guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
			return text
		}
		let area = nonempty(departure.area) ?? departure.partId
		let actualTrack = nonempty(departure.actualTrack)
		guard let track = actualTrack ?? nonempty(departure.scheduledTrack) else { return "\(area) · Track unknown" }
		let trackLabel = "Track \(track)"
		let provenance = actualTrack == nil ? "scheduled" : "reported"
		let includesTrack = area == trackLabel || area.hasSuffix(" · " + trackLabel)
		if !showProvenance { return includesTrack ? area : "\(area) · \(trackLabel)" }
		return includesTrack ? "\(area) · \(provenance)" : "\(area) · \(trackLabel) · \(provenance)"
	}

	/// The track half of a track-view group header.
	public static func trackGroupLabel(track: String?, reported: Bool, showProvenance: Bool) -> String {
		guard let track else { return "Track unknown" }
		return showProvenance ? "Track \(track) · \(reported ? "reported" : "scheduled")" : "Track \(track)"
	}

	/// The stops-away and report-age text of a row's second line.
	public static func stopDetail(stopsAway: Int?, reportedAt: TimeInterval?, now: TimeInterval) -> String {
		var detail = "Stop-relative position"
		if let stopsAway, stopsAway >= 0 { detail = "\(stopsAway) \(stopsAway == 1 ? "stop" : "stops") away" }
		if let reportedAt { detail += " · \(ageLabel(reportedAt, now: now))" }
		return detail
	}

	/// Location, stops away, and report age for the single-line row layout. Missing
	/// parts are dropped, and the fallback text only appears when nothing else is known.
	public static func positionLine(location: String, historical: Bool, stopsAway: Int?, reportedAt: TimeInterval?, now: TimeInterval) -> PositionLine {
		guard !location.isEmpty else { return PositionLine(location: "", detail: stopDetail(stopsAway: stopsAway, reportedAt: reportedAt, now: now)) }
		var parts: [String] = []
		if let stopsAway, stopsAway >= 0 { parts.append("\(stopsAway) \(stopsAway == 1 ? "stop" : "stops") away") }
		if let reportedAt { parts.append(ageLabel(reportedAt, now: now)) }
		return PositionLine(location: (historical ? "Last report: " : "") + location, detail: parts.joined(separator: " · "))
	}

	public static func headwayLabel(_ minutes: Int) -> String { "+\(minutes)m gap" }
	public static func splitHeadwayLabel(_ minutes: Int) -> String { "+\(minutes)m after previous" }
	public static func headwayAccessibilityLabel(_ minutes: Int) -> String { "\(minutes) \(minutes == 1 ? "minute" : "minutes") after previous train" }

	public static func currentConsist(_ consist: Consist?, now: TimeInterval) -> Bool {
		guard let consist else { return false }
		return [consist.updatedAt, consist.fetchedAt].allSatisfy { $0 > 0 && now - $0 <= 300 && $0 <= now + 60 }
	}

	public static func consistSummary(_ cars: [ConsistCar]) -> String {
		var ranges: [String] = []
		var start = 0
		while start < cars.count {
			var end = start
			if start + 1 < cars.count, let first = Int(cars[start].number), let next = Int(cars[start + 1].number), abs(next - first) == 1 {
				let step = next - first
				while end + 1 < cars.count, let current = Int(cars[end].number), let following = Int(cars[end + 1].number), following - current == step { end += 1 }
			}
			ranges.append(end == start ? cars[start].number : "\(cars[start].number)–\(cars[end].number)")
			start = end + 1
		}
		return ranges.joined(separator: ", ")
	}

	public static func displayRoute(_ route: String) -> String {
		["GS": "S", "FS": "S", "H": "S", "SI": "SIR"][route] ?? route
	}

	/// The MTA route symbol for a subway route; nil for PATH and NJ Transit, which use name badges.
	public static func routeSymbol(_ route: String) -> RouteSymbol? {
		guard regionalRoute(route) == nil, !route.hasPrefix("NJT-") else { return nil }
		let express = route.count == 2 && route.hasSuffix("X")
		let label = express ? String(route.prefix(1)) : displayRoute(route)
		return RouteSymbol(label: label, express: express, darkInk: ["N", "Q", "R", "W"].contains(label))
	}

	public static func regionalRoute(_ route: String) -> RegionalRoute? {
		switch route {
		case "NJT-HBLR": RegionalRoute(label: "HBLR", name: "NJ Transit Hudson–Bergen Light Rail", colors: [0x70452B])
		case "NJT-NLR": RegionalRoute(label: "NLR", name: "NJ Transit Newark Light Rail", colors: [0x2767AD])
		case "NJT-RIVER": RegionalRoute(label: "River LINE", name: "NJ Transit River LINE", colors: [0x327448])
		case "PATH-NWK-WTC": RegionalRoute(label: "NWK–WTC", name: "PATH NWK–WTC", colors: [0xD93A30])
		case "PATH-HOB-WTC": RegionalRoute(label: "HOB–WTC", name: "PATH HOB–WTC", colors: [0x65C100])
		case "PATH-JSQ-33": RegionalRoute(label: "JSQ–33", name: "PATH JSQ–33", colors: [0xFF9900])
		case "PATH-HOB-33": RegionalRoute(label: "HOB–33", name: "PATH HOB–33", colors: [0x4D92FB])
		case "PATH-JSQ-33-HOB": RegionalRoute(label: "JSQ–33 via HOB", name: "PATH JSQ–33 via HOB", colors: [0x4D92FB, 0xFF9900])
		default: route.hasPrefix("PATH") ? RegionalRoute(label: "PATH", name: "PATH", colors: [0x62666B]) : nil
		}
	}

	/// What VoiceOver calls a line everywhere it appears: "Line 6 express", "Line SIR",
	/// or a regional route's full name, matching its bullet.
	public static func routeAccessibilityName(_ route: String) -> String {
		if let regional = regionalRoute(route) { return regional.name }
		return "Line \(spokenRouteLabel(route))"
	}

	/// A board filter button's name, using the same rule: "Filter line 6 express".
	public static func routeFilterAccessibilityName(_ route: String) -> String {
		if let regional = regionalRoute(route) { return "Filter \(regional.name)" }
		return "Filter line \(spokenRouteLabel(route))"
	}

	private static func spokenRouteLabel(_ route: String) -> String {
		routeSymbol(route)?.spokenLabel ?? displayRoute(route)
	}

	public static func routeLabel(_ route: String) -> String {
		regionalRoute(route)?.label ?? displayRoute(route)
	}

	public static func directionLabel(_ direction: String) -> String {
		switch direction {
		case "NORTH": "Northbound"
		case "SOUTH": "Southbound"
		case "TO_NY": "To New York"
		case "TO_NJ": "To New Jersey"
		case "ALL": "All directions"
		default: "Direction unknown"
		}
	}

	public static func stationMatches(_ station: Station, query: String) -> Bool {
		let boroughs = ["NJ": "New Jersey", "M": "Manhattan", "B": "Brooklyn", "Bk": "Brooklyn", "Bx": "Bronx", "Q": "Queens", "SI": "Staten Island"]
		let system = station.routes.contains { $0.hasPrefix("NJT-") } ? "NJT light rail lightrail" : ""
		let fields = [station.name, station.municipality ?? "", boroughs[station.borough] ?? station.borough, system,
			station.routes.joined(separator: " "), station.routes.map(routeLabel).joined(separator: " "),
			station.parts.map(\.line).joined(separator: " "), station.parts.map(\.stationId).joined(separator: " ")]
		func normalized(_ text: String) -> String {
			text.lowercased().replacingOccurrences(of: "–", with: " ").replacingOccurrences(of: "—", with: " ").replacingOccurrences(of: "-", with: " ")
		}
		let haystack = normalized(fields.joined(separator: " "))
		return normalized(query).split(whereSeparator: \.isWhitespace).allSatisfy { haystack.contains($0) }
	}

	public static func distanceMeters(lat1: Double, lon1: Double, lat2: Double, lon2: Double) -> Double {
		let rad = Double.pi / 180
		let a = pow(sin((lat2 - lat1) * rad / 2), 2) + cos(lat1 * rad) * cos(lat2 * rad) * pow(sin((lon2 - lon1) * rad / 2), 2)
		return 6_371_000 * 2 * atan2(sqrt(min(1, a)), sqrt(max(0, 1 - a)))
	}

	public static func changeStale(_ change: TripChange, now: TimeInterval, cached: Bool = false) -> Bool {
		cached || change.evidence.contains { $0.unavailable == true || $0.timestamp == 0 || now - $0.timestamp > $0.staleAfter }
	}

	public static func changesAhead(_ changes: [TripChange]?, index: Int) -> [TripChange] {
		(changes ?? []).filter { $0.stopIndices.contains { $0 >= index } }.sorted {
			let left = changeRank($0, index: index), right = changeRank($1, index: index)
			return left == right ? $0.id < $1.id : left < right
		}.map { change in
			var result = change
			if ["track", "boarding"].contains(change.kind), !change.stopIndices.contains(index) {
				result.label += " · ahead" + (change.location.map { " at \($0)" } ?? "")
			}
			return result
		}
	}

	private static func changeRank(_ change: TripChange, index: Int) -> Int {
		if ["track", "boarding"].contains(change.kind) && change.stopIndices.contains(index) { return 0 }
		if change.kind == "cancellation" { return 1 }
		if ["unplanned", "unknown"].contains(change.classification) { return change.advisory == true ? 3 : 2 }
		return change.classification == "planned" ? 4 : 5
	}
}
