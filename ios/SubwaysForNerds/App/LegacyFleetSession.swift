import BackgroundTasks
import TransitCore
import UIKit

/// Drains work left by beta builds that used a background session.
@MainActor final class LegacyFleetSession: NSObject, UIApplicationDelegate, URLSessionDownloadDelegate {
	private var session: URLSession?
	private var completions: [() -> Void] = []
	private var drainedEvents = false

	private var archiveID: String? { Bundle.main.bundleIdentifier.map { $0 + ".fleet-archive" } }

	func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
		// An already-unlocked background wake may never activate a scene or deliver an unlock event.
		if application.isProtectedDataAvailable { removeLegacyFiles() }
		guard let bundleID = Bundle.main.bundleIdentifier else { return true }
		let prefix = bundleID + ".fleet-download."
		BGTaskScheduler.shared.getPendingTaskRequests { requests in
			for request in requests where request.identifier.hasPrefix(prefix) {
				BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: request.identifier)
			}
		}
		cancelTransfers()
		return true
	}

	func applicationProtectedDataDidBecomeAvailable(_ application: UIApplication) {
		removeLegacyFiles()
	}

	func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
		guard identifier == archiveID else { completionHandler(); return }
		completions.append(completionHandler)
		cancelTransfers()
		if drainedEvents { finishEvents() }
	}

	private func removeLegacyFiles() {
		try? LegacyFleetCleanup.remove(from: AppModel.defaultStateDirectory)
	}

	private func cancelTransfers() {
		guard session == nil, let archiveID else { return }
		drainedEvents = false
		let configuration = URLSessionConfiguration.background(withIdentifier: archiveID)
		let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
		self.session = session
		// Wait for reattachment so cancellation includes transfers owned by the daemon.
		session.getAllTasks { tasks in
			for task in tasks { task.cancel() }
			session.invalidateAndCancel()
		}
	}

	nonisolated func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
		// The system owns the temporary file and removes it when this callback returns.
	}

	nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
		DispatchQueue.main.async {
			guard self.session === session else { return }
			self.drainedEvents = true
			self.finishEvents()
		}
	}

	nonisolated func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
		DispatchQueue.main.async {
			guard self.session === session else { return }
			self.session = nil
			self.finishEvents()
		}
	}

	private func finishEvents() {
		let handlers = completions
		completions.removeAll()
		for handler in handlers { handler() }
	}
}
