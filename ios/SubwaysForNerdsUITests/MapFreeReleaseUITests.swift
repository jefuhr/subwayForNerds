import XCTest

// Run the dedicated first-release navigation check with -configuration Release.
// Debug intentionally retains the map and its existing recorded fixture suite.
#if !DEBUG
@MainActor
final class MapFreeReleaseUITests: XCTestCase {
	func testReleaseTabsExcludeMapAndStillNavigate() {
		let app = XCUIApplication()
		app.launchEnvironment["SFN_RELEASE_MAP_TEST"] = "1"
		app.launch()
		defer { app.terminate() }
		func tab(_ name: String) -> XCUIElement {
			app.tabBars.buttons[name].exists ? app.tabBars.buttons[name] : app.buttons[name].firstMatch
		}

		for name in ["Board", "Fleet", "Settings"] {
			XCTAssertTrue(tab(name).waitForExistence(timeout: 10), "Missing \(name) tab")
		}
		XCTAssertFalse(tab("Map").exists, "Distribution must not expose the deferred track map")

		tab("Fleet").tap()
		XCTAssertTrue(app.navigationBars["The fleet"].waitForExistence(timeout: 10))
		tab("Settings").tap()
		XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
		tab("Board").tap()
		XCTAssertTrue(app.buttons["findStation"].waitForExistence(timeout: 10))
		XCTAssertFalse(tab("Map").exists)

		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = "map-free-release-tabs"
		attachment.lifetime = .keepAlways
		add(attachment)
	}
}
#endif
