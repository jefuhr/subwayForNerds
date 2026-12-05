import UIKit
import XCTest

/// Store listings require the app version and the MTA licensing statement on every screen. Each list is swiped to
/// its end, where the footer is the last section. The UI test bundle is built from the same MARKETING_VERSION and
/// CURRENT_PROJECT_VERSION as the app, so the expected line is read at runtime rather than written here.
@MainActor final class AppFooterUITests: XCTestCase {
	private let licensed = "Officially licensed by the Metropolitan Transportation Authority."
	private var versionLine: String {
		let info = Bundle(for: AppFooterUITests.self).infoDictionary
		let version = info?["CFBundleShortVersionString"] as? String ?? ""
		let build = info?["CFBundleVersion"] as? String ?? ""
		return "Subway Nerds \(version) (\(build))"
	}

	func testBoardTrainDetailsAndSettingsEndWithTheFooter() {
		let app = launch()
		XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'departure_'")).firstMatch.waitForExistence(timeout: 20))
		let boardFooter = assertFooterEnds(app, screenshot: "app-footer-board-dark")
		assertReadable(boardFooter, in: app, theme: "subway")

		swipeToTop(app)
		let departure = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'departure_'")).firstMatch
		XCTAssertTrue(departure.waitForExistence(timeout: 10))
		departure.tap()
		XCTAssertTrue(app.descendants(matching: .any)["trainDetails"].firstMatch.waitForExistence(timeout: 10))
		assertFooterEnds(app, screenshot: "app-footer-train-dark")

		app.tab("Settings").tap()
		XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
		assertFooterEnds(app, screenshot: "app-footer-settings-dark")
	}

	/// NYC Ferry is the default light theme and Cinnamoroll the lowest-contrast custom one; themes are chosen by id.
	func testFooterReadsInLightThemes() {
		let app = launch()
		app.tab("Settings").tap()
		XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
		for id in ["nyc-ferry", "cinnamoroll"] {
			let theme = app.buttons["theme_\(id)"]
			for _ in 0..<12 where !(theme.exists && theme.isHittable) { app.swipeDown() }
			for _ in 0..<12 where !(theme.exists && theme.isHittable) { app.swipeUp() }
			theme.tap()
			let footer = assertFooterEnds(app, screenshot: "app-footer-settings-light-\(id)")
			assertReadable(footer, in: app, theme: id)
		}
		app.tab("Board").tap()
		XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'departure_'")).firstMatch.waitForExistence(timeout: 20))
		let footer = assertFooterEnds(app, screenshot: "app-footer-board-light-cinnamoroll")
		assertReadable(footer, in: app, theme: "cinnamoroll")
	}

	/// The Debug-only widget previews screen is an app screen too; the widgets it renders stay without a footer.
	func testWidgetPreviewsEndWithTheFooter() {
		let app = launch()
		app.tab("Settings").tap()
		let previews = app.buttons["widgetPreviews"]
		for _ in 0..<20 where !(previews.exists && previews.isHittable) { app.swipeUp() }
		previews.tap()
		XCTAssertTrue(app.navigationBars["Widget previews"].waitForExistence(timeout: 10))
		assertFooterEnds(app, screenshot: "app-footer-widget-previews-dark")
	}

	/// At the largest standard Dynamic Type size the footer still ends Settings, whole and on screen.
	func testFooterFitsAtExtraExtraExtraLargeText() {
		let app = launch(contentSize: "UICTContentSizeCategoryXXXL")
		app.tab("Settings").tap()
		XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
		let footer = assertFooterEnds(app, screenshot: "app-footer-settings-xxxl")
		XCTAssertLessThanOrEqual(footer.frame.maxX, app.frame.maxX, "The footer runs off the screen")
		// caption2 grows from 11pt to 17pt at XXXL; two lines at the default size are about 28pt tall.
		XCTAssertGreaterThan(footer.frame.height, 40, "The footer did not grow with Dynamic Type: \(footer.frame)")
	}

	/// The track map is held back from the 0.8.0 store release, so default builds show no Map tab.
	func testDefaultBuildsLeaveOutTheMapTab() {
		let app = launch()
		for name in ["Board", "Fleet", "Settings"] { XCTAssertTrue(app.tab(name).waitForExistence(timeout: 10), "No \(name) tab") }
		XCTAssertFalse(app.tab("Map").exists, "Store builds must not show the Map tab")
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = "deferred-track-map-tabs"
		attachment.lifetime = .keepAlways
		add(attachment)
	}

	/// The map isn't a list: the footer has its own row below the map, or sits under the notice when the artwork isn't installed.
	/// It needs SFN_TRACK_MAP_ENABLED=YES, so it runs through scripts/test-track-map-ios.sh.
	func testTrackMapShowsTheFooter() {
		let app = launch()
		app.tab("Map").tap()
		let footer = app.descendants(matching: .any).matching(identifier: "app-footer").firstMatch
		XCTAssertTrue(footer.waitForExistence(timeout: 20), "No app footer on the map")
		XCTAssertTrue(footer.isHittable)
		XCTAssertTrue(footer.label.contains(versionLine), "Footer reads \(footer.label), expected \(versionLine)")
		XCTAssertTrue(footer.label.contains(licensed), "Footer reads \(footer.label)")
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = "app-footer-map-dark"
		attachment.lifetime = .keepAlways
		add(attachment)
	}

	/// Side by side, the fleet's empty detail column is its own screen area, so it ends with the footer too.
	func testTabletFleetPlaceholderEndsWithTheFooter() throws {
		try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "The empty fleet detail column exists only side by side")
		XCUIDevice.shared.orientation = .landscapeLeft
		let app = launch()
		app.tab("Fleet").tap()
		XCTAssertTrue(app.staticTexts["Choose a car or consist"].waitForExistence(timeout: 20))
		let placeholder = app.staticTexts["Choose a car or consist"].frame
		let column = app.descendants(matching: .any)["fleetDetailPlaceholder"]
		XCTAssertTrue(column.waitForExistence(timeout: 5), "No fleet detail placeholder column")
		let footer = column.descendants(matching: .any)["app-footer"]
		let frames = app.descendants(matching: .any).matching(identifier: "app-footer").allElementsBoundByIndex.map { "\($0.frame)" }
		XCTAssertTrue(footer.exists, "No app footer in the fleet detail column; footers on screen: \(frames)")
		XCTAssertTrue(footer.isHittable)
		XCTAssertGreaterThan(footer.frame.minY, placeholder.maxY, "The footer sits below the placeholder")
		XCTAssertGreaterThan(footer.frame.maxY, app.frame.height * 0.8, "The footer reads as the bottom of the column")
		XCTAssertTrue(footer.label.contains(versionLine), "Footer reads \(footer.label), expected \(versionLine)")
		XCTAssertTrue(footer.label.contains(licensed), "Footer reads \(footer.label)")
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = "app-footer-tablet-fleet-placeholder"
		attachment.lifetime = .keepAlways
		add(attachment)
		XCUIDevice.shared.orientation = .portrait
	}

	/// Swipes until the footer is on screen, then once more: it stays on screen because nothing follows it.
	@discardableResult
	private func assertFooterEnds(_ app: XCUIApplication, screenshot name: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
		let footer = app.descendants(matching: .any).matching(identifier: "app-footer").firstMatch
		for _ in 0..<30 where !(footer.exists && footer.isHittable) { app.swipeUp() }
		app.swipeUp()
		XCTAssertTrue(footer.waitForExistence(timeout: 5), "No app footer", file: file, line: line)
		XCTAssertTrue(footer.isHittable, "The app footer is not on screen at the end of the list", file: file, line: line)
		// One combined accessibility element carries both lines. UI automation may still list the lines inside it,
		// but never as elements of their own outside the footer.
		XCTAssertTrue(footer.label.contains(versionLine), "Footer reads \(footer.label), expected \(versionLine)", file: file, line: line)
		XCTAssertTrue(footer.label.contains(licensed), "Footer reads \(footer.label)", file: file, line: line)
		let licensedLine = NSPredicate(format: "label == %@", licensed)
		XCTAssertEqual(app.staticTexts.matching(licensedLine).count, footer.staticTexts.matching(licensedLine).count, "The licensing line is outside the footer element", file: file, line: line)
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = name
		attachment.lifetime = .keepAlways
		add(attachment)
		return footer
	}

	/// Measures the rendered footer: its most contrasting glyph pixel against the surface it sits on, which is the
	/// most common color in its frame. Caption glyph stems are several pixels wide at 3x, so solid text pixels exist.
	private func assertReadable(_ footer: XCUIElement, in app: XCUIApplication, theme: String, file: StaticString = #filePath, line: UInt = #line) {
		let image = app.screenshot().image
		guard let cg = image.cgImage else { return XCTFail("No screenshot pixels", file: file, line: line) }
		let scale = image.scale
		let crop = CGRect(x: footer.frame.minX * scale, y: footer.frame.minY * scale, width: footer.frame.width * scale, height: footer.frame.height * scale).integral
		guard let region = cg.cropping(to: crop) else { return XCTFail("Footer frame \(footer.frame) is off the screenshot", file: file, line: line) }
		let (width, height) = (region.width, region.height)
		var bytes = [UInt8](repeating: 0, count: width * height * 4)
		let drawn: Bool = bytes.withUnsafeMutableBytes { buffer in
			guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
				space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
			context.draw(region, in: CGRect(x: 0, y: 0, width: width, height: height))
			return true
		}
		guard drawn else { return XCTFail("Could not read the footer pixels", file: file, line: line) }
		var counts: [UInt32: Int] = [:]
		var pixels: [UInt32] = []
		for index in stride(from: 0, to: bytes.count, by: 4) {
			let rgb = UInt32(bytes[index]) << 16 | UInt32(bytes[index + 1]) << 8 | UInt32(bytes[index + 2])
			pixels.append(rgb)
			counts[rgb, default: 0] += 1
		}
		let surface = counts.max { $0.value < $1.value }!.key
		let ratio = pixels.map { contrast($0, surface) }.max() ?? 1
		XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(theme): footer text renders at \(ratio):1 on #\(String(surface, radix: 16))", file: file, line: line)
	}

	private func contrast(_ a: UInt32, _ b: UInt32) -> Double {
		func luminance(_ rgb: UInt32) -> Double {
			func channel(_ value: UInt32) -> Double { let c = Double(value & 255) / 255; return c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
			return 0.2126 * channel(rgb >> 16) + 0.7152 * channel(rgb >> 8) + 0.0722 * channel(rgb)
		}
		let (x, y) = (luminance(a), luminance(b))
		return (max(x, y) + 0.05) / (min(x, y) + 0.05)
	}

	private func swipeToTop(_ app: XCUIApplication) {
		let station = app.buttons["selectedStation"]
		for _ in 0..<30 where !(station.exists && station.isHittable) { app.swipeDown() }
	}

	private func launch(contentSize: String? = nil) -> XCUIApplication {
		continueAfterFailure = false
		let app = XCUIApplication()
		if let contentSize { app.launchArguments += ["-UIPreferredContentSizeCategoryName", contentSize] }
		app.launchEnvironment["SFN_API_BASE_URL"] = ProcessInfo.processInfo.environment["SFN_WIDGET_QA_API"] ?? "http://127.0.0.1:8092/subwaysForNerds/api/v1/"
		app.launchEnvironment["SFN_SIMULATE_OUTAGE"] = "0"
		app.launchEnvironment["SFN_RESET_STATE"] = "1"
		app.launchEnvironment["SFN_DISABLE_LOCATION"] = "1"
		app.launchEnvironment["SFN_TEST_NOW"] = String(ISO8601DateFormatter().date(from: "2026-09-06T00:59:40Z")!.timeIntervalSince1970)
		app.launch()
		XCTAssertTrue(app.buttons["selectedStation"].waitForExistence(timeout: 20))
		return app
	}
}

private extension XCUIApplication {
	/// iPhone shows a tab bar; iPad shows the same tabs at the top of the window.
	func tab(_ name: String) -> XCUIElement {
		tabBars.buttons[name].exists ? tabBars.buttons[name] : buttons[name].firstMatch
	}
}
