import BackgroundTasks
import FleetOffline
import Foundation
import os
import UIKit

/// Keeps a fleet download the user started going while the app is not on screen.
///
/// - The archive moves through one background `URLSession` per process, which the system carries
///   out of process and which relaunches the app when it finishes. It needs no background mode.
/// - Verifying and importing run under a `BGContinuedProcessingTask`, submitted only right after the
///   user taps Download or Resume, so the system shows its progress. Its expiration pauses only the
///   install; the transfer keeps going.
/// - Where that task is unavailable or declined, a short `beginBackgroundTask` covers an install in
///   progress, and an install it cannot finish completes the next time the app is in the foreground.
@MainActor final class FleetBackground {
	static let shared = FleetBackground()
	private static var bundleIdentifier: String { Bundle.main.bundleIdentifier ?? "nyc.juliet.subwaysfornerds" }
	static var sessionIdentifier: String { bundleIdentifier + ".fleet-archive" }
	/// Matches `BGTaskSchedulerPermittedIdentifiers`: `$(PRODUCT_BUNDLE_IDENTIFIER).fleet-download.*`.
	static var taskPrefix: String { bundleIdentifier + ".fleet-download." }
	/// The same folder `AppModel` keeps the saved fleet in, for a launch that starts with session events.
	static var defaultDirectory: URL {
		FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
			.appendingPathComponent("SubwaysForNerds", isDirectory: true)
			.appendingPathComponent("FleetDownload", isDirectory: true)
	}

	private let log = Logger(subsystem: "nyc.juliet.subways", category: "fleet-background")
	private(set) var fleet: (store: OfflineFleetStore, coordinator: FleetDownloadCoordinator)?
	private var status: FleetDownloadStatus = .idle
	private var observer: Task<Void, Never>?
	/// The system's completion handler for session events, called exactly once on every path.
	private let sessionCompletion = SessionEventsCompletion()
	/// Why a launch could not open the fleet folder, shown the next time the app is in the foreground.
	private var startupFailure: String?
	private var continued: BGContinuedProcessingTask?
	private var continuedStage: FleetDownloadProgress.Stage?
	private var backgroundTime: UIBackgroundTaskIdentifier = .invalid

	private init() {}

	/// The one store and coordinator for this process, created on first use. Creating the
	/// background session is also what makes the system deliver events it holds for the app.
	func fleet(directory: URL) -> (store: OfflineFleetStore, coordinator: FleetDownloadCoordinator)? {
		if let fleet { return fleet }
		let store: OfflineFleetStore
		do { store = try OfflineFleetStore(directory: directory) }
		catch {
			log.error("Fleet storage could not be opened: \(error.localizedDescription, privacy: .public)")
			startupFailure = "The offline fleet folder could not be opened while the app was in the background. A download in progress may need Resume."
			return nil
		}
		let coordinator = FleetDownloadCoordinator(directory: directory, store: store,
			configuration: FleetArchiveTransfer.backgroundConfiguration(identifier: Self.sessionIdentifier),
			backgroundEventsFinished: { Task { @MainActor in FleetBackground.shared.sessionEventsFinished() } })
		fleet = (store, coordinator)
		observer = Task { [weak self] in
			for await status in await coordinator.statuses() { self?.update(status) }
		}
		return fleet
	}

	func handleEvents(forSession identifier: String, completion: @escaping () -> Void) {
		guard identifier == Self.sessionIdentifier else { completion(); return }
		log.notice("The system woke the app for fleet archive session events")
		sessionCompletion.store(completion)
		// Recreating the session is what delivers its events. Without a store there is no session,
		// so nothing would ever report the events finished: release the system now.
		guard fleet(directory: Self.defaultDirectory) != nil else {
			sessionCompletion.finish()
			return
		}
	}

	/// A failure from a launch the user did not see, reported once.
	func takeStartupFailure() -> String? {
		defer { startupFailure = nil }
		return startupFailure
	}

	/// Asks the system to keep the app running for the download the user just started or resumed.
	/// Without it the transfer still continues in the background session.
	func beginUserInitiatedWork() {
		guard continued == nil else { return }
		let identifier = Self.taskPrefix + UUID().uuidString
		let scheduler = BGTaskScheduler.shared
		// Continued-processing handlers may be registered after launch, once per identifier.
		let registered = scheduler.register(forTaskWithIdentifier: identifier, using: .main) { task in
			MainActor.assumeIsolated { FleetBackground.shared.run(task) }
		}
		guard registered else { log.notice("Continued processing is not permitted for \(identifier, privacy: .public)"); return }
		let request = BGContinuedProcessingTaskRequest(identifier: identifier, title: Self.title, subtitle: FleetDownloadProgress.Stage.downloading.label)
		// Start now or not at all; a queued request could begin after the download is over.
		request.strategy = .fail
		do { try scheduler.submit(request) }
		catch { log.notice("Continued processing unavailable: \(error.localizedDescription, privacy: .public)") }
	}

	private static let title = "Saving the offline fleet"

	private func run(_ task: BGTask) {
		guard let task = task as? BGContinuedProcessingTask, status.isActive, continued == nil else {
			task.setTaskCompleted(success: false)
			return
		}
		continued = task
		continuedStage = nil
		task.progress.totalUnitCount = 1_000
		task.expirationHandler = { @Sendable in
			Task { @MainActor in FleetBackground.shared.continuedProcessingExpired() }
		}
		reportContinued(status)
	}

	private func continuedProcessingExpired() {
		// The system needs the time back: stop only the install, which resumes later from the saved archive.
		if case .installing = status, let coordinator = fleet?.coordinator { Task { await coordinator.pauseInstall() } }
		finishContinued(success: false)
	}

	private func update(_ value: FleetDownloadStatus) {
		status = value
		if case .installing = value { holdBackgroundTime() } else { releaseBackgroundTime() }
		reportContinued(value)
	}

	private func reportContinued(_ value: FleetDownloadStatus) {
		guard let continued else { return }
		switch value {
		case .downloading(let progress), .installing(let progress):
			continued.progress.completedUnitCount = Int64((min(1, progress.fraction) * 1_000).rounded(.down))
			if progress.stage != continuedStage {
				continuedStage = progress.stage
				continued.updateTitle(Self.title, subtitle: progress.stage.label)
			}
		case .downloaded:
			break
		case .installed:
			continued.progress.completedUnitCount = 1_000
			finishContinued(success: true)
		case .idle, .paused, .expired, .failed:
			finishContinued(success: false)
		}
	}

	private func finishContinued(success: Bool) {
		continued?.setTaskCompleted(success: success)
		continued = nil
		continuedStage = nil
	}

	/// The session delivered everything it held. An install that just began gets background time
	/// before the system is told, since telling it lets the app be suspended again.
	private func sessionEventsFinished() {
		guard let coordinator = fleet?.coordinator else { sessionCompletion.finish(); return }
		Task {
			var installing = false
			if case .installing = await coordinator.status { installing = true; holdBackgroundTime() }
			log.notice("Fleet archive session events delivered; installing: \(installing, privacy: .public)")
			sessionCompletion.finish()
		}
	}

	private func holdBackgroundTime() {
		guard backgroundTime == .invalid else { return }
		backgroundTime = UIApplication.shared.beginBackgroundTask(withName: "Install the offline fleet") {
			// Out of time: pause the install; it finishes the next time the app is open.
			if let coordinator = FleetBackground.shared.fleet?.coordinator { Task { await coordinator.pauseInstall() } }
			FleetBackground.shared.releaseBackgroundTime()
		}
	}

	private func releaseBackgroundTime() {
		guard backgroundTime != .invalid else { return }
		UIApplication.shared.endBackgroundTask(backgroundTime)
		backgroundTime = .invalid
	}
}
