import XCTest

/// SwiftUI Lists only materialize nearby rows. Navigation is based on the
/// ordered accessibility landmarks of the current screen, not on blind
/// repeated swipes or an assumed scroll offset.
@MainActor private struct FleetTestNavigator {
	let app: XCUIApplication

	struct Landmark {
		let name: String
		let rank: Int
		let element: XCUIElement
		var identifier: String? = nil
	}

	func landmark(_ id: String, _ rank: Int) -> Landmark {
		Landmark(name: id, rank: rank, element: app.descendants(matching: .any)[id].firstMatch, identifier: id)
	}

	var settings: [Landmark] {
		// Order matches SettingsView: stable existing identifiers, including
		// anchors on either side of the fleet section.
		[
			landmark("combinedStationsSettings", 0), landmark("stationSelectionSettings", 1),
			landmark("departureRowsConsist", 2), landmark("distanceUnits_auto", 3),
			landmark("theme_subway", 4), landmark("theme_hacker", 5),
			landmark("widgetStationSelectionSettings", 6), landmark("widgetDisplaySettings", 6),
			landmark("widgetMatchAppFilters", 7), landmark("offlineSettings", 8),
			landmark("fleetPackScope", 10), landmark("savedFleetScope", 20),
			landmark("fleetPackArchiveSize", 30), landmark("fleetPackSavedEstimate", 30),
			landmark("preparingFleetPack", 40), landmark("fleetDownloadProgress", 40),
			landmark("fleetDownloadPaused", 40), landmark("resumeFleetDownload", 41),
			landmark("cancelFleetDownload", 43), landmark("downloadFleet", 44),
			landmark("checkFleetDownload", 44), landmark("openSavedFleet", 50),
			landmark("deleteFleetDownload", 50), landmark("exportSettings", 60),
			landmark("importSettings", 60), landmark("systemStatusSettings", 70),
			landmark("widgetPreviews", 71), landmark("apiEndpoint", 72),
			landmark("createGithubIssue", 80), landmark("app-footer", 90)
		]
	}

	var savedNotice: XCUIElement {
		app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Saved scope:")).firstMatch
	}
	var inventoryRow: XCUIElement {
		app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "fleet_")).firstMatch
	}
	var inventory: [Landmark] {
		[
			landmark("browseSavedFleet", 0), landmark("fleetGrouping", 1),
			landmark("fleetCategory", 2), landmark("fleetStatus", 3),
			Landmark(name: "Saved scope notice", rank: 10, element: savedNotice),
			Landmark(name: "first inventory row", rank: 20, element: inventoryRow),
			Landmark(name: "Previous page", rank: 30, element: app.buttons["Previous"]),
			Landmark(name: "Next page", rank: 30, element: app.buttons["Next"]),
			landmark("app-footer", 40)
		]
	}
	var board: [Landmark] {
		[
			landmark("selectedStation", 0), landmark("boardViews", 1), landmark("directionFilter", 2),
			landmark("allLines", 3),
			landmark("app-footer", 20)
		]
	}

	func verticalPosition(_ element: XCUIElement) -> CGFloat? {
		guard element.exists else { return nil }
		let frame = element.frame, screen = app.frame
		guard !frame.isEmpty, screen.height > 0, frame.midY.isFinite else { return nil }
		return (frame.midY - screen.minY) / screen.height
	}

	func visible(_ element: XCUIElement) -> Bool {
		verticalPosition(element).map { (0.12...0.85).contains($0) } ?? false
	}

	private func visibleLandmarks(_ landmarks: [Landmark]) -> [Landmark] {
		// Resolve the realized identifier anchors in one query rather
		// than probing every off-screen identifier individually.
		let ids = landmarks.compactMap(\.identifier)
		let realized = app.descendants(matching: .any)
			.matching(NSPredicate(format: "identifier IN %@", ids)).allElementsBoundByIndex
		let visibleIDs = Set(realized.filter { visible($0) }.map(\.identifier))
		return landmarks.filter { point in
			if let id = point.identifier { return visibleIDs.contains(id) }
			return visible(point.element)
		}
	}

	func location(_ landmarks: [Landmark]) -> String {
		let visibleNames = visibleLandmarks(landmarks).map(\.name)
		let screen = app.navigationBars.firstMatch
		return "\(screen.exists ? screen.identifier : "unknown screen"); visible landmarks: \(visibleNames.joined(separator: ", "))"
	}

	/// A small, controlled drag; positive offset moves down the list, negative
	/// offset moves up. Holding at the end avoids inertial full-screen swipes.
	func move(_ offset: CGFloat) {
		let distance = min(0.44, max(0.07, abs(offset)))
		let start: CGFloat = offset > 0 ? 0.70 : 0.25
		let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: start))
		let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: start - (offset > 0 ? distance : -distance)))
		from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.1)
	}

	/// Re-evaluate the target and visible neighbors after every drag. A target
	/// bracketed by visible landmarks may be dynamically absent; wait rather
	/// than wandering past it. Bound time and moves in each direction.
	func seek(_ target: Landmark, among landmarks: [Landmark], until deadline: Date,
			  band: ClosedRange<CGFloat> = 0.20...0.73, hittable: Bool = false) -> Bool {
		var earlierMoves = 0, laterMoves = 0
		while Date() < deadline {
			let offset: CGFloat
			if let y = verticalPosition(target.element) {
				if band.contains(y) {
					if !hittable || target.element.isHittable { return true }
					Thread.sleep(forTimeInterval: 0.15)
					continue
				}
				offset = y - (band.lowerBound + band.upperBound) / 2
			} else {
				let visibleRanks = visibleLandmarks(landmarks).map(\.rank)
				if let last = visibleRanks.max(), last < target.rank { offset = 0.44 }
				else if let first = visibleRanks.min(), first > target.rank { offset = -0.44 }
				else {
					// No directional evidence (or target is between the
					// visible anchors). Wait for SwiftUI to materialize it.
					Thread.sleep(forTimeInterval: 0.2)
					continue
				}
			}
			if offset > 0 {
				guard laterMoves < 18 else { return false }; laterMoves += 1
			} else {
				guard earlierMoves < 18 else { return false }; earlierMoves += 1
			}
			move(offset)
		}
		return false
	}

	func seekSettings(_ id: String, until deadline: Date, band: ClosedRange<CGFloat> = 0.20...0.73, hittable: Bool = true) -> Bool {
		let landmarks = settings
		guard let target = landmarks.first(where: { $0.name == id }) else { return false }
		return seek(target, among: landmarks, until: deadline, band: band, hittable: hittable)
	}

	/// If the manifest is missing from the hierarchy, re-center the always
	/// present Download scope row first (even while disabled during transfer).
	/// The manifest is immediately below it. Never scroll farther merely
	/// because an in-progress transfer has not created the manifest yet.
	func waitForSavedManifest(until deadline: Date) -> Bool {
		let saved = landmark("savedFleetScope", 20)
		while Date() < deadline {
			if saved.element.exists {
				return seek(saved, among: settings, until: deadline)
			}
			guard seekSettings("fleetPackScope", until: deadline, band: 0.19...0.43, hittable: false) else { return false }
			_ = saved.element.waitForExistence(timeout: max(0, min(2, deadline.timeIntervalSinceNow)))
		}
		return false
	}
}

extension XCTestCase {
	/// Both callers deliberately start the final verification outside the
	/// fleet section, on opposite sides, to exercise recovery in both directions.
	enum FleetRecoveryPosition {
		case above, below
	}

	@MainActor func requireFleetSettingsControl(_ id: String, in app: XCUIApplication, timeout: TimeInterval = 90) {
		let nav = FleetTestNavigator(app: app)
		XCTAssertTrue(nav.seekSettings(id, until: Date().addingTimeInterval(timeout)),
					  "Could not reveal \(id); ended at \(nav.location(nav.settings))")
	}

	@MainActor func requireBoardDeparture(_ departure: XCUIElement, in app: XCUIApplication) {
		let nav = FleetTestNavigator(app: app)
		let target = FleetTestNavigator.Landmark(name: "first departure", rank: 10, element: departure)
		XCTAssertTrue(nav.seek(target, among: nav.board, until: Date().addingTimeInterval(20), hittable: true),
					  "Could not reveal departure; ended at \(nav.location(nav.board))")
	}

	@MainActor func requireSavedFleetAndBrowse(in app: XCUIApplication, historyDays: Int, timeout: TimeInterval,
											   recovery: FleetRecoveryPosition? = nil) {
		let nav = FleetTestNavigator(app: app)
		let deadline = Date().addingTimeInterval(timeout)
		if let recovery {
			let anchor = recovery == .above ? "theme_subway" : "systemStatusSettings"
			XCTAssertTrue(nav.seekSettings(anchor, until: deadline, band: 0.24...0.42),
						  "Could not position the recovery control \(anchor); ended at \(nav.location(nav.settings))")
			XCTAssertFalse(nav.visible(app.buttons["fleetPackScope"]), "Recovery must start outside the fleet section")
			print("Fleet verification recovery from \(anchor)")
		}
		guard nav.waitForSavedManifest(until: deadline) else {
			XCTFail("The saved manifest was not shown within \(timeout) seconds after download; ended at \(nav.location(nav.settings))")
			return
		}
		let saved = app.staticTexts["savedFleetScope"]
		let expectedScope = "All car types · All estimated home yards · \(historyDays) days of history"
		XCTAssertEqual(saved.label, expectedScope, "The installed manifest must match the selected download scope")
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch.exists)
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadPaused"].firstMatch.exists)
		let manifest = XCTAttachment(screenshot: app.screenshot())
		manifest.name = "Saved manifest before revealing Browse saved fleet"
		manifest.lifetime = .keepAlways
		add(manifest)

		let open = app.buttons["openSavedFleet"]
		requireFleetSettingsControl("openSavedFleet", in: app)
		XCTAssertTrue(open.exists && open.isHittable, "The saved fleet browse action must be reachable; ended at \(nav.location(nav.settings))")
		open.tap()
		XCTAssertTrue(app.descendants(matching: .any)["fleetBrowser"].firstMatch.waitForExistence(timeout: 10))
		let notice = FleetTestNavigator.Landmark(name: "Saved scope notice", rank: 10, element: nav.savedNotice)
		XCTAssertTrue(nav.seek(notice, among: nav.inventory, until: Date().addingTimeInterval(10)),
					  "Browsing must load the installed fleet, not the live inventory; ended at \(nav.location(nav.inventory))")
		XCTAssertTrue(notice.element.label.contains(expectedScope), notice.element.label)
		let row = FleetTestNavigator.Landmark(name: "first saved inventory row", rank: 20, element: nav.inventoryRow)
		XCTAssertTrue(nav.seek(row, among: nav.inventory, until: Date().addingTimeInterval(10)),
					  "The saved fleet must contain browsable inventory rows; ended at \(nav.location(nav.inventory))")
		let browsed = XCTAttachment(screenshot: app.screenshot())
		browsed.name = "Installed fleet opened with saved inventory"
		browsed.lifetime = .keepAlways
		add(browsed)
	}

	/// For the relaunch path, recover to the stable scope/pack metadata as
	/// necessary and re-read the state rather than blindly walking the list.
	@MainActor func recoverFleetTransferSection(in app: XCUIApplication, until deadline: Date) -> Bool {
		let nav = FleetTestNavigator(app: app)
		let archive = app.staticTexts["fleetPackArchiveSize"]
		if archive.exists {
			return nav.seekSettings("fleetPackArchiveSize", until: deadline, band: 0.19...0.43, hittable: false)
		}
		return nav.seekSettings("fleetPackScope", until: deadline, band: 0.19...0.43, hittable: false)
	}

	@MainActor func fleetSettingsLocation(in app: XCUIApplication) -> String {
		let nav = FleetTestNavigator(app: app)
		return nav.location(nav.settings)
	}
}
