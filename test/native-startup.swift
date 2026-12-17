import CoreLocation
import Foundation
import TransitCore

// The startup model only needs theme identities; UI rendering is tested by XCTest.
struct AppTheme {
	let id: String
	static let all = [AppTheme(id: "subway")]
}

/// Serves boards and trips for one endpoint host and can fail like a lost connection.
final class FixtureAPI: URLProtocol, @unchecked Sendable {
	static let host = "fixture.test"
	private static let lock = NSLock()
	nonisolated(unsafe) private static var responses: [String: Data] = [:]
	nonisolated(unsafe) private static var counts: [String: Int] = [:]
	nonisolated(unsafe) private static var held = Set<String>()
	nonisolated(unsafe) private static var pending: [String: [(FixtureAPI, Data?)]] = [:]
	static func set(_ path: String, _ data: Data) { lock.withLock { responses[path] = data } }
	static func requests(_ path: String) -> Int { lock.withLock { counts[path, default: 0] } }
	static func requestedPaths() -> [String] { lock.withLock { counts.keys.sorted() } }
	static func reset() { lock.withLock { responses = [:]; counts = [:] } }
	static func hold(_ path: String) { lock.withLock { _ = held.insert(path) } }
	static func release(_ path: String) {
		let requests = lock.withLock { held.remove(path); return pending.removeValue(forKey: path) ?? [] }
		for (request, data) in requests { request.respond(data) }
	}
	override class func canInit(with request: URLRequest) -> Bool { request.url?.host == host }
	override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
	override func startLoading() {
		guard let url = request.url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return }
		let key = components.path + (components.queryItems?.first { $0.name == "key" }.map { "?key=" + ($0.value ?? "") } ?? "")
		let (data, held) = Self.lock.withLock {
			Self.counts[key, default: 0] += 1
			let data = Self.responses[key]
			if Self.held.contains(key) { Self.pending[key, default: []].append((self, data)); return (data, true) }
			return (data, false)
		}
		if !held { respond(data) }
	}
	private func respond(_ data: Data?) {
		guard let url = request.url else { return }
		let response = HTTPURLResponse(url: url, statusCode: data == nil ? 404 : 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
		client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
		client?.urlProtocol(self, didLoad: data ?? Data("{}".utf8))
		client?.urlProtocolDidFinishLoading(self)
	}
	override func stopLoading() {}
}

// A stalled catalog request must never block selection from saved favorites.
final class StalledAPI: URLProtocol, @unchecked Sendable {
	override class func canInit(with request: URLRequest) -> Bool { true }
	override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
	override func startLoading() {}
	override func stopLoading() {}
}

/// A local URLProtocol account fixture records the actual revision-guarded PUT
/// without credentials, a live account, or any connection to production.
final class ReviewAccountFixture: URLProtocol, @unchecked Sendable {
	static let base = URL(string: "http://account-review.fixture/api/v1/")!
	private static let lock = NSLock()
	nonisolated(unsafe) private static var stored = AccountSettingsRevision(revision: 7, settings: nil)
	nonisolated(unsafe) private static var writes = 0
	static func seed(_ value: PortableSettings) { lock.withLock { stored = AccountSettingsRevision(revision: 7, settings: value); writes = 0 } }
	static func snapshot() -> (AccountSettingsRevision, Int) { lock.withLock { (stored, writes) } }
	override class func canInit(with request: URLRequest) -> Bool { request.url?.host == base.host }
	override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
	override func startLoading() {
		do {
			guard let url = request.url, url.path == "/api/v1/account/settings" else { throw URLError(.badURL) }
			let revision: AccountSettingsRevision
			if request.httpMethod == "PUT" {
				var data = request.httpBody ?? Data()
				if data.isEmpty, let stream = request.httpBodyStream {
					stream.open(); defer { stream.close() }
					var buffer = [UInt8](repeating: 0, count: 4096)
					while stream.hasBytesAvailable {
						let count = stream.read(&buffer, maxLength: buffer.count)
						guard count > 0 else { break }; data.append(contentsOf: buffer.prefix(count))
					}
				}
				let outgoing = try JSONDecoder().decode(PortableSettings.self, from: data).validated()
				revision = try Self.lock.withLock {
					guard request.value(forHTTPHeaderField: "If-Match") == "\"\(Self.stored.revision)\"" else { throw URLError(.badServerResponse) }
					Self.writes += 1
					Self.stored = AccountSettingsRevision(revision: Self.stored.revision + 1, settings: outgoing)
					return Self.stored
				}
			} else { revision = Self.snapshot().0 }
			let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
			client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
			client?.urlProtocol(self, didLoad: try JSONEncoder().encode(revision))
			client?.urlProtocolDidFinishLoading(self)
		} catch { client?.urlProtocol(self, didFailWithError: error) }
	}
	override func stopLoading() {}
}

@main
struct NativeStartupTests {
	enum Failure: Error { case expectation(String) }

	@MainActor static func main() async throws {
		// Line-buffered so PASS lines before a failing expectation still reach the log.
		setvbuf(stdout, nil, _IOLBF, 0)
		setenv("SFN_API_BASE_URL", "http://127.0.0.1:1/api/v1/", 1)
		setenv("SFN_DISABLE_LOCATION", "0", 1)
		setenv("SFN_TEST_LOCATION", "40.755290,-73.987495", 1)
		setenv("SFN_RESET_STATE", "0", 1)
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("native-startup-\(UUID())")
		defer { try? FileManager.default.removeItem(at: directory) }
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try await lockedFleetUpgrade(directory: directory.appendingPathComponent("locked"))
		try await residualFleetStorage(directory: directory.appendingPathComponent("residual"))
		if CommandLine.arguments.contains("--fleet-retirement-review") {
			try await offlineRegressions(directory: directory.appendingPathComponent("offline"))
			return
		}
		try await betaAvailabilityRegressions(directory: directory.appendingPathComponent("beta-availability"))
		try await accountImportReviewRegression(directory: directory.appendingPathComponent("review-account-import"))
		try await accountOverlayReviewRegression(directory: directory.appendingPathComponent("review-account-overlay"))
		try transferFilterRegressions(directory: directory.appendingPathComponent("transfer-filters"))
		try await transferBoardingRegressions(directory: directory.appendingPathComponent("transfer-boarding"))
		let stations = [
			Station(id: "far", name: "Far favorite", borough: "M", lat: 40.90, lon: -73.90),
			Station(id: "near", name: "Near favorite", borough: "M", lat: 40.755290, lon: -73.987495),
			Station(id: "other", name: "Not a favorite", borough: "M", lat: 40.75, lon: -73.98)
		]
		try JSONEncoder().encode(stations).write(to: directory.appendingPathComponent("stations.json"))
		try JSONSerialization.data(withJSONObject: [
			"stationID": "far", "favorites": ["far", "near"], "recent": [],
			"theme": "subway", "stations": [:]
		]).write(to: directory.appendingPathComponent("preferences.json"))

		let app = AppModel(stateDirectory: directory)
		let configuration = URLSessionConfiguration.ephemeral
		configuration.protocolClasses = [StalledAPI.self]
		let session = URLSession(configuration: configuration)
		defer { session.invalidateAndCancel() }
		app.api = TransitAPI(baseURL: app.baseURL, session: session)
		var foreground = Task { await app.runWhileActive() }
		try await waitForStation("near", in: app)
		print("PASS: cold launch selects the nearest of two saved favorites while the catalog request is stalled")
		try expect(app.favorites == ["far", "near"] && !app.widgetPreferences.matchAppFilters, "Adding widget defaults must preserve legacy favorites")
		app.setWidgetView(.family, stationID: "far")
		app.toggleWidgetRoute("Q", stationID: "far")
		app.setWidgetMatchApp(true)
		app.setWidgetMatchApp(false)
		var homeScreen = app.widgetPreferences.display
		homeScreen.refreshInterval = .tenMinutes
		app.setWidgetDisplay(homeScreen)
		var lockScreen = app.widgetPreferences.lockScreen
		lockScreen.display.trainsPerDirection = 0
		lockScreen.display.fields = [.track, .carType]
		lockScreen.directionOrder = .uptownLeft
		lockScreen.showService = false
		lockScreen.display.refreshInterval = .oneMinute
		app.setWidgetLockScreen(lockScreen)
		for matchApp in [true, false] {
			app.setWidgetMatchApp(matchApp)
			try expect(app.widgetPreferences.display == homeScreen && app.widgetPreferences.lockScreen == lockScreen, "Changing the filter source must preserve both widget refresh intervals and display choices")
		}
		let restoredWidgets = AppModel(stateDirectory: directory)
		try expect(restoredWidgets.widgetPreferences.stations["far"] == StationPreference(routes: ["Q"], view: .family), "Independent widget filters must survive toggles and relaunch")
		try expect(restoredWidgets.favorites == ["far", "near"], "Widget settings must not change favorites")
		try expect(restoredWidgets.widgetPreferences.lockScreen == lockScreen && restoredWidgets.widgetPreferences.display == homeScreen, "Lock Screen customization and both refresh intervals must persist independently of Home Screen display")
		let sharedWidgets = try restoredWidgets.widgetStore!.load()
		try expect(sharedWidgets.widgets == restoredWidgets.widgetPreferences && sharedWidgets.favorites.count == 2, "The extension must see the saved widget settings and favorites")
		print("PASS: legacy favorites, independent filters, Lock Screen display, and separate refresh intervals survive relaunch and shared snapshot persistence")
		await app.locateNearby()
		try expect(app.nearbyLocation?.coordinate.latitude == 40.755290, "Nearby search must obtain location")
		try expect(app.stations.count == 3, "Nearby search must retain all stations, including nonfavorites")
		print("PASS: nearby search obtains location and retains the full station catalog")

		app.selectStation("far")
		await stop(app, task: foreground, background: false)
		foreground = Task { await app.runWhileActive() }
		try await Task.sleep(for: .milliseconds(200))
		try expect(app.stationID == "far", "Temporary inactivity must preserve a manual choice")
		print("PASS: temporary inactivity preserves the manually selected station")

		await stop(app, task: foreground, background: true)
		foreground = Task { await app.runWhileActive() }
		try await waitForStation("near", in: app)
		print("PASS: returning from the background selects the closest favorite again")
		await stop(app, task: foreground, background: true)
		app.openWidgetURL(WidgetLink.board(stationID: "far"))
		foreground = Task { await app.runWhileActive() }
		try await Task.sleep(for: .milliseconds(200))
		try expect(app.stationID == "far", "A widget deep link must win over automatic closest-favorite startup")
		print("PASS: widget navigation opens its displayed station without closest-favorite redirection")
		await stop(app, task: foreground, background: true)

		app.favorites = []
		app.selectStation("far")
		app.suspend(background: true)
		foreground = Task { await app.runWhileActive() }
		try await Task.sleep(for: .milliseconds(200))
		try expect(app.stationID == "far", "Without favorites, retain the last station")
		print("PASS: no favorites retains the last station")
		await stop(app, task: foreground, background: true)

		app.toggleFavorite("far")
		app.toggleFavorite("near")
		setenv("SFN_DISABLE_LOCATION", "1", 1)
		let unavailable = AppModel(stateDirectory: directory)
		try expect(unavailable.favorites.count == 2, "The unavailable-location check needs saved favorites")
		let disabledForeground = Task { await unavailable.runWhileActive() }
		try await Task.sleep(for: .milliseconds(200))
		try expect(unavailable.stationID == "far", "Unavailable location must retain the last station")
		print("PASS: unavailable location retains the last station")
		await unavailable.locateNearby()
		try expect(unavailable.nearbyLocation == nil && unavailable.locationError != nil, "Unavailable nearby search must explain the failure and preserve searchable stations")
		try expect(unavailable.stations.count == 3, "Unavailable location must not remove the station catalog")
		print("PASS: unavailable nearby search preserves the catalog and explains the location failure")
		await stop(unavailable, task: disabledForeground, background: true)

		let fixture = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("test/fixtures/settings.nerds")
		let file = try NerdsSettingsFile.decode(Data(contentsOf: fixture))
		let before = unavailable.portableSettings
		unavailable.previewSettingsFile(fixture)
		try expect(unavailable.pendingSettingsImport != nil && unavailable.portableSettings == before, "Opening a .nerds file must preview without changing settings")
		try unavailable.importSettings(file)
		try expect(unavailable.portableSettings == file.settings && unavailable.stationID == "602", "Import must apply station, widget and app preferences together")
		let imported = AppModel(stateDirectory: directory)
		try expect(imported.portableSettings == file.settings, "Imported preferences must survive relaunch")
		let importedWidgetSettings = try imported.widgetStore!.load().widgets
		try expect(importedWidgetSettings == file.settings.widgets, "Import must update the shared widget snapshot")
		let settingsURL = directory.appendingPathComponent("settings.json")
		let backupURL = directory.appendingPathComponent("settings-backup.json")
		try FileManager.default.moveItem(at: settingsURL, to: backupURL)
		try FileManager.default.createDirectory(at: settingsURL, withIntermediateDirectories: false)
		let favoritesBeforeFailedSave = unavailable.favorites
		unavailable.toggleFavorite("unsaved-favorite")
		try expect(unavailable.favorites == favoritesBeforeFailedSave && unavailable.settingsError != nil, "A failed favorite save must roll back the star and report the error")
		var replacement = file; replacement.settings.favorites = ["changed"]
		var failed = false
		do { try unavailable.importSettings(replacement) } catch { failed = true }
		try expect(failed && unavailable.portableSettings == file.settings, "A failed import write must retain the previous settings in memory")
		try FileManager.default.removeItem(at: settingsURL)
		try FileManager.default.moveItem(at: backupURL, to: settingsURL)
		print("PASS: .nerds preview, atomic import, widget sharing, relaunch and write-failure recovery")
		try Data("{damaged".utf8).write(to: settingsURL, options: .atomic)
		let recovered = AppModel(stateDirectory: directory)
		try expect(recovered.favorites == file.settings.favorites, "Damaged settings must recover the latest favorites from the redundant snapshot")
		print("PASS: favorites recover from a damaged primary settings file")

		let brokenDirectory = directory.appendingPathComponent("unrecoverable")
		try FileManager.default.createDirectory(at: brokenDirectory, withIntermediateDirectories: true)
		let brokenURL = brokenDirectory.appendingPathComponent("settings.json")
		let damaged = Data("{do not overwrite".utf8)
		try damaged.write(to: brokenURL)
		let broken = AppModel(stateDirectory: brokenDirectory)
		broken.toggleFavorite("602")
		try expect(try Data(contentsOf: brokenURL) == damaged, "Routine preference saves must preserve unreadable originals")
		try broken.importSettings(file)
		try expect(AppModel(stateDirectory: brokenDirectory).favorites == file.settings.favorites, "An explicit validated import can repair unreadable settings")
		print("PASS: unreadable settings are preserved until an explicit import repairs them")
		let coldDirectory = directory.appendingPathComponent("cold-widget-link")
		var coldSettings = PortableSettings(); coldSettings.favorites = ["far", "near"]
		try DeviceSettingsStore(fileURL: coldDirectory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: coldSettings, lastStation: "near"))
		setenv("SFN_DISABLE_LOCATION", "0", 1)
		let cold = AppModel(stateDirectory: coldDirectory)
		cold.openWidgetURL(WidgetLink.board(stationID: "unknown"))
		try expect(cold.stationID == "near", "Unknown widget links must remain rejected")
		cold.openWidgetURL(WidgetLink.board(stationID: "far"))
		try expect(cold.stationID == "far", "A saved favorite widget link must work before the catalog is available")
		cold.stations = stations
		let coldForeground = Task { await cold.runWhileActive() }
		try await Task.sleep(for: .milliseconds(250))
		try expect(cold.stationID == "far", "A later catalog load must not override a cold widget link")
		await stop(cold, task: coldForeground, background: true)
		print("PASS: a saved favorite widget deep link works without a cached catalog and wins over startup selection")
		try await locationRegressions(directory: directory.appendingPathComponent("location"), stations: stations)
		try await selectionRegressions(directory: directory.appendingPathComponent("selection"), stations: stations)
		try await combinedRegressions(directory: directory.appendingPathComponent("combined"))
		try await offlineRegressions(directory: directory.appendingPathComponent("offline"))
	}

	@MainActor static func accountImportReviewRegression(directory: URL) async throws {
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		var web = PortableSettings()
		web.stations["602"] = StationPreference(direction: "SOUTH", routes: ["NJT-HBLR"], view: .family)
		web.widgets.stations["602"] = StationPreference(direction: "NORTH", routes: ["NJT-NLR"], view: .corridor)
		web.transfers.stations["602"] = TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER", "4"])
		ReviewAccountFixture.seed(web)
		var stored = DeviceSettings(settings: web, lastStation: "602")
		stored.sync = SettingsSyncState(userID: "fixture-account", baseline: web, revision: 7)
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(stored)
		let app = AppModel(stateDirectory: directory)
		let config = URLSessionConfiguration.ephemeral
		config.protocolClasses = [ReviewAccountFixture.self]
		let session = URLSession(configuration: config)
		defer { session.invalidateAndCancel() }
		func sync() async throws { try await reviewAccountSync(app: app, session: session) }
		// Import a replacement containing no override at all, then sync it.
		var imported = PortableSettings()
		imported.theme = "nyc-ferry"
		let fileURL = directory.appendingPathComponent("replacement.nerds")
		try NerdsSettingsFile(settings: imported, lastStation: "602").data().write(to: fileURL)
		app.previewSettingsFile(fileURL)
		try app.importSettings(try expectValue(app.pendingSettingsImport, "Replacement preview"))
		try expect(app.portableSettings.stations["602"] == nil && app.portableSettings.widgets.stations["602"] == nil && app.portableSettings.transfers.stations["602"] == nil, "Import removes all visible overrides")
		try await sync()
		var remote = try expectValue(ReviewAccountFixture.snapshot().0.settings, "Local account payload")
		try expect(remote.stations["602"]?.routes == ["NJT-HBLR"] && remote.widgets.stations["602"]?.routes == ["NJT-NLR"] && remote.transfers.stations["602"]?.routes == ["NJT-RIVER"], "Revision-guarded PUT preserves all hidden-only rows and removes only the visible route")
		for round in 1...2 {
			let native = app.portableSettings
			try expect(native.stations["602"] == nil && native.widgets.stations["602"] == nil && native.transfers.stations["602"] == nil, "Accepted revision must not revive old native overrides (round \(round))")
			let persisted = AppModel(stateDirectory: directory).portableSettings
			try expect(persisted.stations["602"] == nil && persisted.widgets.stations["602"] == nil && persisted.transfers.stations["602"] == nil, "Removed overrides must remain absent after native relaunch")
			try expect(ReviewAccountFixture.snapshot().1 == 1 && app.settingsSync?.revision == 8, "Unchanged sync must not issue another PUT or advance revision")
			if round == 1 { try await sync() }
		}
		// Then replace those same rows with unrelated allowed routes.
		imported.stations["602"] = StationPreference(routes: ["1"])
		imported.widgets.stations["602"] = StationPreference(routes: ["2"])
		imported.transfers.stations["602"] = TransferStationPreference(routes: ["3"])
		try NerdsSettingsFile(settings: imported, lastStation: "602").data().write(to: fileURL)
		app.previewSettingsFile(fileURL)
		try app.importSettings(try expectValue(app.pendingSettingsImport, "Second replacement preview"))
		try await sync()
		remote = try expectValue(ReviewAccountFixture.snapshot().0.settings, "Second local account payload")
		try expect(Set(remote.stations["602"]?.routes ?? []) == ["NJT-HBLR", "1"] && Set(remote.widgets.stations["602"]?.routes ?? []) == ["NJT-NLR", "2"] && Set(remote.transfers.stations["602"]?.routes ?? []) == ["NJT-RIVER", "3"], "Replacement routes merge with preserved web-only routes")
		try expect(ReviewAccountFixture.snapshot().1 == 2 && app.settingsSync?.revision == 9, "Both revision-guarded writes completed")
		try expect(app.portableSettings.stations["602"]?.routes == ["1"] && app.portableSettings.widgets.stations["602"]?.routes == ["2"] && app.portableSettings.transfers.stations["602"]?.routes == ["3"], "Hidden routes do not reappear in native settings")
		print("PASS: actual .nerds import followed by local account GET/If-Match PUT preserves hidden board, widget and transfer memberships without reviving native rows on receipt, relaunch or unchanged sync; second replacement preserves both sets")
	}

	@MainActor static func reviewAccountSync(app: AppModel, session: URLSession) async throws {
		let request = NativeAccountSettings.readRequest(baseURL: ReviewAccountFixture.base, token: nil)
		let (data, _) = try await session.data(for: request)
		let remote = try JSONDecoder().decode(AccountSettingsRevision.self, from: data)
		let local = app.portableSettings
		let transaction = try NativeAccountSettings.prepare(sync: app.settingsSync, local: local, remote: remote.settings)
		let merged = transaction.merged
		try expect(merged.conflicts.isEmpty, "Fixture must have a conflict-free account merge")
		let outgoing = transaction.outgoing(preserving: remote.settings)
		let accepted: AccountSettingsRevision
		if outgoing == remote.settings { accepted = remote }
		else {
			let put = try NativeAccountSettings.writeRequest(baseURL: ReviewAccountFixture.base, token: nil, settings: outgoing, revision: remote.revision)
			let (acceptedData, _) = try await session.data(for: put)
			accepted = try JSONDecoder().decode(AccountSettingsRevision.self, from: acceptedData)
		}
		let settings = try expectValue(accepted.settings, "Local account fixture must retain the PUT")
		let acceptedNative = NativeAccountSettings.acceptedProjection(settings, preserving: merged.settings)
		let rebase = try SettingsMerge.merge(base: local, local: app.portableSettings, remote: acceptedNative)
		try app.acceptSettings(rebase.settings, sync: SettingsSyncState(userID: "fixture-account", baseline: settings, revision: accepted.revision, nativeBaseline: acceptedNative))
	}

	@MainActor static func accountOverlayReviewRegression(directory: URL) async throws {
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		let group = "combined:00000000-0000-0000-0000-000000000042"
		let ids = ["602", group]
		var web = PortableSettings()
		web.combinedStations[group] = .init(name: "Mixed", stationIDs: ["602", "603", "njt-lr-30829"])
		for id in ids {
			web.stations[id] = StationPreference(direction: "SOUTH", routes: ["NJT-HBLR"], view: .family)
			web.widgets.stations[id] = StationPreference(direction: "SOUTH", routes: ["NJT-NLR"])
			web.transfers.stations[id] = TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER"])
		}
		ReviewAccountFixture.seed(web)
		var stored = DeviceSettings(settings: BetaAvailability.settings(web), lastStation: "602")
		stored.sync = SettingsSyncState(userID: "fixture-account", baseline: web, revision: 7, nativeBaseline: stored.settings)
		let store = DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json"))
		try store.save(stored)
		var app = AppModel(stateDirectory: directory)
		let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [ReviewAccountFixture.self]
		let session = URLSession(configuration: config)
		defer { session.invalidateAndCancel() }

		var imported = app.portableSettings
		for id in ids {
			imported.stations[id] = StationPreference(direction: "NORTH", view: .corridor)
			imported.widgets.stations[id] = StationPreference(direction: "NORTH")
			imported.transfers.stations[id] = TransferStationPreference(direction: "NORTH")
		}
		let url = directory.appendingPathComponent("overlay.nerds")
		try NerdsSettingsFile(settings: imported, lastStation: "602").data().write(to: url)
		app.previewSettingsFile(url)
		try app.importSettings(try expectValue(app.pendingSettingsImport, "Overlay import"))
		try await reviewAccountSync(app: app, session: session)
		let (revision, writes) = ReviewAccountFixture.snapshot()
		try expect(writes == 1 && revision.revision == 8 && app.portableSettings == imported, "Deliberate overlay accepted on both station and group")
		try expect(try store.load()?.sync?.nativeBaseline == imported, "Accepted native baseline persists independently of wire")

		// Simulate a later web edit with the same local HTTP revision guard.
		web = try expectValue(revision.settings, "Accepted wire")
		for id in ids {
			web.stations[id]?.direction = "SOUTH"
			web.stations[id]?.view = .family
			web.widgets.stations[id] = nil
			web.transfers.stations[id]?.direction = "SOUTH"
		}
		let request = try NativeAccountSettings.writeRequest(baseURL: ReviewAccountFixture.base, token: nil, settings: web, revision: revision.revision)
		let (data, _) = try await session.data(for: request)
		let edited = try JSONDecoder().decode(AccountSettingsRevision.self, from: data)
		try expect(edited.revision == 9 && ReviewAccountFixture.snapshot().1 == 2, "Web edit committed on next revision")
		try await reviewAccountSync(app: app, session: session)
		for round in 1...2 {
			let (remote, count) = ReviewAccountFixture.snapshot()
			try expect(remote.settings == web && remote.revision == 9 && count == 2, "Unchanged iOS must not undo later web edits or send an extra PUT (round \(round))")
			for id in ids {
				try expect(app.portableSettings.stations[id] == StationPreference(direction: "SOUTH", view: .family), "Retain the local all-route overlay but honor latest web board metadata")
				try expect(app.portableSettings.widgets.stations[id] == nil, "Honor deleted web widget override")
				try expect(app.portableSettings.transfers.stations[id] == TransferStationPreference(direction: "SOUTH"), "Honor latest web transfer direction")
			}
			try expect(app.settingsSync?.nativeBaseline == app.portableSettings && app.settingsSync?.baseline == web, "Persist separate accepted native and wire baselines")
			if round == 1 {
				app = AppModel(stateDirectory: directory)
				try await reviewAccountSync(app: app, session: session)
			}
		}
		try expect(Set(app.portableSettings.combinedStations[group]?.stationIDs ?? []) == ["602", "603"], "Combined group keeps two permitted members")
		try expect(Set(web.combinedStations[group]?.stationIDs ?? []) == ["602", "603", "njt-lr-30829"], "Wire group retains excluded membership")
		print("PASS: later revision-guarded web edits survive unchanged native sync, relaunch and another sync for station and mixed combined group; no extra PUT")
	}

	@MainActor static func betaAvailabilityRegressions(directory: URL) async throws {
		let previousEndpoint = ProcessInfo.processInfo.environment["SFN_API_BASE_URL"]!
		setenv("SFN_API_BASE_URL", "http://fixture.test/api/v1/", 1)
		defer { setenv("SFN_API_BASE_URL", previousEndpoint, 1) }
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		let hidden = Station(id: "njt-lr-30829", name: "Hidden", borough: "NJ", routes: ["NJT-HBLR"], lat: 40, lon: -74)
		let allowed = Station(id: "602", name: "Allowed", borough: "M", routes: ["1"], lat: 40, lon: -74)
		let catalog = try JSONEncoder().encode([hidden, allowed])
		try catalog.write(to: directory.appendingPathComponent("stations.json"))
		var settings = PortableSettings()
		settings.favorites = [hidden.id, allowed.id]; settings.theme = "hello-kitty"
		settings.widgets.stations[hidden.id] = StationPreference()
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: settings, lastStation: hidden.id))
		let shared = WidgetSharedStore(directory: directory.appendingPathComponent("Widgets"))
		try shared.save(WidgetSharedState(favorites: settings.favorites, stations: [hidden, allowed], widgets: settings.widgets))
		let endpoint = "http://fixture.test/api/v1/"
		let oldStore = OfflineTransitStore(directory: directory.appendingPathComponent("OfflineTransit"))
		let hiddenBoard = Board(station: hidden, generatedAt: Date().timeIntervalSince1970)
		let allowedBoard = Board(station: allowed, generatedAt: Date().timeIntervalSince1970)
		try await oldStore.saveBoard(hiddenBoard, endpoint: endpoint)
		try await oldStore.saveBoard(allowedBoard, endpoint: endpoint)
		try shared.saveBoard(hiddenBoard, endpoint: endpoint)
		try shared.saveSelection(stationID: hidden.id, location: nil)
		let firstWidget = WidgetSharedStore(directory: shared.directory, betaAvailability: true)
		try expect(try firstWidget.load().favorites == [allowed.id] && firstWidget.selection() == nil && firstWidget.board(stationID: hidden.id, endpoint: endpoint) == nil, "Widget-only launch rejects old App Group state before app migration")
		let model = AppModel(stateDirectory: directory)
		try expect(model.stationID == allowed.id && model.favorites == [allowed.id], "Old hidden station must be removed before startup requests")
		try expect(model.stations.map(\.id) == [allowed.id] && model.themeID == "hello-kitty", "Mixed cached catalog and existing theme migration")
		model.selectStation(hidden.id)
		model.toggleFavorite(hidden.id)
		model.openWidgetURL(URL(string: "subwaynerds://board?station=njt-lr-30829")!)
		try expect(model.stationID == allowed.id && model.favorites == [allowed.id], "Direct selection, favorite and link cannot bypass beta availability")
		FixtureAPI.reset()
		let configuration = URLSessionConfiguration.ephemeral
		configuration.protocolClasses = [FixtureAPI.self]
		let session = URLSession(configuration: configuration)
		defer { session.invalidateAndCancel() }
		model.api = TransitAPI(baseURL: model.baseURL, session: session)
		let catalogPath = "/api/v1/stations", boardPath = "/api/v1/stations/602/board"
		FixtureAPI.set(catalogPath, catalog)
		FixtureAPI.set(boardPath, try JSONEncoder().encode(allowedBoard))
		FixtureAPI.hold(catalogPath); FixtureAPI.hold(boardPath)
		defer { FixtureAPI.release(catalogPath); FixtureAPI.release(boardPath) }
		let foreground = Task { await model.runWhileActive() }
		try await waitFor("catalog and board pending") { FixtureAPI.requests(catalogPath) > 0 && FixtureAPI.requests(boardPath) > 0 }
		FixtureAPI.release(catalogPath); FixtureAPI.release(boardPath)
		try await waitFor("mixed catalog and allowed board") { model.board?.station.id == allowed.id && model.connected }
		try expect(FixtureAPI.requestedPaths().allSatisfy { !$0.contains("njt-lr-") }, "No forbidden fixture request: \(FixtureAPI.requestedPaths())")
		await stop(model, task: foreground, background: false)
		print("Beta fixture requests: \(FixtureAPI.requestedPaths())")
		let reloaded = AppModel(stateDirectory: directory)
		try expect(reloaded.stationID == allowed.id && reloaded.favorites == [allowed.id], "Migration must survive relaunch")
		try expect(try shared.load().favorites == [allowed.id], "App must replace old widget state with sanitized settings")
		try expect(shared.board(stationID: hidden.id, endpoint: endpoint) == nil && shared.selection()?.stationID != hidden.id, "App group migration must physically remove hidden board and selection")
		let oldFile = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("test/fixtures/settings.nerds")
		var root = try JSONSerialization.jsonObject(with: Data(contentsOf: oldFile)) as! [String: Any]
		var oldSettings = root["settings"] as! [String: Any]
		oldSettings["favorites"] = [hidden.id, allowed.id]
		root["settings"] = oldSettings; root["lastStation"] = hidden.id
		let importURL = directory.appendingPathComponent("old.nerds")
		try JSONSerialization.data(withJSONObject: root).write(to: importURL)
		reloaded.previewSettingsFile(importURL)
		let preview = try expectValue(reloaded.pendingSettingsImport, "Old .nerds import preview")
		try expect(preview.settings.favorites == [allowed.id] && preview.settings.theme == "hello-kitty" && preview.lastStation == allowed.id, "Import preview must omit unsupported station and preserve serialized theme")
		try reloaded.importSettings(preview)
		try expect(reloaded.favorites == [allowed.id] && reloaded.stationID == allowed.id && reloaded.themeID == "hello-kitty", "Import accepts projected old settings")
		print("PASS: beta availability removes old NJT station selection, favorites and widget filters while retaining allowed settings")
	}

	@MainActor static func transferFilterRegressions(directory: URL) throws {
		// Failure modes: editing the origin instead of the transfer station, losing
		// board grouping, reseeding independent filters, and failed writes leaking
		// into memory or sync. Navigation must also preserve the originating tab.
		var settings = PortableSettings()
		settings.stations["origin"] = StationPreference(direction: "NORTH", routes: ["A"], view: .service)
		settings.stations["target"] = StationPreference(direction: "SOUTH", routes: ["GS"], view: .family)
		let settingsURL = directory.appendingPathComponent("settings.json")
		try DeviceSettingsStore(fileURL: settingsURL).save(DeviceSettings(settings: settings, lastStation: "origin"))
		let model = AppModel(stateDirectory: directory)
		model.ensureTransferFilter(for: "target")
		try expect(model.transferPreferences.stations.isEmpty, "Shared mode must not create separate entries")
		model.setTransferDirection("NORTH", for: "target")
		model.toggleTransferRoute("S", for: "target")
		try expect(model.stationID == "origin" && model.preference == settings.stations["origin"], "Transfer edits must leave the selected origin board unchanged")
		try expect(model.stationPreferences["target"] == StationPreference(direction: "NORTH", routes: [], view: .family), "Shared transfer edits must normalize aliases and preserve target grouping")
		model.toggleTransferRoute("Q", for: "target")
		model.setSeparateTransferFilters(true)
		model.ensureTransferFilter(for: "target")
		try expect(model.transferPreferences.stations["target"] == TransferStationPreference(direction: "NORTH", routes: ["Q"]), "First separate use must copy and persist target board filters")
		let seeded = AppModel(stateDirectory: directory)
		try expect(seeded.transferPreferences == model.transferPreferences, "The first-use copy must survive relaunch without an edit")
		model.setTransferDirection("SOUTH", for: "target")
		model.clearTransferRoutes(for: "target")
		let independent = model.transferPreferences.stations["target"]
		model.setSeparateTransferFilters(false)
		model.setTransferDirection("ALL", for: "target")
		try expect(model.transferPreferences.stations["target"] == independent && model.stationPreferences["target"]?.routes == ["Q"], "Shared edits must retain inactive independent filters")
		model.setSeparateTransferFilters(true)
		model.ensureTransferFilter(for: "target")
		try expect(model.transferFilter(for: "target") == independent, "Re-enabling separate filters must restore instead of reseed")
		model.resetTransferFilters(for: "target")
		try expect(model.transferFilter(for: "target") == TransferStationPreference() && model.stationPreferences["target"]?.view == .family && model.stationPreferences["target"]?.routes == ["Q"], "Separate reset must leave board filters and grouping intact")
		let beforeFailure = model.portableSettings
		let backupURL = directory.appendingPathComponent("settings-backup.json")
		try FileManager.default.moveItem(at: settingsURL, to: backupURL)
		try FileManager.default.createDirectory(at: settingsURL, withIntermediateDirectories: false)
		model.setTransferDirection("SOUTH", for: "target")
		try expect(model.portableSettings == beforeFailure && model.settingsError != nil, "A failed transfer save must roll back the in-memory value")
		model.setSeparateTransferFilters(false)
		try expect(model.portableSettings == beforeFailure, "A failed mode toggle must roll back too")
		try FileManager.default.removeItem(at: settingsURL)
		try FileManager.default.moveItem(at: backupURL, to: settingsURL)
		let fixtureURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("test/fixtures/transfers.nerds")
		let imported = try NerdsSettingsFile.decode(Data(contentsOf: fixtureURL))
		try model.importSettings(imported)
		try expect(AppModel(stateDirectory: directory).portableSettings == imported.settings, "Imported v5 filters must survive relaunch")
		let ride = ActiveRide(tripKey: "existing-ride", boardingStationID: "origin", startedAt: 1)
		model.activeRide = ride
		model.selectedTab = 1
		model.selectStation("target", switchTab: false)
		try expect(model.selectedTab == 1 && model.stationID == "target", "Opening a transfer board must preserve its originating tab")
		try expect(model.activeRide == ride, "Opening a transfer board must preserve the existing active ride and boarding station")
		model.selectStation("target", switchTab: false)
		try expect(model.selectedTab == 1, "Opening the already-selected transfer station must preserve the tab too")
		print("PASS: target-station transfer filters, first-use persistence, mode restoration, alias toggling, write rollback, v5 import, and originating tab preservation")
	}

	@MainActor static func transferBoardingRegressions(directory: URL) async throws {
		// A captured nil origin must stay nil even if the board visited from a transfer
		// now contains that same train. An explicit earlier origin must still win.
		let model = AppModel(stateDirectory: directory)
		let key = "transfer-boarding-trip"
		let captured = model.boardOrigin(forTrip: key)
		try expect(captured == nil, "This scenario begins without an origin-board departure")
		let target = Station(id: "target", name: "Transfer station", borough: "M", routes: ["Q"], lat: 40.7, lon: -74)
		let original = Station(id: "origin", name: "Original station", borough: "M", routes: ["Q"], lat: 40.8, lon: -74)
		let now = Date().timeIntervalSince1970
		let departure = Departure(key: "transfer-row", tripKey: key, route: "Q", destination: "Uptown", direction: "NORTH", stopId: "targetN", partId: "target", area: "", time: now + 120, pattern: "Local", patternSource: "feed", location: "", feed: "nqrw", timestamp: now)
		model.stationID = target.id
		model.board = Board(station: target, generatedAt: now, departures: [departure])
		await model.saveTripOffline(key, detail: nil, origin: captured, inferFromBoard: false)
		try expect(await model.cachedTrip(key) == nil && model.offlineActionError != nil, "Saving with captured absence must not borrow a later board departure")
		await model.startRide(key, detail: nil, origin: captured, inferFromBoard: false)
		try expect(model.activeRide?.tripKey == key && model.activeRide?.boardingStationID == nil, "Starting a ride with captured absence must not assign the transfer station")
		await model.endRide()
		let explicit = DepartureOrigin(station: original, departure: departure, cached: false)
		await model.startRide(key, detail: nil, origin: explicit, inferFromBoard: false)
		try expect(model.activeRide?.boardingStationID == original.id, "An explicit original boarding station must survive visiting another board")
		await model.endRide()
		print("PASS: transfer board visits preserve both an explicit boarding origin and a captured missing origin")
	}

	@MainActor static func combinedRegressions(directory: URL) async throws {
		// Failure modes: synthetic network requests, collapsed boarding opportunities,
		// lost physical ride origin, a failed member replacing the entire board, and
		// hidden aliases that cannot be enabled again after import.
		setenv("SFN_DISABLE_LOCATION", "1", 1)
		setenv("SFN_API_BASE_URL", "https://fixture.test/subwaysForNerds/api/v1/", 1)
		setenv("SFN_SIMULATE_OUTAGE", "0", 1)
		URLProtocol.registerClass(FixtureAPI.self)
		defer { URLProtocol.unregisterClass(FixtureAPI.self) }
		FixtureAPI.reset()
		let api = "/subwaysForNerds/api/v1/"
		let id = "combined:6d9542db-9ab7-422e-9548-fd66c1d4a384"
		let stations = [Station(id: "628", name: "Fulton St", borough: "M", routes: ["A"], lat: 40.71, lon: -74.01), Station(id: "624", name: "World Trade Center", borough: "M", routes: ["A"], lat: 40.71, lon: -74.01)]
		let now = Date().timeIntervalSince1970
		let boards = stations.enumerated().map { index, station in
			Board(station: station, generatedAt: now, sources: [SourceState(id: "ace", timestamp: now)], departures: [Departure(key: "same", tripKey: "same-trip", route: "A", destination: "Uptown", direction: "NORTH", stopId: station.id, partId: station.id, area: "", time: now + Double(index + 1) * 120, pattern: "Local", patternSource: "feed", location: "", feed: "ace", timestamp: now)])
		}
		FixtureAPI.set(api + "stations", try JSONEncoder().encode(stations))
		// The second member only has a saved board; its request deliberately fails.
		FixtureAPI.set(api + "stations/628/board", try JSONEncoder().encode(boards[0]))
		var settings = PortableSettings()
		settings.combinedStations[id] = CombinedStation(name: "Downtown", stationIDs: ["628", "624"])
		settings.stations["628"] = StationPreference(routes: ["C"], view: .service)
		settings.offline.nearbyRadiusFeet = 0
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: directory.appendingPathComponent("stations.json"))
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: settings, lastStation: id))
		let cache = OfflineTransitStore(directory: directory.appendingPathComponent("OfflineTransit", isDirectory: true))
		try await cache.saveBoard(boards[1], endpoint: "https://fixture.test/subwaysForNerds/api/v1/")
		let model = AppModel(stateDirectory: directory)
		let task = Task { await model.runWhileActive() }
		try await waitFor("combined partial board", timeout: 1000) { model.combinedBoard?.board.departures.count == 2 && model.combinedBoard?.members.contains { $0.station.id == "624" && $0.error != nil } == true }
		try expect(FixtureAPI.requests(api + "stations/" + id + "/board") == 0, "Combined IDs must never reach the server")
		try expect(model.preference.routes.isEmpty && model.preference.view == .direction, "Groups use independent defaults")
		let snapshot = try expectValue(model.combinedBoard, "Combined snapshot exists")
		try expect(snapshot.cachedDepartureKeys.count == 1 && !model.boardIsCached, "Partial cache is tracked per member")
		let key = try expectValue(snapshot.origins.first { $0.value.station.id == "624" }?.key, "Second boarding origin exists")
		let origin = try expectValue(model.departureOrigin(key), "Presentation key resolves its physical origin")
		await model.startRide("same-trip", detail: nil, origin: origin)
		try expect(model.activeRide?.boardingStationID == "624", "Ride boards the selected physical member")
		let backgroundMember = Station(id: "background", name: "Background member", borough: "M", routes: ["A"], lat: 41, lon: -74)
		model.stations.append(backgroundMember)
		FixtureAPI.set(api + "stations/background/board", try JSONEncoder().encode(Board(station: backgroundMember, generatedAt: now)))
		var expanded = model.portableSettings
		expanded.combinedStations[id]?.stationIDs.append(backgroundMember.id); expanded.favorites = [id]
		try model.acceptSettings(expanded, sync: nil)
		model.selectStation("628")
		try await waitFor("favorite group member shared cache", timeout: 1000) { model.widgetStore?.board(stationID: "background", endpoint: model.endpoint) != nil }
		model.selectStation(id)
		await model.loadCachedBoard(id)
		model.setHiddenLines(["A"])
		try expect(model.displayBoard?.departures.isEmpty == true && model.activeRide != nil, "Global hiding preserves the active ride")
		var aliases = model.portableSettings; aliases.hiddenRoutes = ["6X"]
		try model.acceptSettings(aliases, sync: nil)
		model.setLine("6", enabled: true)
		try expect(model.hiddenRoutes.isEmpty, "Enabling a parent removes imported express aliases")
		try model.deleteCombinedStation(id)
		try expect(stations.contains { $0.id == model.stationID } && model.activeRide?.boardingStationID == "624", "Deleting a selected group falls back without losing its ride")
		await stop(model, task: task, background: true)
		print("PASS: combined boards use real member requests, preserve separate cached boarding opportunities and ride origins, and recover after deletion or line changes")
	}

	@MainActor static func settle() async throws {
		for _ in 0..<20 { await Task.yield() }
		try await Task.sleep(for: .milliseconds(20))
	}

	@MainActor static func locationRegressions(directory: URL, stations: [Station]) async throws {
		setenv("SFN_DISABLE_LOCATION", "0", 1)
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: directory.appendingPathComponent("stations.json"))
		var settings = PortableSettings(); settings.favorites = ["far", "near"]
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: settings, lastStation: "far"))
		let source = LocationSequence()
		let model = AppModel(stateDirectory: directory, locationRequest: { try await source.locate() })
		let foreground = Task { await model.runWhileActive() }
		for _ in 0..<100 where source.requests == 0 { try await Task.sleep(for: .milliseconds(10)) }
		let nearby = Task { await model.locateNearby() }
		try await waitForStation("near", in: model)
		await nearby.value
		try expect(source.requests == 1 && model.nearbyLocation != nil && model.locationError == nil, "Startup, nearby search, and widget refresh must share an in-flight location request")
		model.selectStation("near")
		source.location = CLLocation(latitude: 40.90, longitude: -73.90)
		await model.refreshWidgetLocation()
		let shared = try model.widgetStore!.load()
		try expect(shared.appLocation?.latitude == 40.90 && model.stationID == "near", "Moving must refresh widget coordinates without redirecting a manual board selection")
		await stop(model, task: foreground, background: true)
		let requests = source.requests
		await model.refreshWidgetLocation()
		try expect(source.requests == requests, "Background app must not poll for widget location")
		let invalid = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 40.9, longitude: -73.9), altitude: 0, horizontalAccuracy: -1, verticalAccuracy: -1, timestamp: .now)
		let stale = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 40.9, longitude: -73.9), altitude: 0, horizontalAccuracy: 20, verticalAccuracy: 20, timestamp: Date().addingTimeInterval(-3600))
		try expect(!AppModel.usableLocation(invalid) && !AppModel.usableLocation(stale), "Invalid or stale GPS fixes must not select the wrong favorite")
		source.location = stale
		await model.locateNearby()
		try expect(model.locationError != nil && model.nearbyLocation == nil && model.stationID == "near", "A stale location response must clear old nearby distances, report a failure, and preserve the selected board")
		let unchanged = try model.widgetStore!.load().appLocation
		try expect(unchanged == shared.appLocation, "A stale location response must not replace the widget's newer fix")
		print("PASS: concurrent location requests coalesce, foreground movement updates widgets without navigation, and stale GPS fixes are rejected")
	}

	@MainActor static func selectionRegressions(directory: URL, stations: [Station]) async throws {
		// Failure modes: empty favorites gating GPS, radius ignored, incomplete widget
		// catalogs, lost nonfavorite cache, late GPS navigation, and partial rollback.
		setenv("SFN_DISABLE_LOCATION", "0", 1)
		let configuration = URLSessionConfiguration.ephemeral
		configuration.protocolClasses = [StalledAPI.self]
		let session = URLSession(configuration: configuration)
		defer { session.invalidateAndCancel() }
		for mode in [StationSelection.Mode.closest, .nearbyFavorite] {
			let folder = directory.appendingPathComponent(mode.rawValue)
			try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
			try JSONEncoder().encode(stations).write(to: folder.appendingPathComponent("stations.json"))
			var settings = PortableSettings()
			settings.favorites = mode == .closest ? [] : ["far"]
			settings.stationSelection = StationSelection(mode: mode, radiusFeet: 1)
			try DeviceSettingsStore(fileURL: folder.appendingPathComponent("settings.json")).save(DeviceSettings(settings: settings, lastStation: "far"))
			// Legacy board files only migrate for production; this endpoint gets an endpoint-scoped cache.
			let cached = Board(station: stations[1], generatedAt: 123, departures: [])
			try await OfflineTransitStore(directory: folder.appendingPathComponent("OfflineTransit", isDirectory: true)).saveBoard(cached, endpoint: ProcessInfo.processInfo.environment["SFN_API_BASE_URL"]!)
			let source = LocationSequence()
			let model = AppModel(stateDirectory: folder, locationRequest: { try await source.locate() })
			model.api = TransitAPI(baseURL: model.baseURL, session: session)
			let foreground = Task { await model.runWhileActive() }
			try await waitForStation("near", in: model)
			// Legacy board files are imported into the offline store, which restores asynchronously.
			try await waitFor { model.board?.station.id == "near" }
			try expect(source.requests > 0 && model.boardIsCached && model.board?.station.id == "near", "Automatic selection must open the nonfavorite cached board")
			let shared = try model.widgetStore!.load()
			try expect(shared.stations == stations && shared.stationSelection == settings.stationSelection, "Widgets must receive the full catalog and app selection preferences")
			try expect(shared.selectedStation(location: nil, previous: "far")?.id == "near", "Widgets following the app must select a nonfavorite using the shared location")
			let requests = source.requests
			await model.refreshWidgetLocation()
			try expect(source.requests > requests, "Foreground widget location refresh must work without favorites in closest mode")
			await stop(model, task: foreground, background: true)
			let restored = AppModel(stateDirectory: folder)
			try await waitFor("widget board share") { restored.widgetStore!.board(stationID: "near", endpoint: restored.endpoint) != nil }
			try expect(restored.widgetStore!.board(stationID: "near", endpoint: restored.endpoint)?.generatedAt == 123, "Relaunch must share the selected nonfavorite board cache with widgets")
			var override = WidgetStationSelection()
			override.followApp = false
			override.selection = StationSelection(mode: .favorite, radiusFeet: 1)
			restored.setWidgetStationSelection(override)
			let independent = try restored.widgetStore!.load()
			try expect(independent.selectedStation(location: shared.appLocation, previous: "near")?.id == (mode == .closest ? nil : "far"), "Independent widget selection must override app closest selection")
			override.followApp = true
			restored.setWidgetStationSelection(override)
			let following = try restored.widgetStore!.load()
			try expect(following.selectedStation(location: shared.appLocation, previous: "far")?.id == "near" && following.widgets.stationSelection.selection == override.selection, "Following the app must preserve the stored independent override")
			restored.setDistanceUnit(.km)
			restored.setTimeFormat(.twentyFourHour)
			let units = UnitPreferences(distance: .km, time: .twentyFourHour)
			try expect(restored.units == units && AppModel(stateDirectory: folder).units == units, "Unit preferences must survive relaunch")
			try expect(try restored.widgetStore!.load().units == units, "Widget sharing must receive both unit preferences")
			let before = restored.portableSettings
			let widgetBefore = try restored.widgetStore!.load()
			let settingsURL = folder.appendingPathComponent("settings.json")
			let savedURL = folder.appendingPathComponent("settings.saved")
			try FileManager.default.moveItem(at: settingsURL, to: savedURL)
			try FileManager.default.createDirectory(at: settingsURL, withIntermediateDirectories: false)
			restored.setStationSelection(StationSelection(mode: .favorite, radiusFeet: 26400))
			try expect(restored.portableSettings == before && restored.settingsError != nil, "Failed station preference save must roll back")
			override.followApp = false
			restored.setWidgetStationSelection(override)
			try expect(restored.portableSettings == before && restored.settingsError != nil, "Failed widget override save must roll back")
			restored.toggleFavoriteCar("nyct:R160:001")
			try expect(restored.portableSettings == before && restored.settingsError != nil, "Failed car favorite save must roll back")
			restored.toggleFavoriteConsist(["nyct:R160:001", "nyct:R160:002"])
			try expect(restored.portableSettings == before && restored.settingsError != nil, "Failed consist favorite save must roll back")
			restored.setTrainMatch(.anyCar)
			try expect(restored.portableSettings == before && restored.settingsError != nil, "Failed matching preference save must roll back")
			restored.setDistanceUnit(.mi)
			restored.setTimeFormat(.twelveHour)
			try expect(restored.portableSettings == before && restored.settingsError != nil, "Failed unit preference saves must roll back")
			try expect(try restored.widgetStore!.load() == widgetBefore, "Failed preference writes must not publish partial widget settings")
			try FileManager.default.removeItem(at: settingsURL)
			try FileManager.default.moveItem(at: savedURL, to: settingsURL)
			try expect(AppModel(stateDirectory: folder).portableSettings == before, "Failed new preferences must remain rolled back after relaunch")
		}
		// Explicitly choosing the already displayed station must also beat pending GPS.
		let raceFolder = directory.appendingPathComponent("closest")
		let source = LocationSequence()
		let race = AppModel(stateDirectory: raceFolder, locationRequest: { try await source.locate() })
		race.api = TransitAPI(baseURL: race.baseURL, session: session)
		race.selectStation("far")
		race.suspend(background: true)
		let foreground = Task { await race.runWhileActive() }
		for _ in 0..<100 where source.requests == 0 { try await Task.sleep(for: .milliseconds(10)) }
		try expect(source.requests > 0, "Race regression must have an in-flight GPS request")
		race.selectStation("far")
		await race.refreshWidgetLocation()
		try await Task.sleep(for: .milliseconds(50))
		try expect(race.stationID == "far", "A manual choice of the current station must win over pending automatic GPS selection")
		await stop(race, task: foreground, background: true)
		print("PASS: closest without favorites, one-foot nearby fallback, widget overrides/full catalog/nonfavorite cache, pending GPS navigation, units relaunch/sharing, and new-preference write rollback")
	}

	@MainActor static func lockedFleetUpgrade(directory: URL) async throws {
		let settingsURL = directory.appendingPathComponent("settings.json")
		let backupURL = settingsURL.appendingPathExtension("backup")
		let endpoint = ProcessInfo.processInfo.environment["SFN_API_BASE_URL"]!
		let earlier = Date().timeIntervalSince1970 - 8 * 3600
		let station = Station(id: "602", name: "Fixture station", borough: "M", lat: 40.7, lon: -74)
		var settings = PortableSettings()
		settings.favorites = [station.id]
		settings.trainFavorites.cars = ["nyct:R211A:4149"]
		settings.offline = OfflinePreferences(retentionHours: 24, storageLimitMiB: 250)
		try DeviceSettingsStore(fileURL: settingsURL).save(DeviceSettings(settings: settings, lastStation: station.id))
		let transitDirectory = directory.appendingPathComponent("OfflineTransit")
		let store = OfflineTransitStore(directory: transitDirectory, clock: { earlier })
		try await store.saveBoard(Board(station: station, generatedAt: earlier, departures: []), endpoint: endpoint)
		try await store.saveTrip(TripDetail(train: Train(key: "automatic", feed: "gtfs", tripId: "automatic", route: "1", destination: "Fixture", direction: "NORTH", timestamp: earlier, stops: [])), endpoint: endpoint)
		let widget = WidgetSharedStore(directory: directory.appendingPathComponent("Widgets"))
		try widget.save(WidgetSharedState(favorites: settings.favorites, stations: [station], endpoint: endpoint, offline: settings.offline))
		func files(in folder: URL) throws -> [URL] {
			let items = try expectValue(FileManager.default.enumerator(at: folder, includingPropertiesForKeys: [.isRegularFileKey]), "Retained files must be readable before the locked launch")
			var files: [URL] = []
			for case let url as URL in items {
				if try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true { files.append(url) }
			}
			return files
		}
		let retained = [settingsURL, backupURL] + (try files(in: transitDirectory)) + (try files(in: widget.directory))
		let original = try retained.map { try Data(contentsOf: $0) }
		let fleet = directory.appendingPathComponent("FleetDownload")
		try FileManager.default.createDirectory(at: fleet, withIntermediateDirectories: false)

		for url in [settingsURL, backupURL] {
			try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: url.path)
		}
		let locked = AppModel.start(protectedDataAvailable: false, stateDirectory: directory)
		for url in [settingsURL, backupURL] {
			try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
		}
		try expect(locked == nil, "A locked wake must defer the app model before it can apply fallback limits or write settings and widgets")
		try expect(try retained.map { try Data(contentsOf: $0) } == original, "The locked wake must leave retained files byte-for-byte intact")

		let app = try expectValue(AppModel.start(protectedDataAvailable: true, stateDirectory: directory), "First unlock must start the model in the same process")
		try await waitFor("offline data restored after first unlock") { app.offlineUsage != nil }
		try expect(app.portableSettings == settings, "Unlock must load the saved favorites, 24-hour retention, and 250 MiB budget")
		try expect(app.board?.station.id == station.id && app.offlineUsage?.boardCount == 1, "An eight-hour-old automatic board must survive the upgrade")
		try expect(await app.cachedTrip("automatic") != nil, "An eight-hour-old automatic trip must survive the upgrade")
		try expect(try Data(contentsOf: settingsURL) == original[0], "Unlock and fleet cleanup must not rewrite settings")
		try expect(try widget.load().favorites == settings.favorites && widget.load().offline == settings.offline, "Widget publication must use restored favorites and limits")
		try expect(!FileManager.default.fileExists(atPath: fleet.path), "First unlock must retry fleet cleanup")
		app.toggleFavorite("103")
		let edited = try expectValue(try DeviceSettingsStore(fileURL: settingsURL).load(), "Settings must remain readable after a post-unlock edit")
		try expect(edited.settings.favorites == [station.id, "103"] && edited.settings.trainFavorites == settings.trainFavorites && edited.settings.offline == settings.offline,
			"An edit after unlock must preserve the previously saved favorites and cache limits")
		print("PASS: locked upgrade defers writes and eviction, then restores nondefault limits, favorites, automatic transit, and widgets")
	}

	@MainActor static func residualFleetStorage(directory: URL) async throws {
		let fleet = directory.appendingPathComponent("FleetDownload")
		let staging = directory.appendingPathComponent("sfn-fleet-\(UUID())")
		for (folder, count) in [(fleet, 2048), (staging, 1024)] {
			try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
			try Data(count: count).write(to: folder.appendingPathComponent("archive.partial"))
		}
		try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: fleet.path)
		defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fleet.path) }
		let app = AppModel(stateDirectory: directory)
		await app.refreshSystemStatus()
		let pending = try expectValue(app.systemStatus?.storage, "Storage measurement must complete with leftover fleet files")
		let otherCache = pending.transitCacheBytes + pending.catalogBytes + pending.widgetCacheBytes + pending.urlCacheBytes
		try expect(pending.legacyFleetCacheBytes == 3072 && pending.cacheBytes == otherCache + 3072, "Cache storage must include the protected pack and matching staging files while cleanup is blocked")
		try expect(pending.totalAppBytes == pending.appBundleBytes + pending.settingsBytes + otherCache + 3072, "Total app storage must include the residual fleet bytes")
		try expect(pending.legacyFleetCleanupPending, "Storage status must show cleanup is still pending")

		try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fleet.path)
		await app.refreshSystemStatus()
		let cleared = try expectValue(app.systemStatus?.storage, "Storage measurement must refresh after a retry")
		try expect(cleared.legacyFleetCacheBytes == 0 && !cleared.legacyFleetCleanupPending, "A successful retry must clear the residual count and pending status")
		try expect(!FileManager.default.fileExists(atPath: fleet.path) && !FileManager.default.fileExists(atPath: staging.path), "The retry must remove both owned targets")
		print("PASS: failed fleet cleanup keeps partial bytes in storage totals, and refresh retries cleanup")
	}

	@MainActor static func offlineRegressions(directory: URL) async throws {
		// Failure modes: snapshots not saved before an outage, cache lost when the
		// connection drops on the same endpoint, ride or saved trips lost on relaunch,
		// offline times shown as live, a recovered connection not refreshing, unchanged
		// responses renewing source age, nearby boards chosen by GPS instead of the viewed
		// station, ride links changing the selected station, and silent save failures.
		setenv("SFN_DISABLE_LOCATION", "1", 1)
		setenv("SFN_API_BASE_URL", "https://\(FixtureAPI.host)/subwaysForNerds/api/v1/", 1)
		setenv("SFN_SIMULATE_OUTAGE", "0", 1)
		URLProtocol.registerClass(FixtureAPI.self)
		defer { URLProtocol.unregisterClass(FixtureAPI.self); setenv("SFN_SIMULATE_OUTAGE", "0", 1) }
		FixtureAPI.reset()
		let api = "/subwaysForNerds/api/v1/"
		let viewed = Station(id: "viewed", name: "Viewed", borough: "M", routes: ["A"], lat: 40.7500, lon: -73.9900)
		let close = Station(id: "close", name: "Close", borough: "M", routes: ["A"], lat: 40.7530, lon: -73.9900) // ~1,090 ft
		let far = Station(id: "far", name: "Far", borough: "M", routes: ["A"], lat: 40.7700, lon: -73.9900) // ~7,300 ft
		let start = Date().timeIntervalSince1970
		func departure(_ key: String, _ direction: String, minutes: Double, source: TimeInterval) -> Departure {
			Departure(key: key + "@viewed", tripKey: key, route: "A", destination: direction == "NORTH" ? "Uptown" : "Downtown", direction: direction, stopId: "A1", partId: "A1", area: "Track 1", time: start + minutes * 60, pattern: "Local", patternSource: "feed", location: "At Earlier", feed: "ace", timestamp: source, onward: [OnwardStop(stationId: "close", stopId: "A2", name: "Close", time: start + minutes * 60 + 120)])
		}
		func board(_ station: Station, source: TimeInterval) -> Data {
			let departures = station.id == "viewed" ? [departure("t1", "NORTH", minutes: 5, source: source), departure("t2", "NORTH", minutes: 9, source: source), departure("t3", "NORTH", minutes: 14, source: source), departure("t4", "SOUTH", minutes: 7, source: source)] : []
			return try! JSONEncoder().encode(Board(station: station, generatedAt: start, sources: [SourceState(id: "ace", timestamp: source, fetchedAt: source)], departures: departures))
		}
		func trip(_ key: String, minutes: Double, source: TimeInterval) -> Data {
			let train = Train(key: key, feed: "ace", tripId: key, route: "A", destination: "Uptown", direction: "NORTH", trainId: "A 1200", assigned: true, timestamp: source, position: TrainPosition(stopId: "A0", name: "Earlier", timestamp: source),
				stops: [StopPrediction(id: "A1", name: "Viewed", stationId: "viewed", arrival: start + minutes * 60), StopPrediction(id: "A2", name: "Close", stationId: "close", arrival: start + minutes * 60 + 120), StopPrediction(id: "A3", name: "Far", stationId: "far", arrival: start + minutes * 60 + 600)],
				consist: Consist(cars: [ConsistCar(number: "1234", type: "R46")], updatedAt: source, fetchedAt: source))
			return try! JSONEncoder().encode(TripDetail(train: train, raw: .object(["source": .string("fixture")])))
		}
		let source = start - 20
		FixtureAPI.set(api + "stations", try JSONEncoder().encode([viewed, close, far]))
		for station in [viewed, close, far] { FixtureAPI.set(api + "stations/\(station.id)/board", board(station, source: source)) }
		for (key, minutes) in [("t1", 5.0), ("t2", 9.0), ("t3", 14.0), ("t4", 7.0)] { FixtureAPI.set(api + "trips?key=\(key)", trip(key, minutes: minutes, source: source)) }
		try await automaticClearFetchRegressions(directory: directory.appendingPathComponent("clear-fetch"), stations: [viewed, close, far],
			board: JSONDecoder().decode(Board.self, from: board(viewed, source: source)),
			details: ["t1": JSONDecoder().decode(TripDetail.self, from: trip("t1", minutes: 5, source: source)),
				"t2": JSONDecoder().decode(TripDetail.self, from: trip("t2", minutes: 9, source: source))])

		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try JSONEncoder().encode([viewed, close, far]).write(to: directory.appendingPathComponent("stations.json"))
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: PortableSettings(), lastStation: "viewed"))
		let model = AppModel(stateDirectory: directory)
		let endpoint = model.endpoint
		var foreground = Task { await model.runWhileActive() }
		let store = try expectValue(model.transitStore, "The offline store must open")
		let expectedTrips = ["t1", "t2", "t4"]
		try await waitFor("viewed board snapshots", timeout: 1000) {
			guard model.boardSavedAt != nil,
			      await store.board(stationID: "viewed", endpoint: endpoint) != nil else { return false }
			let completeTrips = await store.cachedTrips(endpoint: endpoint).filter(\.isComplete)
			return completeTrips.map(\.tripKey).sorted() == expectedTrips
		}
		let wanted = model.trackedFetches.compactMap { target -> String? in
			if case let .trip(key) = target { return key }
			return nil
		}
		try expect(wanted == expectedTrips, "Two full trips per line and direction must be chosen, got \(wanted)")
		try await waitFor("nearby board", timeout: 1000) { FixtureAPI.requests(api + "stations/close/board") > 0 }
		for _ in 0..<100 { if await store.board(stationID: "close", endpoint: endpoint) != nil { break }; try await Task.sleep(for: .milliseconds(10)) }
		try expect(await store.board(stationID: "close", endpoint: endpoint)?.viewedStationID == "viewed", "Boards near the viewed station must be cached with their viewed station")
		try expect(FixtureAPI.requests(api + "stations/far/board") == 0, "Stations beyond the radius of the viewed station must not be fetched")
		try expect(FixtureAPI.requests(api + "trips?key=t3") == 0, "Only the configured number of next trips per line and direction may be fetched automatically")
		print("PASS: the viewed board, its next trips per line and direction, and boards near the viewed station are saved while connected")

		await model.saveTripOffline("t3", detail: nil)
		try expect(model.savedTrips.first { $0.tripKey == "t3" }?.isComplete == false, "Saving an unloaded train must keep a labeled partial trip from the board")
		model.openTrip("t1")
		try expect(await model.refreshTrip("t1") == .completed, "An explicit trip refresh completes while connected")
		let t1 = try expectValue(model.liveTrips["t1"]?.detail, "Open train details keep the fetched trip in memory")
		await model.saveTripOffline("t1", detail: t1)
		model.closeTrip("t1")
		try expect(model.liveTrips["t1"] == nil, "Closing train details drops their in-memory copy")
		try expect(model.isTripSaved("t1") && model.savedTrips.first { $0.tripKey == "t1" }?.isComplete == true, "Saving a loaded train must keep its full details")
		await model.startRide("t2", detail: nil)
		try expect(model.activeRide?.tripKey == "t2" && model.activeRide?.boardingStationID == "viewed" && model.activeRideTrip?.isComplete == true && !model.isTripSaved("t2"), "I'm on this train must follow one ride without adding it to saved trains")
		print("PASS: Save trip offline keeps full or partial trips, separate from the one active ride")

		await model.setSimulatedOutage(true)
		try expect(!model.connected && model.endpoint == endpoint, "A simulated outage must keep the same endpoint")
		await model.refreshBoard()
		try expect(model.board?.station.id == "viewed" && model.boardIsCached && model.boardError == nil, "An outage must keep the viewed board in offline mode without a redundant error, got \(model.boardError ?? "nil")")
		// BoardView labels cached boards with its offline estimate card, not boardError.
		let boardEstimate = OfflineDisplay.estimateLabel(timestamp: model.board.flatMap(AppModel.predictionSourceTimestamp), now: model.now, preferences: model.offlinePreferences)
		try expect(boardEstimate.hasPrefix("Offline estimate"), "The cached board must have an offline estimate label, got \(boardEstimate)")
		try expect(model.boardSavedAt != nil, "A board saved while live must say it was saved, not 'not saved offline', after the connection drops")
		let clock = ContinuousClock()
		let started = clock.now
		try expect(await model.refreshTrip("t1") == .paused && clock.now - started < .seconds(1), "Explicit requests return promptly without a connection")
		let cachedDeparture = try expectValue(model.board?.departures.first { $0.tripKey == "t1" }, "The cached board must keep t1")
		let estimate = OfflineDisplay.countdown(departure: cachedDeparture, now: Date().timeIntervalSince1970, cached: true, preferences: model.offlinePreferences)
		try expect(estimate.unit == "min", "A fresh saved prediction counts down as an offline estimate, got \(estimate)")
		let outageRequests = FixtureAPI.requests(api + "stations/viewed/board")
		await stop(model, task: foreground, background: true)

		model.toggleFavorite("viewed")
		model.toggleFavoriteCar("nyct:R46:1234")
		let settingsBeforeUpgrade = model.portableSettings
		let settingsURL = directory.appendingPathComponent("settings.json")
		let settingsBytes = try Data(contentsOf: settingsURL)
		let oldFleet = directory.appendingPathComponent("FleetDownload", isDirectory: true)
		try FileManager.default.createDirectory(at: oldFleet, withIntermediateDirectories: true)
		try Data("legacy pointer".utf8).write(to: oldFleet.appendingPathComponent("active.json"))
		try Data("partial replacement".utf8).write(to: oldFleet.appendingPathComponent("archive.partial"))

		setenv("SFN_SIMULATE_OUTAGE", "1", 1)
		let relaunched = AppModel(stateDirectory: directory)
		try expect(!FileManager.default.fileExists(atPath: oldFleet.path), "Upgrade must remove the legacy fleet directory even while offline")
		try expect(try Data(contentsOf: settingsURL) == settingsBytes && relaunched.portableSettings == settingsBeforeUpgrade, "Upgrade must preserve settings and favorites")
		try expect(relaunched.endpoint == endpoint && !relaunched.connected, "Relaunching during an outage keeps the endpoint and reports no connection")
		foreground = Task { await relaunched.runWhileActive() }
		try await waitFor("restored ride", timeout: 300) { relaunched.activeRide != nil && relaunched.board != nil && relaunched.savedTrips.count == 2 }
		try expect(relaunched.activeRide?.tripKey == "t2" && relaunched.activeRideTrip?.isComplete == true, "The active ride and its snapshot must survive relaunch")
		try expect(Set(relaunched.savedTrips.map(\.tripKey)) == ["t1", "t3"], "Saved trains must survive relaunch")
		try expect(relaunched.boardIsCached && relaunched.boardSavedAt != nil && relaunched.board?.station.id == "viewed", "The viewed board must restore from the offline store")
		let savedT4 = try expectValue(await relaunched.cachedTrip("t4"), "Automatic next-trip snapshots must survive relaunch")
		try expect(savedT4.isComplete && OfflineDisplay.estimateLabel(timestamp: savedT4.sourceTimestamp, now: Date().timeIntervalSince1970, preferences: relaunched.offlinePreferences).hasPrefix("Offline estimate"), "Saved trips must be labeled offline estimates with their source age")
		try await Task.sleep(for: .milliseconds(300))
		try expect(FixtureAPI.requests(api + "stations/viewed/board") == outageRequests, "No requests may reach the server during an outage")
		let rideURL = try expectValue(URL(string: "subwaynerds://ride?key=t2"), "ride link")
		relaunched.openWidgetURL(rideURL)
		try expect(relaunched.openTripKey == "t2" && relaunched.stationID == "viewed", "A ride link must open its trip without changing the selected station")
		print("PASS: an outage on the same endpoint keeps the board, ride, saved and automatic trips across relaunch with offline labels")
		print("PASS: fleet upgrade cleanup removes the installed pointer and partial while keeping settings and offline transit")

		let savedBefore = try expectValue(await store.board(stationID: "viewed", endpoint: endpoint)?.savedAt, "saved board time")
		await relaunched.setSimulatedOutage(false)
		try await waitFor("recovery refresh", timeout: 500) { relaunched.connected && !relaunched.boardIsCached }
		try expect(relaunched.boardError == nil && !relaunched.boardIsCached, "Reconnecting must replace offline estimates with live data")
		let reopened = OfflineTransitStore(directory: directory.appendingPathComponent("OfflineTransit", isDirectory: true))
		try expect(await reopened.board(stationID: "viewed", endpoint: endpoint)?.savedAt == savedBefore, "An unchanged response must not renew the saved source snapshot")
		FixtureAPI.set(api + "stations/viewed/board", board(viewed, source: source + 15))
		await relaunched.refreshBoard()
		try expect((await reopened.board(stationID: "viewed", endpoint: endpoint)?.sourceTimestamp ?? 0) >= source + 15, "Newer source data must replace the saved board")
		print("PASS: reconnecting refreshes immediately, unchanged responses keep their source age, and newer data replaces snapshots")

		await relaunched.removeSavedTrip("t3")
		try expect(!relaunched.isTripSaved("t3") && relaunched.isTripSaved("t1"), "Removing one saved train keeps the others")
		await relaunched.endRide()
		try expect(relaunched.activeRide == nil, "Ending the ride clears it")
		var preferences = relaunched.offlinePreferences
		preferences.estimateLimitMinutes = 7
		relaunched.setOfflinePreferences(preferences)
		try expect(relaunched.offlinePreferences.estimateLimitMinutes == 30, "Invalid offline preferences must be rejected")
		preferences.estimateLimitMinutes = 60; preferences.nearbyRadiusFeet = 0; preferences.departuresPerLineDirection = 3; preferences.tripDetailsPerLineDirection = 1
		relaunched.setOfflinePreferences(preferences)
		await stop(relaunched, task: foreground, background: true)
		setenv("SFN_SIMULATE_OUTAGE", "0", 1)
		let third = AppModel(stateDirectory: directory)
		try expect(!FileManager.default.fileExists(atPath: oldFleet.path), "A second launch must leave the removed directory absent")
		try expect(!FixtureAPI.requestedPaths().contains { $0.hasPrefix(api + "fleet/offline/") }, "Startup, storage and reconnection must never request a retired fleet endpoint")
		try expect(third.offlinePreferences == preferences && third.portableSettings.offline == preferences, "Offline preferences must persist in portable settings")
		try await waitFor("third restore", timeout: 300) { third.savedTrips.count == 1 }
		try expect(third.activeRide == nil && third.isTripSaved("t1"), "An ended ride stays ended and remaining saved trains stay after relaunch")
		print("PASS: saved trains are removed only explicitly, rides end explicitly, and offline preferences validate and persist")

		// Online browsing immediately saves automatic snapshots again. Isolate the
		// eviction action from simultaneous downloads, without dropping coverage.
		await third.setSimulatedOutage(true)
		try expect(await third.cachedTrip("t4") != nil, "A cached automatic trip must exist before clearing downloads")
		await third.startRide("t1", detail: nil)
		await third.removeAutomaticOfflineData()
		let automaticTrip = await third.cachedTrip("t4")
		try expect(automaticTrip == nil && third.isTripSaved("t1") && third.activeRide?.tripKey == "t1" && third.activeRideTrip != nil && third.offlineActionError == nil, "Clearing automatic downloads keeps saved trains and the active ride (t4 present: \(automaticTrip != nil), t1 saved: \(third.isTripSaved("t1")), ride: \(third.activeRide?.tripKey ?? "nil"), ride snapshot: \(third.activeRideTrip != nil), error: \(third.offlineActionError ?? "nil"))")
		await third.endRide()
		print("PASS: clearing automatic downloads keeps saved trains and the active ride")

		let offlineDirectory = directory.appendingPathComponent("OfflineTransit", isDirectory: true)
		try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: offlineDirectory.path)
		defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: offlineDirectory.path) }
		for folder in (try? FileManager.default.contentsOfDirectory(at: offlineDirectory, includingPropertiesForKeys: nil)) ?? [] {
			try? FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
		}
		FixtureAPI.set(api + "stations/viewed/board", board(viewed, source: source + 40))
		await third.setSimulatedOutage(false)
		third.api = TransitAPI(baseURL: third.baseURL)
		await third.refreshBoard()
		try await waitFor("visible save failure", timeout: 300) { !third.offlineFailures.isEmpty }
		try expect(third.board?.station.id == "viewed" && !third.boardIsCached, "A failed offline save must not hide the live board")
		for folder in (try? FileManager.default.contentsOfDirectory(at: offlineDirectory, includingPropertiesForKeys: nil)) ?? [] {
			try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path)
		}
		await third.dismissOfflineFailures()
		try expect(third.offlineFailures.isEmpty, "Save failures can be dismissed")
		print("PASS: failed offline saves are visible without hiding live data")
		try await offlineReviewRegressions(directory: directory.appendingPathComponent("review"), stations: [viewed, close, far], source: source)
	}

	@MainActor static func automaticClearFetchRegressions(directory: URL, stations: [Station], board: Board, details: [String: TripDetail]) async throws {
		let path = "/subwaysForNerds/api/v1/trips?key=t4"
		let before = FixtureAPI.requests(path)
		FixtureAPI.hold(path)
		defer { FixtureAPI.release(path) }
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: directory.appendingPathComponent("stations.json"))
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: PortableSettings(), lastStation: "viewed"))
		let cache = OfflineTransitStore(directory: directory.appendingPathComponent("OfflineTransit", isDirectory: true))
		let endpoint = ProcessInfo.processInfo.environment["SFN_API_BASE_URL"]!
		try await cache.saveBoard(board, endpoint: endpoint)
		try await cache.saveTrip(details["t1"]!, endpoint: endpoint, manuallySaved: true)
		try await cache.saveTrip(details["t2"]!, endpoint: endpoint)
		try await cache.setActiveRide(ActiveRide(tripKey: "t2", boardingStationID: "viewed", startedAt: Date().timeIntervalSince1970), endpoint: endpoint)
		let model = AppModel(stateDirectory: directory)
		model.openTrip("t4")
		let foreground = Task { await model.runWhileActive() }
		defer { model.suspend(background: true); foreground.cancel() }
		try await waitFor("held automatic t4 response", timeout: 500) { FixtureAPI.requests(path) > before }
		let clearingModel = AppModel(stateDirectory: directory)
		await clearingModel.restoreOffline()
		await clearingModel.removeAutomaticOfflineData()
		FixtureAPI.release(path)
		try await waitFor("old t4 fetch to finish", timeout: 500) { model.liveTrips["t4"]?.detail != nil && model.fetchesInFlight == 0 }
		try expect(await model.cachedTrip("t4") == nil, "An automatic response started before clear must not recreate its deleted snapshot")
		let saved = await model.cachedTrip("t1")
		try expect(model.isTripSaved("t1") && saved?.isComplete == true, "Clear must keep the manually saved complete trip")
		try expect(model.activeRide?.tripKey == "t2" && model.activeRideTrip?.isComplete == true, "Clear must keep the active ride and its complete snapshot")
		let refreshed = await model.refreshTrip("t4")
		let fresh = await model.cachedTrip("t4")
		try expect(refreshed == .completed && fresh?.isComplete == true, "A fresh request after clear may cache normally")
		let beforeBackground = FixtureAPI.requests(path)
		FixtureAPI.hold(path)
		let backgroundFetch = Task { await model.refreshTrip("t4") }
		try await waitFor("held background response", timeout: 500) { FixtureAPI.requests(path) > beforeBackground }
		try await cache.removeTrip(key: "t4", endpoint: endpoint)
		await stop(model, task: foreground, background: true)
		FixtureAPI.release(path)
		let backgroundOutcome = await backgroundFetch.value
		let background = await model.cachedTrip("t4")
		try expect(backgroundOutcome == .completed && background?.isComplete == true, "An ordinary background completion still caches when no clear invalidated it")
		print("PASS: clear across models invalidates an in-flight automatic snapshot while keeping saved trips, rides, live details, fresh downloads and ordinary background completions")
	}

	@MainActor static func offlineReviewRegressions(directory: URL, stations: [Station], source: TimeInterval) async throws {
		// Failure modes from review: duplicate board requests on station change, a
		// foreground closest-favorite redirect closing a ride, fresh feeds hiding old
		// predictions in the source age, 10 s churn for snapshot trips, and newer
		// in-memory details discarded when saving after the connection drops.
		let api = "/subwaysForNerds/api/v1/"
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: directory.appendingPathComponent("stations.json"))
		var settings = PortableSettings()
		settings.favorites = ["viewed", "far"]
		settings.offline.saveOpenedTrips = false
		try DeviceSettingsStore(fileURL: directory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: settings, lastStation: "viewed"))
		setenv("SFN_DISABLE_LOCATION", "0", 1)
		let source0 = LocationSequence()
		source0.location = CLLocation(latitude: stations[2].lat, longitude: stations[2].lon)
		let model = AppModel(stateDirectory: directory, locationRequest: { try await source0.locate() })
		var foreground = Task { await model.runWhileActive() }
		// The first visit moves to the closest favorite; a manual choice then wins for the visit.
		try await waitForStation("far", in: model)
		model.selectStation("viewed")
		await model.refreshBoard() // BoardView's .task(id: stationID)
		try await waitFor("viewed board", timeout: 500) { model.board?.station.id == "viewed" && !model.boardIsCached }

		let planned = model.plannedRequests()
		try expect(planned.first { $0.target == .board(stationID: "viewed") }?.priority == .selected, "The selected board refreshes on the 10 s cadence")
		try expect(planned.filter { if case .trip = $0.target { return true } else { return false } }.allSatisfy { $0.priority == .background }, "Next-trip snapshots use the 30 s background cadence")
		model.openTrip("t4")
		model.openTrip("t4")
		try expect(model.plannedRequests().first { $0.target == .trip(key: "t4") }?.priority == .selected, "Open train details refresh on the shared selected cadence instead of their own poll")
		model.closeTrip("t4")
		try expect(model.plannedRequests().first { $0.target == .trip(key: "t4") }?.priority == .selected, "A second open view keeps the trip registered")
		model.closeTrip("t4")
		try expect(model.plannedRequests().first { $0.target == .trip(key: "t4") }?.priority == .background, "Closing the last view returns the trip to the background snapshot cadence")
		print("PASS: only the selected board, open train details and the active ride use the 10 s cadence")

		// A station never fetched before: its tracked fetch is due at once, and the
		// view's explicit refresh must join it rather than make a second request.
		let fresh = Station(id: "fresh", name: "Fresh", borough: "M", lat: 40.60, lon: -73.90)
		FixtureAPI.set(api + "stations/fresh/board", try JSONEncoder().encode(Board(station: fresh, generatedAt: source, sources: [SourceState(id: "ace", timestamp: source)])))
		model.selectStation("fresh")
		await model.refreshBoard()
		try await Task.sleep(for: .milliseconds(300))
		try expect(FixtureAPI.requests(api + "stations/fresh/board") == 1, "Selecting a station and refreshing it must make exactly one board request, got \(FixtureAPI.requests(api + "stations/fresh/board"))")
		try expect(model.board?.station.id == "fresh" && !model.boardIsCached && model.boardError == nil, "The joined request applies the fresh board")
		print("PASS: an explicit refresh joins the automatic fetch for the same board")

		model.selectStation("viewed")
		await model.refreshBoard()
		model.openTrip("t3")
		_ = await model.refreshTrip("t3")
		let memory = try expectValue(model.liveTrips["t3"]?.detail, "Open details keep the fetched trip")
		try expect(await model.cachedTrip("t3") == nil, "With save opened trips off, an opened trip is not stored automatically")
		await model.setSimulatedOutage(true)
		try expect(model.liveTrips["t3"]?.detail == memory, "Details in memory survive losing the connection")
		await model.saveTripOffline("t3", detail: model.liveTrips["t3"]?.detail)
		try expect(await model.cachedTrip("t3")?.isComplete == true, "Saving after the connection drops keeps the full details from memory, not a partial board trip")
		model.closeTrip("t3")
		await model.setSimulatedOutage(false)
		print("PASS: full details loaded before an outage are saved in full after it")

		await model.refreshBoard()
		await model.startRide("t2", detail: nil)
		try expect(model.activeRide?.tripKey == "t2", "Ride for redirect check")
		await stop(model, task: foreground, background: true)
		foreground = Task { await model.runWhileActive() }
		try await Task.sleep(for: .milliseconds(600))
		try expect(model.stationID == "viewed", "Returning to the app during a ride must not redirect to the closest favorite, got \(model.stationID)")
		await model.endRide()
		await stop(model, task: foreground, background: true)
		foreground = Task { await model.runWhileActive() }
		try await waitForStation("far", in: model)
		await stop(model, task: foreground, background: true)
		setenv("SFN_DISABLE_LOCATION", "1", 1)
		print("PASS: an active ride blocks foreground closest-favorite redirection; without one it still applies")

		let now = Date().timeIntervalSince1970
		let mixed = Board(station: stations[0], generatedAt: now, sources: [SourceState(id: "ace", timestamp: now - 2400), SourceState(id: "subway-alerts", timestamp: now - 60), SourceState(id: "helium", timestamp: now - 30)],
			departures: [Departure(key: "k", tripKey: "k", route: "A", destination: "Uptown", direction: "NORTH", stopId: "A1", partId: "A1", area: "", time: now + 600, pattern: "", patternSource: "feed", location: "", feed: "ace", timestamp: now - 2400)])
		let age = try expectValue(AppModel.predictionSourceTimestamp(mixed), "prediction source time")
		try expect(OfflineDisplay.estimateLabel(timestamp: age, now: now, preferences: OfflinePreferences()) == "Last known times · source 40m ago", "Alerts and car feeds must not make old predictions look fresh, got \(OfflineDisplay.estimateLabel(timestamp: age, now: now, preferences: OfflinePreferences()))")
		print("PASS: the offline source age is the oldest prediction, not the newest ancillary feed")

		// Preloading other stations' trips covers favorites at any distance, even with the radius off.
		let preloadDirectory = directory.appendingPathComponent("preload")
		try FileManager.default.createDirectory(at: preloadDirectory, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: preloadDirectory.appendingPathComponent("stations.json"))
		var preload = PortableSettings()
		preload.favorites = ["far"]
		preload.offline.nearbyRadiusFeet = 0
		preload.offline.preloadOtherStationTrips = true
		try DeviceSettingsStore(fileURL: preloadDirectory.appendingPathComponent("settings.json")).save(DeviceSettings(settings: preload, lastStation: "viewed"))
		let farTrip = Departure(key: "f1@far", tripKey: "f1", route: "A", destination: "Uptown", direction: "NORTH", stopId: "A3", partId: "A3", area: "", time: now + 900, pattern: "Local", patternSource: "feed", location: "", feed: "ace", timestamp: source)
		FixtureAPI.set(api + "stations/far/board", try JSONEncoder().encode(Board(station: stations[2], generatedAt: now, sources: [SourceState(id: "ace", timestamp: source)], departures: [farTrip])))
		FixtureAPI.set(api + "trips?key=f1", try JSONEncoder().encode(TripDetail(train: Train(key: "f1", feed: "ace", tripId: "f1", route: "A", destination: "Uptown", direction: "NORTH", timestamp: source, stops: [StopPrediction(id: "A3", name: "Far", stationId: "far", arrival: now + 900)]))))
		let preloader = AppModel(stateDirectory: preloadDirectory)
		let preloading = Task { await preloader.runWhileActive() }
		try await waitFor("distant favorite trip", timeout: 1000) { FixtureAPI.requests(api + "trips?key=f1") > 0 }
		for _ in 0..<100 { if await preloader.cachedTrip("f1")?.isComplete == true { break }; try await Task.sleep(for: .milliseconds(10)) }
		try expect(await preloader.cachedTrip("f1")?.isComplete == true, "A distant favorite's next trip must be saved when other-station trips are preloaded with the radius off")
		let pathKey = "path|unknown|arrival-0|"
		var positional = memory
		positional.train.key = pathKey
		positional.train.feed = "path"
		FixtureAPI.set(api + "trips?key=" + pathKey, try JSONEncoder().encode(positional))
		preloader.openTrip(pathKey)
		_ = await preloader.refreshTrip(pathKey)
		try expect(preloader.liveTrips[pathKey]?.detail == positional, "Opened PATH arrivals remain available as live details")
		try expect(await preloader.cachedTrip(pathKey) == nil, "Opening a positional PATH arrival must not automatically cache a reusable train identity")
		await preloader.setSimulatedOutage(true)
		await preloader.saveTripOffline(pathKey, detail: preloader.liveTrips[pathKey]?.detail)
		try expect(await preloader.cachedTrip(pathKey)?.detail == positional && preloader.isTripSaved(pathKey), "A manual PATH save after an outage keeps the report the user saw")
		preloader.closeTrip(pathKey)
		print("PASS: PATH arrivals are saved only explicitly, including full details retained after an outage")
		await stop(preloader, task: preloading, background: true)
		print("PASS: preloading other stations' trips includes distant favorites with the nearby radius off")
		try await retentionAndLegacyRegressions(directory: directory.appendingPathComponent("retention"), stations: stations)
	}

	@MainActor static func retentionAndLegacyRegressions(directory: URL, stations: [Station]) async throws {
		// Failure modes: an offline relaunch serving automatic entries past retention, and
		// legacy board files (which have no endpoint) imported into a non-production cache.
		let endpoint = ProcessInfo.processInfo.environment["SFN_API_BASE_URL"]!
		let old = Date().timeIntervalSince1970 - 7 * 3600
		let folder = directory.appendingPathComponent("expired")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: folder.appendingPathComponent("stations.json"))
		try DeviceSettingsStore(fileURL: folder.appendingPathComponent("settings.json")).save(DeviceSettings(settings: PortableSettings(), lastStation: "viewed"))
		let past = OfflineTransitStore(directory: folder.appendingPathComponent("OfflineTransit", isDirectory: true), clock: { old })
		let board = Board(station: stations[0], generatedAt: old, sources: [SourceState(id: "ace", timestamp: old)], departures: [Departure(key: "x@viewed", tripKey: "x", route: "A", destination: "Uptown", direction: "NORTH", stopId: "A1", partId: "A1", area: "", time: old + 600, pattern: "", patternSource: "feed", location: "", feed: "ace", timestamp: old)])
		try await past.saveBoard(board, endpoint: endpoint)
		try await past.saveTrip(TripDetail(train: Train(key: "x", feed: "ace", tripId: "x", route: "A", destination: "Uptown", direction: "NORTH", timestamp: old, stops: [StopPrediction(id: "A1", name: "Viewed", stationId: "viewed", arrival: old + 600)])), endpoint: endpoint, manuallySaved: true)
		setenv("SFN_SIMULATE_OUTAGE", "1", 1)
		defer { setenv("SFN_SIMULATE_OUTAGE", "0", 1) }
		let expired = AppModel(stateDirectory: folder)
		let foreground = Task { await expired.runWhileActive() }
		try await waitFor("saved trains restored") { expired.savedTrips.count == 1 }
		try await Task.sleep(for: .milliseconds(100))
		try expect(expired.board == nil, "An offline relaunch must not serve an automatic board past retention")
		try expect(expired.isTripSaved("x"), "Saved trains are never expired")
		await stop(expired, task: foreground, background: true)
		print("PASS: retention applies on an offline relaunch before saved boards are shown; saved trains stay")

		let legacy = directory.appendingPathComponent("legacy")
		try FileManager.default.createDirectory(at: legacy, withIntermediateDirectories: true)
		try JSONEncoder().encode(stations).write(to: legacy.appendingPathComponent("stations.json"))
		try DeviceSettingsStore(fileURL: legacy.appendingPathComponent("settings.json")).save(DeviceSettings(settings: PortableSettings(), lastStation: "viewed"))
		let recent = Board(station: stations[0], generatedAt: Date().timeIntervalSince1970, sources: [SourceState(id: "ace", timestamp: Date().timeIntervalSince1970 - 60)])
		let legacyName = "board-" + Data("viewed".utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_") + ".json"
		let legacyData = try JSONEncoder().encode(recent)
		try legacyData.write(to: legacy.appendingPathComponent(legacyName))
		let elsewhere = AppModel(stateDirectory: legacy)
		try await Task.sleep(for: .milliseconds(300))
		try expect(elsewhere.board == nil && elsewhere.widgetStore!.board(stationID: "viewed", endpoint: elsewhere.endpoint) == nil, "Legacy boards must not be imported into a non-production endpoint")
		try elsewhere.acceptSettings(elsewhere.portableSettings, sync: nil)
		try expect(elsewhere.widgetStore!.board(stationID: "viewed", endpoint: elsewhere.endpoint) == nil, "Settings import must not republish legacy production boards under a development endpoint")
		setenv("SFN_API_BASE_URL", TransitAPI.productionBaseURL.absoluteString, 1)
		defer { setenv("SFN_API_BASE_URL", endpoint, 1) }
		// Restore only; no foreground run, so nothing reaches the production server.
		let production = AppModel(stateDirectory: legacy)
		try await waitFor("legacy production board") { production.board?.station.id == "viewed" }
		try expect(production.boardIsCached && (try? Data(contentsOf: legacy.appendingPathComponent(legacyName))) == legacyData, "Production imports legacy boards and leaves the original file untouched")
		print("PASS: legacy board files migrate only into the production cache and are never modified")
	}

	static func expectValue<T>(_ value: T?, _ message: String) throws -> T {
		guard let value else { throw Failure.expectation(message) }
		return value
	}

	@MainActor final class LocationSequence {
		var requests = 0
		var location = CLLocation(latitude: 40.755290, longitude: -73.987495)
		func locate() async throws -> CLLocation {
			requests += 1
			try await Task.sleep(for: .milliseconds(200))
			return location
		}
	}

	@MainActor static func waitForStation(_ id: String, in app: AppModel) async throws {
		for _ in 0..<200 {
			if app.stationID == id { return }
			try await Task.sleep(for: .milliseconds(10))
		}
		throw Failure.expectation("Expected \(id), got \(app.stationID)")
	}

	@MainActor static func waitFor(_ message: String = "condition", timeout: Int = 300, _ condition: @MainActor () async -> Bool) async throws {
		for _ in 0..<timeout {
			if await condition() { return }
			try await Task.sleep(for: .milliseconds(10))
		}
		throw Failure.expectation("Timed out waiting for \(message)")
	}


	@MainActor static func stop(_ app: AppModel, task: Task<Void, Never>, background: Bool) async {
		app.suspend(background: background)
		task.cancel()
		await task.value
	}

	static func expect(_ condition: Bool, _ message: String) throws {
		if !condition { throw Failure.expectation(message) }
	}
}
