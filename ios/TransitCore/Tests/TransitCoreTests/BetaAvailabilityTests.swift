import Foundation
import Testing
@testable import TransitCore

struct BetaAvailabilityTests {
	@Test func removedOrReplacedFilterRowsPreserveAccountOnlyMembership() throws {
		var web = PortableSettings()
		web.stations["602"] = StationPreference(direction: "SOUTH", routes: ["NJT-HBLR"], view: .family)
		web.widgets.stations["602"] = StationPreference(direction: "NORTH", routes: ["NJT-NLR"], view: .corridor)
		web.transfers.stations["602"] = TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER", "4"])
		web.stations["603"] = StationPreference(routes: ["4"])
		let base = BetaAvailability.settings(web)
		#expect(base.stations["602"] == nil && base.widgets.stations["602"] == nil)
		var imported = PortableSettings()
		imported.theme = "nyc-ferry"
		let file = try NerdsSettingsFile.decode(NerdsSettingsFile(settings: imported, lastStation: "602").data())
		let merged = try SettingsMerge.merge(base: base, local: BetaAvailability.settings(file.settings), remote: base)
		#expect(merged.conflicts.isEmpty)
		let outgoing = BetaAvailability.forAccount(merged.settings, preserving: web)
		#expect(outgoing.stations["602"] == web.stations["602"])
		#expect(outgoing.widgets.stations["602"] == web.widgets.stations["602"])
		#expect(outgoing.transfers.stations["602"] == TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER"]))
		#expect(outgoing.stations["603"] == nil)
		let accepted = BetaAvailability.settings(outgoing)
		#expect(accepted.stations["602"] == nil && accepted.widgets.stations["602"] == nil && accepted.transfers.stations["602"] == nil)
		let same = try NativeAccountSettings.prepare(sync: SettingsSyncState(userID: "fixture", baseline: outgoing, revision: 1, nativeBaseline: accepted), local: accepted, remote: outgoing)
		#expect(same.merged.conflicts.isEmpty && same.merged.settings == accepted)
		#expect(same.outgoing(preserving: outgoing) == outgoing)
		imported.stations["602"] = StationPreference(routes: ["1"])
		imported.widgets.stations["602"] = StationPreference(routes: ["2"])
		imported.transfers.stations["602"] = TransferStationPreference(routes: ["3"])
		let replaced = BetaAvailability.forAccount(imported, preserving: web)
		#expect(Set(replaced.stations["602"]!.routes) == ["NJT-HBLR", "1"])
		#expect(Set(replaced.widgets.stations["602"]!.routes) == ["NJT-NLR", "2"])
		#expect(Set(replaced.transfers.stations["602"]!.routes) == ["NJT-RIVER", "3"])
	}

	@Test func hiddenOnlyRowsAreNotNativeOverridesButExplicitAllRouteRowsRemain() throws {
		var web = PortableSettings()
		web.stations["602"] = StationPreference(direction: "SOUTH", routes: ["NJT-HBLR"], view: .family)
		web.widgets.stations["602"] = StationPreference(direction: "NORTH", routes: ["NJT-NLR"], view: .corridor)
		web.transfers.stations["602"] = TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER"])
		web.stations["603"] = StationPreference(direction: "NORTH", routes: [], view: .corridor)
		web.widgets.stations["603"] = StationPreference(direction: "SOUTH", routes: [])
		web.transfers.stations["603"] = TransferStationPreference(direction: "NORTH", routes: [])
		let native = BetaAvailability.settings(web)
		#expect(native.stations["602"] == nil && native.widgets.stations["602"] == nil && native.transfers.stations["602"] == nil)
		#expect(native.stations["603"] == web.stations["603"] && native.widgets.stations["603"] == web.widgets.stations["603"] && native.transfers.stations["603"] == web.transfers.stations["603"])
		#expect(BetaAvailability.forAccount(native, preserving: web) == web)
		#expect(BetaAvailability.settings(native) == native)
	}

	@Test func explicitLocalAllRouteOverrideSurvivesHiddenRemoteMembership() throws {
		var remote = PortableSettings()
		remote.stations["602"] = StationPreference(direction: "SOUTH", routes: ["NJT-HBLR"], view: .family)
		remote.widgets.stations["602"] = StationPreference(direction: "SOUTH", routes: ["NJT-NLR"])
		remote.transfers.stations["602"] = TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER"])
		var desired = BetaAvailability.settings(remote)
		desired.stations["602"] = StationPreference(direction: "NORTH", routes: [], view: .corridor)
		desired.widgets.stations["602"] = StationPreference(direction: "NORTH", routes: [])
		desired.transfers.stations["602"] = TransferStationPreference(direction: "NORTH", routes: [])
		let outgoing = BetaAvailability.forAccount(desired, preserving: remote)
		#expect(outgoing.stations["602"]?.routes == ["NJT-HBLR"])
		#expect(outgoing.widgets.stations["602"]?.routes == ["NJT-NLR"])
		#expect(outgoing.transfers.stations["602"]?.routes == ["NJT-RIVER"])
		let accepted = NativeAccountSettings.acceptedProjection(outgoing, preserving: desired)
		#expect(accepted == desired)
		let next = try NativeAccountSettings.prepare(sync: SettingsSyncState(userID: "fixture", baseline: outgoing, revision: 1, nativeBaseline: accepted), local: accepted, remote: outgoing)
		#expect(next.merged.conflicts.isEmpty && next.merged.settings == desired)
		#expect(next.outgoing(preserving: outgoing) == outgoing)
		// If that explicit local override is deleted, the same remote-only
		// row must not be revived by an unchanged account response.
		let deleted = BetaAvailability.settings(outgoing)
		#expect(NativeAccountSettings.acceptedProjection(outgoing, preserving: deleted) == deleted)
	}

	@Test func fleetRowsAndDetailsExcludeUnsupportedCarsAndYards() throws {
		let excluded = FleetCar(id: "njt:car", number: "1", equipment: "NJT-LRV", category: "passenger", lifecycle: "Active")
		let excludedEquipment = FleetCar(id: "legacy:car", number: "2", equipment: "NJT-LRV", category: "passenger", lifecycle: "Active")
		let movement = FleetObservation(timestamp: 1, location: "Allowed", route: "1", tripKey: "allowed", consistId: "mixed", cars: ["nyct:car", "legacy:car", "njt:car"])
		let permitted = FleetCar(id: "nyct:car", number: "3", equipment: "R211A", category: "passenger", lifecycle: "Active", facts: ["equipment": "NJT-LRV", "manufacturer": "Allowed"], yard: YardEvidence(url: "", date: "", note: "", name: "NJT-Yard"), last: movement, estimatedYard: YardEvidence(url: "", date: "", note: "", name: "207 St"))
		let page = FleetPage(rows: [.init(id: "mixed", kind: "consist", cars: [excluded, excludedEquipment, permitted], reporting: true), .init(id: "empty", kind: "car", cars: [excludedEquipment], reporting: false)], total: 2, page: 1, pages: 1, generatedAt: 1, facets: .init(equipment: ["R211A", "NJT-LRV"], yard: ["207 St", "NJT-Yard"]))
		let projected = BetaAvailability.fleet(page)
		#expect(projected.rows.map(\.id) == ["mixed"])
		#expect(projected.rows.first?.cars.map(\.id) == ["nyct:car"])
		#expect(projected.rows.first?.cars.first?.yard == nil)
		#expect(projected.rows.first?.cars.first?.estimatedYard?.name == "207 St")
		#expect(projected.rows.first?.cars.first?.facts == ["manufacturer": "Allowed"])
		#expect(projected.rows.first?.cars.first?.last?.cars == ["nyct:car"])
		#expect(projected.facets.equipment == ["R211A"] && projected.facets.yard == ["207 St"])
		#expect(projected.total == page.total && projected.pages == page.pages)
		let detail = BetaAvailability.fleet(FleetDetail(cars: [excluded, excludedEquipment, permitted], history: [movement], generatedAt: 1))
		#expect(detail.cars.map(\.id) == ["nyct:car"] && detail.cars.first?.yard == nil)
		#expect(detail.history.first?.cars == ["nyct:car"])
	}

	@Test func installedPackScopeDoesNotDisplayUnsupportedLabels() {
		let mixed = FleetPackSelection(equipment: ["R211A", "NJT-LRV"], yards: ["207 St", "NJT-Yard"], historyDays: 30)
		#expect(mixed.scopeDescription == "R211A · 207 St · 30 days of history")
		let hidden = FleetPackSelection(equipment: ["NJT-LRV"], yards: ["NJT-Yard"])
		#expect(!hidden.scopeDescription.contains("NJT") && !hidden.scopeDescription.contains("All"))
		#expect(mixed.equipment == ["R211A", "NJT-LRV"] && mixed.yards == ["207 St", "NJT-Yard"])
	}

	@Test func removedStopsDropAnnotationsAndSurvivorsUseProjectedIndices() throws {
		let stops = [
			StopPrediction(id: "602", name: "602", stationId: "602"),
			StopPrediction(id: "legacy-platform", name: "Excluded", stationId: "njt-lr-30829"),
			StopPrediction(id: "603", name: "603", stationId: "603"),
			StopPrediction(id: "604", name: "604", stationId: "604")]
		func zone(_ from: String, _ to: String, _ end: Int) -> TrainSlowZone {
			TrainSlowZone(zone: SlowZone(from: from, to: to, segment: "\(from) → \(to)", kind: "slow", since: "", through: "", extraSeconds: 10, baselineSeconds: 60, slowDays: 1), toIndex: end)
		}
		let removed = TripChange(id: "removed", kind: "track", classification: "unknown", label: "Excluded", stopIndices: [1], affectedStops: ["legacy-platform"])
		let surviving = TripChange(id: "survives", kind: "track", classification: "unknown", label: "Allowed", stopIndices: [2, 3], affectedStops: ["603", "604"])
		let mixed = TripChange(id: "mixed", kind: "track", classification: "unknown", label: "Mixed", stopIndices: [0, 1])
		var input = OfflineFixtures.detail("allowed", stops: stops)
		input.train.changes = [removed, surviving, mixed]
		input.train.stops[2].changes = [removed, surviving]
		input.train.slowZones = [zone("602", "legacy-platform", 1), zone("legacy-platform", "603", 2), zone("603", "604", 3)]
		input.train.position = TrainPosition(stopId: "legacy-platform", name: "Excluded")
		let live = try #require(BetaAvailability.detail(input))
		#expect(live.train.stops.map(\.id) == ["602", "603", "604"])
		#expect(live.train.slowZones?.map(\.toIndex) == [2])
		#expect(live.train.slowZones?.first?.zone.to == "604")
		#expect(live.train.changes?.map(\.id) == ["survives"])
		#expect(live.train.changes?.first?.stopIndices == [1, 2])
		#expect(live.train.stops[1].changes?.map(\.stopIndices) == [[1, 2]])
		#expect(live.train.position == nil)
		let cached = CachedTrip(tripKey: input.train.key, endpoint: OfflineFixtures.endpoint, detail: input, savedAt: 1, accessedAt: 1)
		#expect(BetaAvailability.trip(cached)?.detail == live)
		#expect(BetaAvailability.detail(live) == live)
	}

	@Test func mixedSettingsAndAccountRoundTrip() throws {
		let nj = "njt-lr-30829", path = "path-hoboken", mta = "602", future = "future-nj"
		let zero = "combined:00000000-0000-0000-0000-000000000001"
		let one = "combined:00000000-0000-0000-0000-000000000002"
		let two = "combined:00000000-0000-0000-0000-000000000003"
		var web = PortableSettings()
		web.theme = "hello-kitty"
		web.favorites = [nj, path, mta, future, zero, one, two]
		web.combinedStations = [
			zero: .init(name: "Zero", stationIDs: [nj, "njt-lr-30771"]),
			one: .init(name: "One", stationIDs: [nj, path]),
			two: .init(name: "Two", stationIDs: [nj, path, mta])]
		web.hiddenRoutes = ["NJT-HBLR", "PATH-HOB-WTC", "SIR"]
		web.stations[nj] = StationPreference(routes: ["NJT-HBLR"])
		web.stations[two] = StationPreference(routes: ["NJT-HBLR", "1"])
		web.widgets.stations[one] = StationPreference()
		web.transfers.stations[nj] = TransferStationPreference()
		let native = BetaAvailability.settings(web)
		#expect(native.favorites == [path, mta, future, two])
		#expect(native.combinedStations[two]?.stationIDs == [path, mta])
		#expect(native.combinedStations.count == 1)
		#expect(native.hiddenRoutes == ["PATH-HOB-WTC", "SIR"])
		#expect(native.stations[nj] == nil && native.stations[two]?.routes == ["1"])
		#expect(native.widgets.stations.isEmpty && native.transfers.stations.isEmpty)
		#expect(native.theme == "hello-kitty")
		#expect(BetaAvailability.settings(native) == native)
		#expect(BetaAvailability.forAccount(native, preserving: web) == web)
		var edit = native; edit.theme = "nyc-ferry"
		var expected = web; expected.theme = "nyc-ferry"
		#expect(BetaAvailability.forAccount(edit, preserving: web) == expected)
		var newWeb = web; newWeb.favorites.append("njt-lr-30855")
		newWeb.widgets.stations["njt-lr-30855"] = StationPreference(routes: ["NJT-RIVER"])
		let merge = try SettingsMerge.merge(base: native, local: edit, remote: BetaAvailability.settings(newWeb))
		#expect(merge.conflicts.isEmpty)
		var expectedNew = newWeb; expectedNew.theme = "nyc-ferry"
		#expect(BetaAvailability.forAccount(merge.settings, preserving: newWeb) == expectedNew)
		let file = NerdsSettingsFile(settings: web, lastStation: nj)
		#expect(try NerdsSettingsFile.decode(file.data()).settings == web)
	}

	@Test func widgetOnlyProjectionAndOldLinks() throws {
		let nj = "njt-lr-30829", path = "path-hoboken"
		var state = WidgetSharedState(favorites: [nj, path], stations: [OfflineFixtures.station(nj), OfflineFixtures.station(path)])
		state.widgets.stations[nj] = StationPreference()
		let projected = BetaAvailability.widgetState(state)
		#expect(projected.favorites == [path] && projected.stations.map(\.id) == [path])
		#expect(projected.widgets.stations.isEmpty)
		#expect(WidgetLink.stationID(from: URL(string: "subwaynerds://board?station=njt-lr-30829")!) == nil)
		#expect(WidgetLink.tripKey(from: URL(string: "subwaynerds://ride?key=njt-bus-g2%7Cx")!) == nil)
		#expect(WidgetLink.board(stationID: nj).absoluteString == "subwaynerds://board")
		#expect(WidgetLink.stationID(from: WidgetLink.board(stationID: path)) == path)
	}

	@Test func mixedBoardAndFleetProjection() throws {
		let nj = OfflineFixtures.departure("njt-trip", route: "NJT-HBLR", feed: "njt-bus-g2")
		let path = OfflineFixtures.departure("path-trip", route: "PATH-HOB-WTC", feed: "path")
		let board = OfflineFixtures.board(departures: [nj, path])
		#expect(BetaAvailability.board(board)?.departures == [path])
		let next = FleetNextStop(stationId: "njt-lr-30829", name: "Hidden")
		let observation = FleetObservation(timestamp: 1, location: "", route: "1", tripKey: "allowed", consistId: "c", next: next)
		let rejected = FleetObservation(timestamp: 2, location: "", route: "NJT-NLR", tripKey: "njt-trip", consistId: "d")
		let detail = FleetDetail(history: [observation, rejected], generatedAt: 3)
		let projected = BetaAvailability.fleet(detail)
		#expect(projected.history.count == 1 && projected.history.first?.next == nil)
	}

	@Test func savedTripsAndRideMigrateWithoutResettingAllowedState() async throws {
		let directory = OfflineFixtures.temporaryDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let endpoint = OfflineFixtures.endpoint
		let old = OfflineTransitStore(directory: directory)
		var hidden = OfflineFixtures.detail("njt-trip")
		hidden.train.feed = "njt-bus-g2"; hidden.train.route = "NJT-HBLR"
		let allowed = OfflineFixtures.detail("allowed")
		try await old.saveTrip(hidden, endpoint: endpoint, manuallySaved: true)
		try await old.saveTrip(allowed, endpoint: endpoint, manuallySaved: true)
		try await old.setActiveRide(ActiveRide(tripKey: hidden.train.key, boardingStationID: "njt-lr-30829", startedAt: 1), endpoint: endpoint)
		let beta = OfflineTransitStore(directory: directory, betaAvailability: true)
		#expect(await beta.savedTrips(endpoint: endpoint).map(\.tripKey) == ["allowed"])
		#expect(await beta.activeRide(endpoint: endpoint) == nil)
		try await beta.migrateBetaAvailability(endpoint: endpoint)
		try await beta.migrateBetaAvailability(endpoint: endpoint)
		let reopened = OfflineTransitStore(directory: directory)
		#expect(await reopened.savedTrips(endpoint: endpoint).map(\.tripKey) == ["allowed"])
		#expect(await reopened.activeRide(endpoint: endpoint) == nil)
		#expect(await reopened.trip(key: "allowed", endpoint: endpoint)?.detail == allowed)
		let widgetDir = directory.appendingPathComponent("widgets")
		let oldWidget = WidgetSharedStore(directory: widgetDir)
		let trip = CachedTrip(tripKey: hidden.train.key, endpoint: endpoint, detail: hidden, savedAt: 1, accessedAt: 1)
		try oldWidget.saveRide(ActiveRide(tripKey: hidden.train.key, startedAt: 1), trip: trip, endpoint: endpoint)
		let betaWidget = WidgetSharedStore(directory: widgetDir, betaAvailability: true)
		#expect(betaWidget.ride(endpoint: endpoint) == nil)
		try betaWidget.migrateBetaAvailability()
		#expect(oldWidget.ride(endpoint: endpoint) == nil)
	}

	@Test func allRenderedAlertFieldsAndNestedSourceMustBeAvailable() throws {
		let path = ServiceAlert(id: "path", title: "PATH notice", description: "Use PATH service", routes: ["PATH-HOB-WTC"], raw: .object(["translation": .array([.object(["text": .string("PATH service at https://www.panynj.gov/path")])])]))
		var period = path; period.id = "period"; period.activePeriodLabel = "Until NJ Transit resumes service"
		var translated = path; translated.id = "translated"; translated.raw = .object(["translations": .array([.object(["text": .string("Tickets accepted on New Jersey Transit")])])])
		var domain = path; domain.id = "domain"; domain.description = "Updates: https://www.njtransit.com/service"
		var plans = path; plans.id = "plans"; plans.planNumbers = ["NJT_SERVICE_42"]
		var effect = path; effect.id = "effect"; effect.effect = "Use N.J. Transit"
		var rawKey = path; rawKey.id = "raw-key"; rawKey.raw = .object(["See NJTRANSIT": .string("notice")])
		for unsafe in [period, translated, domain, plans, effect, rawKey] {
			#expect(BetaAvailability.alert(unsafe) == nil, "Unsafe alert \(unsafe.id) must not reach disclosure")
		}
		#expect(BetaAvailability.alert(path) == path)
		var board = OfflineFixtures.board(departures: []); board.alerts = [period, translated, domain, plans, effect, rawKey, path]
		#expect(BetaAvailability.board(board)?.alerts == [path])
	}

	@Test func mixedAlertAndOnwardHintsDoNotRevealExcludedIdentities() throws {
		let fakeStop = OnwardStop(stationId: "njt-lr-30829", stopId: "njt-lr-30829", name: "Hidden", time: 123)
		let allowedStop = OnwardStop(stationId: "path-hob", stopId: "path-hob", name: "Hoboken PATH", time: 123)
		let row = OfflineFixtures.departure("allowed", onward: [fakeStop, allowedStop])
		let alert = ServiceAlert(id: "mixed", title: "Take NJ Transit", description: "NJ Transit is accepting tickets", routes: ["NJT-HBLR", "1"], stops: ["njt-lr-30829", "602"], selectors: [AlertSelector(route: "NJT-HBLR"), AlertSelector(route: "1")], raw: .object(["stop": .string("njt-lr-30829")]))
		let safe = ServiceAlert(id: "safe", title: "Subway notice", description: "Local service", routes: ["1"], stops: ["602"])
		var board = OfflineFixtures.board(departures: [row]); board.alerts = [alert, safe]
		let result = try #require(BetaAvailability.board(board))
		#expect(result.departures.first?.onward == [allowedStop])
		#expect(result.alerts == [safe])
	}
}
