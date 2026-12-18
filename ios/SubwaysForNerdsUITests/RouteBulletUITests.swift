import XCTest

/// Route bullets keep their MTA shape at every text size, and VoiceOver names each
/// line once, the same way on its bullet, its departure rows and its filter button.
@MainActor
final class RouteBulletUITests: XCTestCase {
	private let largest = "UICTContentSizeCategoryAccessibilityXXXL"
	/// The small bullet's side at the default text size; the diamond is drawn 18% wider.
	private let side = 25.0

	func testBulletKeepsItsDefaultSize() {
		let app = launch()
		let frame = departureBullet("Line 4", in: app).frame
		XCTAssertEqual(frame.width, side, accuracy: 0.5)
		XCTAssertEqual(frame.height, side, accuracy: 0.5)
	}

	/// At the largest accessibility size the circle grows with its letter instead of
	/// staying narrow while the letter grows past it.
	func testBulletGrowsWithItsLetterAtTheLargestTextSize() {
		let app = launch(contentSize: largest)
		for name in ["Line 4", "Line 6"] {
			let frame = departureBullet(name, in: app).frame
			XCTAssertEqual(frame.width, frame.height, accuracy: 1, "\(name) stays round: \(frame)")
			XCTAssertGreaterThan(frame.height, 2 * side, "\(name) grows with its letter: \(frame)")
		}
		screenshot("ax5-union-board", app: app)
	}

	/// Every global and widget line switch exposes one name, by the bullet's rule, at default
	/// and the largest text size. The observed labels are attached as names-<size>.tsv.
	func testLineSwitchesExposeOneName() {
		for (size, contentSize) in [("default", nil), ("ax5", largest)] as [(String, String?)] {
			let app = launch(contentSize: contentSize)
			app.buttons["toggleFavorite"].tap()
			selectStation("path-hob", query: "Hoboken PATH", in: app)
			app.buttons["toggleFavorite"].tap()
			tab("Settings", in: app).tap()
			let lines = app.buttons["lineVisibilitySettings"]
			scrollTo(lines, in: app)
			lines.tap()
			XCTAssertTrue(app.buttons["enableAllLines"].waitForExistence(timeout: 5))
			var names = switchLabels(prefix: "globalLine_", in: app)
			XCTAssertGreaterThanOrEqual(names.count, 30, "Every global line switch was read")
			for (key, name) in [("A", "Line A"), ("Q", "Line Q"), ("S", "Line S"), ("SIR", "Line SIR"), ("PATH-HOB-33", "PATH HOB–33"), ("NJT-HBLR", "NJ Transit Hudson–Bergen Light Rail")] {
				XCTAssertEqual(names["globalLine_" + key], name)
			}
			app.navigationBars.buttons.firstMatch.tap()
			for (station, expected) in [("602", [("4", "Line 4"), ("6", "Line 6"), ("Q", "Line Q")]), ("path-hob", [("PATH-HOB-33", "PATH HOB–33")])] {
				let filters = app.buttons["widgetFilters_" + station]
				scrollTo(filters, in: app)
				filters.tap()
				XCTAssertTrue(app.buttons["widgetAllLines"].waitForExistence(timeout: 5))
				let widget = switchLabels(prefix: "widgetRoute_", in: app)
				for (route, name) in expected { XCTAssertEqual(widget["widgetRoute_" + route], name, "Widget lines at \(station)") }
				for (id, label) in widget { names["\(station)/\(id)"] = label }
				app.navigationBars.buttons.firstMatch.tap()
			}
			for (id, label) in names { XCTAssertFalse(label.contains(", "), "\(id) reads \(label)") }
			let dump = XCTAttachment(string: names.sorted { $0.key < $1.key }.map { "\($0.key)\t\($0.value)" }.joined(separator: "\n") + "\n")
			dump.name = "names-\(size).tsv"
			dump.lifetime = .keepAlways
			add(dump)
			app.terminate()
		}
	}

	/// Needs the fixture server started with FIXTURE_EXPRESS=1, which relabels two 6 trains at Union Sq.
	func testExpressDiamondKeepsItsProportionsAndItsName() throws {
		try requireExpressFixture()
		var app = launch()
		let filter = app.buttons["routeFilter_6X"]
		XCTAssertTrue(filter.waitForExistence(timeout: 20))
		XCTAssertEqual(filter.label, "Filter line 6 express")
		XCTAssertEqual(app.buttons["routeFilter_4"].label, "Filter line 4")
		filter.tap()
		XCTAssertTrue(filter.isSelected)
		let frame = departureBullet("Line 6 express", in: app).frame
		XCTAssertEqual(frame.width, side * 1.18, accuracy: 0.5)
		XCTAssertEqual(frame.height, side * 1.18, accuracy: 0.5)
		XCTAssertTrue(departures(in: app).firstMatch.label.hasPrefix("Line 6 express"))
		screenshot("default-6X-filter", app: app)
		app.terminate()

		app = launch(contentSize: largest)
		let large = departureBullet("Line 6 express", in: app).frame
		XCTAssertEqual(large.width, large.height, accuracy: 1, "The diamond keeps its proportions: \(large)")
		XCTAssertGreaterThan(large.height, 2 * side * 1.18, "The diamond grows with its number: \(large)")
		// The drawn points stay inside their departure row, which clips at its edges.
		let row = departures(in: app).matching(NSPredicate(format: "label BEGINSWITH 'Line 6 express'")).firstMatch.frame
		XCTAssertGreaterThanOrEqual(large.minY, row.minY, "The top point stays inside the row: \(large) in \(row)")
		screenshot("ax5-6X-departure", app: app)
	}

	/// Screens for visual review, not assertions: Settings > Lines and a selected express filter
	/// in a dark and a light theme, and the medium widget preview in Default and Tinted.
	func testCaptureRouteBulletScreens() throws {
		try requireExpressFixture()
		for (size, contentSize) in [("default", nil), ("ax5", largest)] as [(String, String?)] {
			let app = launch(contentSize: contentSize)
			for (appearance, theme) in [("dark", "subway"), ("light", "nyc-ferry")] {
				tab("Settings", in: app).tap()
				let choice = app.buttons["theme_" + theme]
				scrollTo(choice, in: app)
				choice.tap()
				let lines = app.buttons["lineVisibilitySettings"]
				scrollTo(lines, in: app)
				lines.tap()
				for key in ["J", "N", "S"] {
					let control = app.switches["globalLine_" + key]
					scrollTo(control, in: app)
					screenshot("\(size)-\(appearance)-lines-\(key)", app: app)
				}
				app.navigationBars.buttons.firstMatch.tap()
				tab("Board", in: app).tap()
				let filter = app.buttons["routeFilter_6X"]
				revealFilter(filter, in: app)
				filter.tap()
				screenshot("\(size)-\(appearance)-board-6X", app: app)
				let bullet = departureBullet("Line 6 express", in: app)
				if !bullet.isHittable { scrollTo(bullet, in: app) }
				screenshot("\(size)-\(appearance)-board-6X-departure", app: app)
				revealFilter(filter, in: app)
				filter.tap()
			}
			if contentSize == nil {
				tab("Settings", in: app).tap()
				let previews = app.buttons["widgetPreviews"]
				scrollTo(previews, in: app)
				previews.tap()
				app.buttons["widgetPreviewFamily"].firstMatch.tap()
				app.buttons["Medium"].firstMatch.tap()
				screenshot("default-widget-medium-default", app: app)
				app.switches["widgetPreviewTinted"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
				screenshot("default-widget-medium-tinted", app: app)
			}
			app.terminate()
		}
	}

	private func requireExpressFixture() throws {
		guard ProcessInfo.processInfo.environment["SFN_EXPRESS_UI_FIXTURE"] == "1" else { throw XCTSkip("Requires FIXTURE_EXPRESS=1 fixture server") }
	}

	private func launch(contentSize: String? = nil) -> XCUIApplication {
		continueAfterFailure = false
		let app = XCUIApplication()
		app.launchEnvironment["SFN_API_BASE_URL"] = ProcessInfo.processInfo.environment["SFN_WIDGET_QA_API"] ?? "http://127.0.0.1:8092/subwaysForNerds/api/v1/"
		app.launchEnvironment["SFN_SIMULATE_OUTAGE"] = "0"
		app.launchEnvironment["SFN_RESET_STATE"] = "1"
		app.launchEnvironment["SFN_DISABLE_LOCATION"] = "1"
		app.launchEnvironment["SFN_TEST_NOW"] = String(ISO8601DateFormatter().date(from: "2026-09-06T00:59:40Z")!.timeIntervalSince1970)
		if let contentSize { app.launchArguments += ["-UIPreferredContentSizeCategoryName", contentSize] }
		app.launch()
		XCTAssertTrue(app.buttons["selectedStation"].waitForExistence(timeout: 20))
		XCTAssertTrue(app.buttons["direction_ALL"].waitForExistence(timeout: 20))
		return app
	}

	private func departures(in app: XCUIApplication) -> XCUIElementQuery {
		app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'departure_'"))
	}

	/// The bullet inside a departure row, scrolled vertically on screen. Its size is measured, so it
	/// need not be hittable: a wide row at the largest text size can push it past the left edge.
	private func departureBullet(_ name: String, in app: XCUIApplication) -> XCUIElement {
		let bullet = departures(in: app).staticTexts.matching(NSPredicate(format: "label == %@", name)).firstMatch
		for _ in 0..<12 {
			let y = bullet.exists ? bullet.frame.midY : .infinity
			if (120...720).contains(y) { break }
			if y < 120 { app.swipeDown() } else { app.swipeUp() }
		}
		XCTAssertTrue(bullet.waitForExistence(timeout: 10), "\(name) is on screen")
		return bullet
	}

	/// Scrolls the board to its top, then drags the horizontal line filter strip until the filter shows.
	private func revealFilter(_ filter: XCUIElement, in app: XCUIApplication) {
		let all = app.buttons["allLines"]
		for _ in 0..<8 where !(all.exists && all.isHittable) { app.swipeDown() }
		XCTAssertTrue(all.waitForExistence(timeout: 10))
		let y = all.frame.midY, window = app.windows.firstMatch, width = window.frame.width
		for _ in 0..<12 where !(filter.isHittable && filter.frame.maxX <= width - 16) {
			// Short drags toward the filter, so the strip cannot overshoot it.
			let left = filter.isHittable || filter.frame.midX > width / 2
			let start = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: width * (left ? 0.85 : 0.6), dy: y))
			start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: left ? -50 : 50, dy: 0)))
		}
		XCTAssertTrue(filter.isHittable, "The 6X filter is on screen")
	}

	/// Identifier and label of every switch with the prefix, scrolling through the list.
	private func switchLabels(prefix: String, in app: XCUIApplication) -> [String: String] {
		var names = [String: String](), unchanged = 0
		while unchanged < 3 {
			let count = names.count
			for control in app.switches.matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix)).allElementsBoundByIndex where control.exists {
				names[control.identifier] = control.label
			}
			unchanged = names.count == count ? unchanged + 1 : 0
			app.swipeUp()
		}
		return names
	}

	private func selectStation(_ id: String, query: String, in app: XCUIApplication) {
		tab("Board", in: app).tap()
		app.buttons["findStation"].tap()
		let search = app.searchFields.firstMatch
		XCTAssertTrue(search.waitForExistence(timeout: 5))
		search.tap(); search.typeText(query)
		let station = app.buttons["station_" + id]
		XCTAssertTrue(station.waitForExistence(timeout: 5))
		station.tap()
		XCTAssertTrue(app.buttons["toggleFavorite"].waitForExistence(timeout: 10))
	}

	private func tab(_ name: String, in app: XCUIApplication) -> XCUIElement {
		app.tabBars.buttons[name].exists ? app.tabBars.buttons[name] : app.buttons[name].firstMatch
	}

	private func scrollTo(_ element: XCUIElement, in app: XCUIApplication, towardTop: Bool = false) {
		for upward in [towardTop, !towardTop] {
			for _ in 0..<12 {
				if element.exists && element.isHittable { return }
				if upward { app.swipeDown() } else { app.swipeUp() }
			}
		}
		XCTAssertTrue(element.waitForExistence(timeout: 10))
		XCTAssertTrue(element.isHittable)
	}

	private func screenshot(_ name: String, app: XCUIApplication) {
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = name
		attachment.lifetime = .keepAlways
		add(attachment)
	}
}
