import XCTest

/// Leaves the app while a fleet pack prepares or downloads, through the fixture server's background
/// port (`FIXTURE_BACKGROUND_PORT`): a fleet archive body takes about 15 seconds there and every
/// other response about 3, so the app is away for most of the transfer.
@MainActor final class FleetPackBackgroundUITests: XCTestCase {
	func testDownloadFinishesWhileTheAppIsInTheBackground() {
		let app = launch()
		startDownload(in: app)
		screenshot("Download running before leaving the app", app: app)
		XCUIDevice.shared.press(.home)
		XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.wait(for: .runningBackgroundSuspended, timeout: 5))
		// Give the transfer time to finish while away. The UI can prove
		// saved state on return, not the exact instant of background completion.
		Thread.sleep(forTimeInterval: 20)
		app.activate()
		let saved = app.staticTexts["savedFleetScope"]
		if !saved.waitForExistence(timeout: 8) { app.swipeDown() }
		XCTAssertTrue(saved.waitForExistence(timeout: 2), "The manifest was not saved after returning from the background")
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch.exists)
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadPaused"].firstMatch.exists)
		let open = app.buttons["openSavedFleet"]
		reveal(open, in: app)
		XCTAssertTrue(open.exists && open.isHittable, "Saved fleet must be reachable below the saved manifest")
		screenshot("Saved fleet after returning", app: app)
		open.tap()
		XCTAssertTrue(app.descendants(matching: .any)["fleetBrowser"].firstMatch.waitForExistence(timeout: 10))
		XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Saved scope:")).firstMatch.waitForExistence(timeout: 10))
	}

	func testPreparingSurvivesLeavingTheApp() {
		let app = launch()
		tab("Settings", in: app).tap()
		let prepare = app.buttons["checkFleetDownload"]
		reveal(prepare, in: app)
		prepare.tap()
		let preparing = app.descendants(matching: .any)["preparingFleetPack"].firstMatch
		XCTAssertTrue(preparing.waitForExistence(timeout: 10))
		XCUIDevice.shared.press(.home)
		XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.wait(for: .runningBackgroundSuspended, timeout: 5))
		Thread.sleep(forTimeInterval: 8)
		app.activate()
		let download = waitForPreparedPack(in: app)
		XCTAssertTrue(download.exists, "Preparing did not continue after returning to the app")
		XCTAssertNil(failureText(in: app), "Leaving the app must not show a preparation error")
		screenshot("Prepared after leaving and returning", app: app)
	}

	func testTerminatingMidDownloadReattachesOrOffersResume() {
		let app = launch()
		startDownload(in: app)
		app.terminate()
		app.launchEnvironment.removeValue(forKey: "SFN_RESET_STATE")
		app.launch()
		XCTAssertTrue(tab("Settings", in: app).waitForExistence(timeout: 10))
		tab("Settings", in: app).tap()
		reveal(app.buttons["fleetPackScope"], in: app)
		let open = app.buttons["openSavedFleet"], resume = app.buttons["resumeFleetDownload"]
		let progress = app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch
		// Without a visible bar or Resume, the session finished the transfer before the row was read.
		let unseen = "finished before the row was visible"
		var path = unseen
		let deadline = Date().addingTimeInterval(90)
		while Date() < deadline, !open.exists {
			if resume.exists && resume.isHittable {
				path = "resumed"
				screenshot("Paused download offers Resume after relaunch", app: app)
				resume.tap()
			} else if progress.exists {
				if path == unseen { path = "reattached"; screenshot("Download reattached after relaunch", app: app) }
				_ = open.waitForExistence(timeout: 2)
			} else if !open.waitForExistence(timeout: 1) {
				app.swipeUp()
			}
		}
		XCTAssertTrue(open.exists, "The download neither reattached nor offered Resume (\(path))")
		XCTAssertNil(failureText(in: app))
		screenshot("Saved fleet after relaunch (\(path))", app: app)
	}

	/// `SFN_TEST_FLEET_DOWNLOAD=interrupt` stops each new transfer right after it starts, as a force
	/// quit would, so the paused row and its Resume button can be checked on a simulator. This checks
	/// Settings and the model, so it uses an in-process session rather than the system's daemon.
	func testPausedDownloadOffersResumeAndFinishes() {
		let app = launch(fleetDownload: "interrupt", session: "foreground")
		tab("Settings", in: app).tap()
		let prepare = app.buttons["checkFleetDownload"]
		reveal(prepare, in: app)
		prepare.tap()
		let download = waitForPreparedPack(in: app)
		reveal(download, in: app)
		download.tap()
		let paused = app.descendants(matching: .any)["fleetDownloadPaused"].firstMatch
		XCTAssertTrue(paused.waitForExistence(timeout: 20), "The interrupted download did not show its paused row")
		XCTAssertTrue(paused.label.contains("paused before it finished"), paused.label)
		let resume = app.buttons["resumeFleetDownload"]
		XCTAssertTrue(resume.exists)
		XCTAssertTrue(app.buttons["cancelFleetDownload"].exists)
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch.exists)
		screenshot("Paused download with Resume", app: app)
		reveal(resume, in: app)
		resume.tap()
		XCTAssertTrue(app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch.waitForExistence(timeout: 10))
		XCTAssertTrue(app.buttons["openSavedFleet"].waitForExistence(timeout: 90), "Resume did not finish the download")
		XCTAssertFalse(paused.exists)
		screenshot("Saved fleet after Resume", app: app)
	}

	/// `SFN_TEST_FLEET_DOWNLOAD=expire` points the download at an archive the server never issued, so
	/// the transfer gets a real 404 and the app prepares the same selection again.
	func testExpiredArchivePreparesTheSameSelectionAgain() {
		let app = launch(fleetDownload: "expire", session: "foreground")
		tab("Settings", in: app).tap()
		let prepare = app.buttons["checkFleetDownload"]
		reveal(prepare, in: app)
		prepare.tap()
		let download = waitForPreparedPack(in: app)
		reveal(download, in: app)
		download.tap()
		let notice = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "The previous archive expired")).firstMatch
		XCTAssertTrue(notice.waitForExistence(timeout: 60), "The expired archive was not prepared again")
		XCTAssertTrue(app.buttons["downloadFleet"].waitForExistence(timeout: 10))
		XCTAssertTrue(app.descendants(matching: .any)["fleetPackArchiveSize"].firstMatch.exists)
		XCTAssertFalse(app.buttons["openSavedFleet"].exists)
		XCTAssertFalse(app.descendants(matching: .any)["fleetDownloadPaused"].firstMatch.exists)
		screenshot("Fresh pack after the archive expired", app: app)
	}

	/// Prepares the default scope and starts its download, stopping while the archive is still arriving.
	private func startDownload(in app: XCUIApplication) {
		tab("Settings", in: app).tap()
		let prepare = app.buttons["checkFleetDownload"]
		reveal(prepare, in: app)
		XCTAssertFalse(app.buttons["openSavedFleet"].exists)
		prepare.tap()
		let download = waitForPreparedPack(in: app)
		reveal(download, in: app)
		download.tap()
		let progress = app.descendants(matching: .any)["fleetDownloadProgress"].firstMatch
		XCTAssertTrue(progress.waitForExistence(timeout: 10))
		XCTAssertTrue(app.staticTexts["fleetDownloadContinues"].exists)
		XCTAssertFalse(app.buttons["openSavedFleet"].exists, "The archive arrived before the test could leave the app")
	}

	private func launch(fleetDownload: String? = nil, session: String? = nil) -> XCUIApplication {
		continueAfterFailure = false
		let app = XCUIApplication()
		app.launchEnvironment["SFN_RESET_STATE"] = "1"
		if let fleetDownload { app.launchEnvironment["SFN_TEST_FLEET_DOWNLOAD"] = fleetDownload }
		if let session { app.launchEnvironment["SFN_TEST_FLEET_SESSION"] = session }
		app.launchEnvironment["SFN_DISABLE_LOCATION"] = "1"
		app.launchEnvironment["SFN_API_BASE_URL"] = ProcessInfo.processInfo.environment["SFN_BACKGROUND_QA_API"] ?? "http://127.0.0.1:8094/subwaysForNerds/api/v1/"
		app.launch()
		XCTAssertTrue(tab("Settings", in: app).waitForExistence(timeout: 10))
		return app
	}

	/// Any visible wording of a stopped or failed preparation or download.
	private func failureText(in app: XCUIApplication) -> String? {
		let predicate = NSPredicate(format: "label CONTAINS[c] 'stopped' OR label CONTAINS[c] 'network connection' OR label CONTAINS[c] 'timed out' OR label CONTAINS[c] 'Could not prepare' OR label CONTAINS[c] 'incomplete'")
		let match = app.staticTexts.containing(predicate).firstMatch
		return match.exists ? match.label : nil
	}

	private func tab(_ name: String, in app: XCUIApplication) -> XCUIElement {
		app.tabBars.buttons[name].exists ? app.tabBars.buttons[name] : app.buttons[name].firstMatch
	}
	/// Every response on this port takes seconds, so wait in place for the preparing bar to give way to
	/// the Download button; scrolling meanwhile would carry the row out of the list's realized range.
	private func waitForPreparedPack(in app: XCUIApplication) -> XCUIElement {
		let preparing = app.descendants(matching: .any)["preparingFleetPack"].firstMatch
		_ = preparing.waitForExistence(timeout: 10)
		XCTAssertTrue(preparing.waitForNonExistence(timeout: 120), "The fleet pack never finished preparing")
		let download = app.buttons["downloadFleet"]
		if !download.waitForExistence(timeout: 5) { screenshot("Download button missing after preparing", app: app) }
		return download
	}
	private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
		for _ in 0..<20 {
			if element.exists && element.isHittable { return }
			app.swipeUp()
		}
	}
	private func screenshot(_ name: String, app: XCUIApplication) {
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = name
		attachment.lifetime = .keepAlways
		add(attachment)
	}
}
