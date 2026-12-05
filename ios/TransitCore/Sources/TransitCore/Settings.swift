import Foundation

public struct CombinedStation: Codable, Sendable, Equatable {
	public var name: String
	public var stationIDs: [String]
	public init(name: String, stationIDs: [String]) { self.name = name; self.stationIDs = stationIDs }
}

/// Which details board departure rows show. Defaults keep rows short.
public struct DepartureRowSettings: Codable, Sendable, Equatable {
	public var showTrackProvenance = false
	public var combinePosition = true
	public var showConsist = true
	public var showHeadway = true
	public init(showTrackProvenance: Bool = false, combinePosition: Bool = true, showConsist: Bool = true, showHeadway: Bool = true) {
		self.showTrackProvenance = showTrackProvenance; self.combinePosition = combinePosition; self.showConsist = showConsist; self.showHeadway = showHeadway
	}
}

public struct PortableSettings: Codable, Sendable, Equatable {
	public var combinedStations: [String: CombinedStation] = [:]
	public var hiddenRoutes: [String] = []
	public var favorites: [String] = []
	public var theme = "subway"
	public var stations: [String: StationPreference] = [:]
	public var widgets = WidgetPreferences()
	public var trainFavorites = TrainFavorites()
	public var stationSelection = StationSelection()
	public var units = UnitPreferences()
	public var offline = OfflinePreferences()
	public var transfers = TransferPreferences()
	public var departureRows = DepartureRowSettings()
	public init() {}
	private enum CodingKeys: String, CodingKey { case favorites, theme, stations, widgets, trainFavorites, stationSelection, units, offline, combinedStations, hiddenRoutes, transfers, departureRows }
	public init(from decoder: Decoder) throws {
		let values = try decoder.container(keyedBy: CodingKeys.self)
		combinedStations = values.contains(.combinedStations) ? try values.decode([String: CombinedStation].self, forKey: .combinedStations) : [:]
		hiddenRoutes = values.contains(.hiddenRoutes) ? try values.decode([String].self, forKey: .hiddenRoutes) : []
		favorites = try values.decode([String].self, forKey: .favorites)
		theme = try values.decode(String.self, forKey: .theme)
		stations = try values.decode([String: StationPreference].self, forKey: .stations)
		widgets = try values.decode(WidgetPreferences.self, forKey: .widgets)
		trainFavorites = try values.decodeIfPresent(TrainFavorites.self, forKey: .trainFavorites) ?? TrainFavorites()
		stationSelection = try values.decodeIfPresent(StationSelection.self, forKey: .stationSelection) ?? StationSelection()
		units = values.contains(.units) ? try values.decode(UnitPreferences.self, forKey: .units) : UnitPreferences()
		offline = values.contains(.offline) ? try values.decode(OfflinePreferences.self, forKey: .offline) : OfflinePreferences()
		// Files before v5 and older device or account records share board filters.
		transfers = values.contains(.transfers) ? try values.decode(TransferPreferences.self, forKey: .transfers) : TransferPreferences()
		// Files before v6 and older device or account records use the default row details.
		departureRows = values.contains(.departureRows) ? try values.decode(DepartureRowSettings.self, forKey: .departureRows) : DepartureRowSettings()
	}
	public static func == (lhs: PortableSettings, rhs: PortableSettings) -> Bool { (try? lhs.json()) == (try? rhs.json()) }
	public func validated() throws -> PortableSettings {
		let value = try json()
		guard try JSONEncoder().encode(value).count <= NerdsSettingsFile.maxBytes else { throw SettingsError.message("Settings files must be smaller than 1 MiB.") }
		try SettingsValidation.settings(value); return self
	}
	public func json() throws -> JSONValue {
		var normalized = self
		normalized.hiddenRoutes.sort()
		normalized.combinedStations = combinedStations.mapValues { var value = $0; value.stationIDs.sort(); return value }
		normalized.trainFavorites.cars.sort()
		normalized.trainFavorites.consists = trainFavorites.consists.map { $0.sorted() }.sorted { TrainFavorites.consistKey($0) < TrainFavorites.consistKey($1) }
		normalized.stations = stations.mapValues { var value = $0; value.routes.sort(); return value }
		normalized.widgets.stations = widgets.stations.mapValues { var value = $0; value.routes.sort(); return value }
		normalized.transfers.stations = transfers.stations.mapValues { var value = $0; value.routes.sort(); return value }
		var value = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(normalized))
		if case .object(var root) = value, case .object(var widgets) = root["widgets"], case .object(var display) = widgets["display"] {
			display["fields"] = .array(self.widgets.display.fields.map(\.rawValue).sorted().map(JSONValue.string))
			widgets["display"] = .object(display)
			if case .object(var lock) = widgets["lockScreen"], case .object(var lockDisplay) = lock["display"] {
				lockDisplay["fields"] = .array(self.widgets.lockScreen.display.fields.map(\.rawValue).sorted().map(JSONValue.string))
				lock["display"] = .object(lockDisplay); widgets["lockScreen"] = .object(lock)
			}
			root["widgets"] = .object(widgets); value = .object(root)
		}
		return value
	}
}
public struct NerdsSettingsFile: Codable, Sendable, Identifiable {
	public static let maxBytes = 1_048_576
	public var format = "subways-for-nerds"
	public static let currentVersion = 6
	public var version = NerdsSettingsFile.currentVersion
	public var exportedAt: String
	public var lastStation: String
	public var settings: PortableSettings
	public var id: String { exportedAt }
	public init(settings: PortableSettings, lastStation: String) {
		self.settings = settings; self.lastStation = lastStation
		exportedAt = ISO8601DateFormatter().string(from: Date())
	}
	public static func decode(_ data: Data) throws -> NerdsSettingsFile {
		guard data.count <= maxBytes else { throw SettingsError.message("Settings files must be smaller than 1 MiB.") }
		guard String(data: data, encoding: .utf8) != nil else { throw SettingsError.invalid }
		let value = try JSONDecoder().decode(JSONValue.self, from: data)
		let root = try SettingsValidation.object(value, keys: ["format", "version", "exportedAt", "lastStation", "settings"])
		guard root["format"] == .string("subways-for-nerds") else { throw SettingsError.invalid }
		guard case .number(let version) = root["version"], [1, 2, 3, 4, 5, 6].contains(version) else { throw SettingsError.message("This settings version is not supported. Update Subway Nerds and try again.") }
		let timestamp = try SettingsValidation.string(root["exportedAt"])
		let formatter = ISO8601DateFormatter(); formatter.formatOptions.insert(.withFractionalSeconds)
		guard formatter.date(from: timestamp) != nil || ISO8601DateFormatter().date(from: timestamp) != nil else { throw SettingsError.invalid }
		_ = try SettingsValidation.string(root["lastStation"])
		try SettingsValidation.settings(root["settings"])
		let settings = try SettingsValidation.object(root["settings"])
		if version >= 2 {
			let widgets = try SettingsValidation.object(settings["widgets"])
			guard settings["trainFavorites"] != nil, settings["stationSelection"] != nil, widgets["stationSelection"] != nil else { throw SettingsError.invalid }
		}
		guard (settings["combinedStations"] != nil) == (version >= 4), (settings["hiddenRoutes"] != nil) == (version >= 4) else { throw SettingsError.invalid }
		// Offline preferences arrived in v3: required there, and never part of an older file.
		guard (settings["offline"] != nil) == (version >= 3) else { throw SettingsError.invalid }
		// Transfer filters arrived in v5: required there, and never part of an older file.
		guard (settings["transfers"] != nil) == (version >= 5) else { throw SettingsError.invalid }
		// Departure row display settings arrived in v6: required there, and never part of an older file.
		guard (settings["departureRows"] != nil) == (version >= 6) else { throw SettingsError.invalid }
		return try JSONDecoder().decode(Self.self, from: data)
	}
	public func data() throws -> Data {
		let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
		// Exports always use the current format, including re-exports of migrated older files.
		var current = self; current.version = Self.currentVersion
		current.settings.transfers.stations = settings.transfers.stations.mapValues { var value = $0; value.routes.sort(); return value }
		let data = try encoder.encode(current); _ = try Self.decode(data); return data
	}
}
public enum SettingsError: LocalizedError {
	case invalid, message(String)
	public var errorDescription: String? { switch self { case .invalid: "This is not a valid Subway Nerds settings file."; case .message(let message): message } }
}
private enum SettingsValidation {
	static func object(_ value: JSONValue?, keys: Set<String>? = nil) throws -> [String: JSONValue] {
		guard case .object(let result) = value, keys == nil || Set(result.keys) == keys else { throw SettingsError.invalid }; return result
	}
	static func string(_ value: JSONValue?) throws -> String {
		guard case .string(let result) = value, !result.isEmpty, result.utf16.count <= 128, !result.unicodeScalars.contains(where: { $0.value < 32 }) else { throw SettingsError.invalid }; return result
	}
	static func strings(_ value: JSONValue?, limit: Int = 2000) throws -> [String] {
		guard case .array(let values) = value, values.count <= limit else { throw SettingsError.invalid }
		let result = try values.map { try string($0) }; guard Set(result).count == result.count else { throw SettingsError.invalid }; return result
	}
	static func boolean(_ value: JSONValue?) throws { guard case .bool = value else { throw SettingsError.invalid } }
	static func combinedStations(_ value: JSONValue?) throws {
		let map = try object(value); guard map.count <= 2000 else { throw SettingsError.invalid }
		for (id, value) in map {
			guard id.range(of: "^combined:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil else { throw SettingsError.invalid }
			let group = try object(value, keys: ["name", "stationIDs"])
			let name = try string(group["name"])
			guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name == name.trimmingCharacters(in: .whitespacesAndNewlines) else { throw SettingsError.invalid }
			let ids = try strings(group["stationIDs"])
			guard ids.count >= 2, !ids.contains(where: { $0.hasPrefix("combined:") }) else { throw SettingsError.invalid }
		}
	}
	static func stations(_ value: JSONValue?, view: Bool = true) throws {
		let map = try object(value); guard map.count <= 2000 else { throw SettingsError.invalid }
		for (key, value) in map {
			_ = try string(.string(key)); guard !["__proto__", "constructor", "prototype"].contains(key) else { throw SettingsError.invalid }
			let station = try object(value, keys: view ? ["direction", "routes", "view"] : ["direction", "routes"])
			guard ["ALL", "NORTH", "SOUTH", "TO_NY", "TO_NJ", "UNKNOWN"].contains(try string(station["direction"])) else { throw SettingsError.invalid }
			if view { guard BoardSortOrder(rawValue: try string(station["view"])) != nil else { throw SettingsError.invalid } }
			_ = try strings(station["routes"], limit: 128)
		}
	}
	static func transfers(_ value: JSONValue?) throws {
		let transfers = try object(value, keys: ["separateFilters", "stations"])
		try boolean(transfers["separateFilters"]); try stations(transfers["stations"], view: false)
	}
	static func departureRows(_ value: JSONValue?) throws {
		let rows = try object(value, keys: ["showTrackProvenance", "combinePosition", "showConsist", "showHeadway"])
		for field in rows.values { try boolean(field) }
	}
	static func settings(_ value: JSONValue?) throws {
		let rawRoot = try object(value)
		let rootKeys: Set<String> = ["favorites", "theme", "stations", "widgets"]
		let root = try object(value, keys: rootKeys.union(["trainFavorites", "stationSelection", "units", "offline", "combinedStations", "hiddenRoutes", "transfers", "departureRows"].filter { rawRoot[$0] != nil }))
		if let value = root["combinedStations"] { try combinedStations(value) }
		if let value = root["hiddenRoutes"] { _ = try strings(value, limit: 128) }
		if let value = root["offline"] { try offline(value) }
		if let value = root["transfers"] { try transfers(value) }
		if let value = root["departureRows"] { try departureRows(value) }
		if let value = root["trainFavorites"] { try trainFavorites(value) }
		if let value = root["stationSelection"] { try stationSelection(value) }
		if let value = root["units"] {
			let units = try object(value, keys: ["distance", "time"])
			guard DistanceUnit(rawValue: try string(units["distance"])) != nil, TimeFormat(rawValue: try string(units["time"])) != nil else { throw SettingsError.invalid }
		}
		_ = try strings(root["favorites"]); _ = try string(root["theme"]); try stations(root["stations"])
		let rawWidgets = try object(root["widgets"])
		let widgetKeys: Set<String> = Set(["display", "matchAppFilters", "stations"]).union(["lockScreen", "stationSelection"].filter { rawWidgets[$0] != nil })
		let widgets = try object(root["widgets"], keys: widgetKeys)
		try boolean(widgets["matchAppFilters"]); try stations(widgets["stations"])
		try display(widgets["display"])
		if let value = widgets["stationSelection"] {
			let selection = try object(value, keys: ["followApp", "selection"])
			try boolean(selection["followApp"]); try stationSelection(selection["selection"])
		}
		if let value = widgets["lockScreen"] {
			let lock = try object(value, keys: ["display", "directionOrder", "showService"])
			try display(lock["display"]); try boolean(lock["showService"])
			guard LockScreenDirectionOrder(rawValue: try string(lock["directionOrder"])) != nil else { throw SettingsError.invalid }
		}
	}
	static func offline(_ value: JSONValue?) throws {
		let raw = try object(value, keys: OfflinePreferences.keys)
		for (key, field) in raw {
			switch field {
			case .bool: guard ["saveOpenedTrips", "preloadOtherStationTrips", "widgetsFollowActiveRide"].contains(key) else { throw SettingsError.invalid }
			case .number(let number): guard number.rounded() == number, abs(number) <= 1_000_000 else { throw SettingsError.invalid }
			default: throw SettingsError.invalid
			}
		}
		_ = try JSONDecoder().decode(OfflinePreferences.self, from: JSONEncoder().encode(value))
	}
	static func trainFavorites(_ value: JSONValue?) throws {
		let saved = try object(value, keys: ["cars", "consists", "match"])
		guard try strings(saved["cars"]).allSatisfy(TrainFavorites.validCarID),
			TrainFavorites.Match(rawValue: try string(saved["match"])) != nil,
			case .array(let groups) = saved["consists"], groups.count <= 2000 else { throw SettingsError.invalid }
		var keys = Set<String>()
		for group in groups {
			let ids = try strings(group, limit: 20)
			guard !ids.isEmpty, ids.allSatisfy(TrainFavorites.validCarID), keys.insert(TrainFavorites.consistKey(ids)).inserted else { throw SettingsError.invalid }
		}
	}
	static func stationSelection(_ value: JSONValue?) throws {
		let selection = try object(value, keys: ["mode", "radiusFeet"])
		guard StationSelection.Mode(rawValue: try string(selection["mode"])) != nil,
			case .number(let radius) = selection["radiusFeet"], radius.rounded() == radius, (1...26400).contains(radius) else { throw SettingsError.invalid }
	}
	static func display(_ value: JSONValue?) throws {
		let raw = try object(value)
		let keys: Set<String> = raw["refreshInterval"] == nil ? ["fields", "compact", "trainsPerDirection", "timeStyle"] : ["fields", "compact", "trainsPerDirection", "timeStyle", "refreshInterval"]
		let display = try object(value, keys: keys)
		if let interval = display["refreshInterval"] {
			guard case .number(let count) = interval, WidgetRefreshInterval.allCases.contains(where: { Double($0.rawValue) == count }) else { throw SettingsError.invalid }
		}
		try boolean(display["compact"])
		guard case .number(let count) = display["trainsPerDirection"], (0...8).contains(count), count.rounded() == count, WidgetTimeStyle(rawValue: try string(display["timeStyle"])) != nil else { throw SettingsError.invalid }
		guard try strings(display["fields"], limit: WidgetField.allCases.count).allSatisfy({ WidgetField(rawValue: $0) != nil }) else { throw SettingsError.invalid }
	}
}
public struct SettingsSyncState: Codable, Sendable {
	public var userID: String
	public var baseline: PortableSettings
	public var nativeBaseline: PortableSettings?
	public var revision: Int
	public init(userID: String, baseline: PortableSettings, revision: Int, nativeBaseline: PortableSettings? = nil) {
		self.userID = userID; self.baseline = baseline; self.revision = revision; self.nativeBaseline = nativeBaseline
	}
}
public struct DeviceSettings: Codable, Sendable {
	public var settings: PortableSettings
	public var lastStation: String
	public var recent: [String] = []
	public var endpoint: String?
	public var sync: SettingsSyncState?
	public init(settings: PortableSettings, lastStation: String) { self.settings = settings; self.lastStation = lastStation }
}
public struct DeviceSettingsStore: Sendable {
	public let fileURL: URL
	public init(fileURL: URL) { self.fileURL = fileURL }
	private var backupURL: URL { fileURL.appendingPathExtension("backup") }
	private func read(_ url: URL) throws -> DeviceSettings {
		let value = try JSONDecoder().decode(DeviceSettings.self, from: Data(contentsOf: url))
		_ = try value.settings.validated(); return value
	}
	public func load() throws -> DeviceSettings? {
		guard FileManager.default.fileExists(atPath: fileURL.path) else {
			return FileManager.default.fileExists(atPath: backupURL.path) ? try read(backupURL) : nil
		}
		do { return try read(fileURL) }
		catch {
			if let recovered = try? read(backupURL) { return recovered }
			throw error
		}
	}
	public func save(_ value: DeviceSettings, replacingUnreadable: Bool = false) throws {
		_ = try value.settings.validated()
		// A failed read must not turn a routine board refresh into a destructive
		// migration from stale legacy preferences. Only an explicit import replaces it.
		if !replacingUnreadable { _ = try load() }
		try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
		let data = try JSONEncoder().encode(value)
		try data.write(to: fileURL, options: .atomic)
		// The primary write is authoritative. Retain a redundant current snapshot
		// without reporting a successful primary save as failed if backup I/O fails.
		try? data.write(to: backupURL, options: .atomic)
	}
}
public struct SettingsConflict: Identifiable, Sendable {
	public var path: String
	public var local: JSONValue?
	public var remote: JSONValue?
	public var id: String { path }
}
public struct SettingsMerge: Sendable {
	public var settings: PortableSettings
	public var conflicts: [SettingsConflict]
	public static func merge(base: PortableSettings, local: PortableSettings, remote: PortableSettings, choices: [String: String] = [:]) throws -> SettingsMerge {
		var conflicts: [SettingsConflict] = []
		func mergeValue(_ b: JSONValue?, _ l: JSONValue?, _ r: JSONValue?, _ path: String) -> JSONValue? {
			if l == r || b == r { return l }; if b == l { return r }
			if case .object(let left) = l, case .object(let right) = r {
				let prior: [String: JSONValue]?
				if case .object(let value) = b { prior = value } else { prior = b == nil ? [:] : nil }
				if let prior {
					var result: [String: JSONValue] = [:]
					for key in Set(prior.keys).union(left.keys).union(right.keys).sorted() {
						result[key] = mergeValue(prior[key], left[key], right[key], path + "/" + key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1"))
					}; return .object(result)
				}
			}
			if choices[path] == "remote" { return r }
			if choices[path] == "local" { return l }
			conflicts.append(SettingsConflict(path: path, local: l, remote: r)); return l
		}
		var ids: [String] = []
		for id in remote.favorites + local.favorites + base.favorites where !ids.contains(id) { ids.append(id) }
		let favorites = ids.filter { mergeValue(.bool(base.favorites.contains($0)), .bool(local.favorites.contains($0)), .bool(remote.favorites.contains($0)), "/favorites/" + $0) == .bool(true) }
		func memberships(_ b: [String], _ l: [String], _ r: [String], path: String) -> [String] {
			Set(b + l + r).sorted().filter { mergeValue(.bool(b.contains($0)), .bool(l.contains($0)), .bool(r.contains($0)), path + "/" + $0) == .bool(true) }
		}
		let hiddenRoutes = memberships(base.hiddenRoutes, local.hiddenRoutes, remote.hiddenRoutes, path: "/hiddenRoutes")
		let cars = memberships(base.trainFavorites.cars, local.trainFavorites.cars, remote.trainFavorites.cars, path: "/trainFavorites/cars")
		let groups = [base, local, remote].map { $0.trainFavorites.consists.map(TrainFavorites.consistKey) }
		let consists = memberships(groups[0], groups[1], groups[2], path: "/trainFavorites/consists").map { $0.components(separatedBy: "\u{1f}") }
		var b = base, l = local, r = remote; b.favorites = []; l.favorites = []; r.favorites = []
		b.hiddenRoutes = []; l.hiddenRoutes = []; r.hiddenRoutes = []
		b.trainFavorites.cars = []; l.trainFavorites.cars = []; r.trainFavorites.cars = []
		b.trainFavorites.consists = []; l.trainFavorites.consists = []; r.trainFavorites.consists = []
		let merged = mergeValue(try b.json(), try l.json(), try r.json(), "")!
		var settings = try JSONDecoder().decode(PortableSettings.self, from: JSONEncoder().encode(merged)); settings.favorites = favorites; settings.hiddenRoutes = hiddenRoutes
		settings.trainFavorites.cars = cars; settings.trainFavorites.consists = consists
		return SettingsMerge(settings: try settings.validated(), conflicts: conflicts)
	}
	public static func changes(from: PortableSettings, to: PortableSettings) throws -> [SettingsConflict] {
		var changes: [SettingsConflict] = []
		func walk(_ a: JSONValue?, _ b: JSONValue?, _ path: String) {
			guard a != b else { return }
			if case .object(let left) = a, case .object(let right) = b {
				for key in Set(left.keys).union(right.keys).sorted() { walk(left[key], right[key], path.isEmpty ? key : path + " / " + key) }
			} else { changes.append(SettingsConflict(path: path, local: a, remote: b)) }
		}
		walk(try from.json(), try to.json(), ""); return changes
	}
}
