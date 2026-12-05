import Foundation
import Testing
@testable import TransitCore

struct BetaAvailabilityTests {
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

	@Test func mixedAlertAndOnwardHintsDoNotRevealExcludedIdentities() throws {
		let fakeStop = OnwardStop(stationId: "njt-lr-30829", stopId: "njt-lr-30829", name: "Hidden", time: 123)
		let allowedStop = OnwardStop(stationId: "path-hob", stopId: "path-hob", name: "Hoboken PATH", time: 123)
		let row = OfflineFixtures.departure("allowed", onward: [fakeStop, allowedStop])
		let alert = ServiceAlert(id: "mixed", title: "Notice", description: "Notice", routes: ["NJT-HBLR", "1"], stops: ["njt-lr-30829", "602"], selectors: [AlertSelector(route: "NJT-HBLR"), AlertSelector(route: "1")], raw: .object(["stop": .string("njt-lr-30829")]))
		var board = OfflineFixtures.board(departures: [row]); board.alerts = [alert]
		let result = try #require(BetaAvailability.board(board))
		#expect(result.departures.first?.onward == [allowedStop])
		#expect(result.alerts.first?.routes == ["1"] && result.alerts.first?.stops == ["602"])
		#expect(result.alerts.first?.selectors == [AlertSelector(route: "1")] && result.alerts.first?.raw == nil)
	}
}
