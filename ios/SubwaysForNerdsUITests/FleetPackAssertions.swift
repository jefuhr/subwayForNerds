import XCTest

/// The Settings list materializes only nearby SwiftUI rows. A saved manifest
/// is completion evidence; Browse saved fleet may still be below the viewport.
extension XCTestCase {
	@MainActor func requireSavedFleetAndBrowse(in app: XCUIApplication, historyDays: Int, timeout: TimeInterval) {
		let saved = app.staticTexts["savedFleetScope"]
		let update = app.buttons["downloadFleet"]
		let deadline = Date().addingTimeInterval(timeout)
		while Date() < deadline, !saved.exists {
			// If the stopped/update controls are realized but the manifest
			// above them is not, move back toward that materialized section.
			if update.exists && update.label == "Update fleet download" {
				app.swipeDown()
			}
			_ = saved.waitForExistence(timeout: max(0, min(2, deadline.timeIntervalSinceNow)))
		}
		guard saved.exists else {
			XCTFail("The saved manifest was not shown within \(timeout) seconds after download")
			return
		}
		let expectedScope = "All car types · All estimated home yards · \(historyDays) days of history"
		XCTAssertEqual(saved.label, expectedScope, "The installed manifest must match the selected download scope")
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch.exists)
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadPaused"].firstMatch.exists)
		let manifest = XCTAttachment(screenshot: app.screenshot())
		manifest.name = "Saved manifest before revealing Browse saved fleet"
		manifest.lifetime = .keepAlways
		add(manifest)

		let open = app.buttons["openSavedFleet"]
		let initiallyRealized = open.exists
		// Even a realized row may be underneath the floating tab bar.
		for _ in 0..<12 {
			if open.exists && open.isHittable && open.frame.midY < app.frame.height * 0.85 { break }
			let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
			start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35)))
		}
		XCTAssertTrue(open.exists && open.isHittable, "The saved fleet browse action must be reachable")
		print("Saved manifest verified; Browse initially realized: \(initiallyRealized)")
		open.tap()
		XCTAssertTrue(app.descendants(matching: .any)["fleetBrowser"].firstMatch.waitForExistence(timeout: 10))
		let notice = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Saved scope:")).firstMatch
		XCTAssertTrue(notice.waitForExistence(timeout: 10), "Browsing must load the installed fleet, not the live inventory")
		XCTAssertTrue(notice.label.contains(expectedScope), notice.label)
		let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "fleet_")).firstMatch
		for _ in 0..<12 {
			if row.exists { break }
			app.swipeUp()
		}
		XCTAssertTrue(row.waitForExistence(timeout: 10), "The saved fleet must contain browsable inventory rows")
		let browsed = XCTAttachment(screenshot: app.screenshot())
		browsed.name = "Installed fleet opened with saved inventory"
		browsed.lifetime = .keepAlways
		add(browsed)
	}
}
