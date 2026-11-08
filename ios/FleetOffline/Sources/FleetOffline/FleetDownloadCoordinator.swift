import Foundation
import TransitCore

/// Where the one fleet download stands. `installed`, `expired` and `failed` are outcomes:
/// each is published once and followed by `idle`.
public enum FleetDownloadStatus: Sendable, Equatable {
	case idle
	case downloading(FleetDownloadProgress)
	/// The archive is saved and waits to be installed: paused by the system, or not yet allowed.
	case downloaded
	case installing(FleetDownloadProgress)
	case paused(FleetDownloadPause)
	case installed(FleetOfflineManifest)
	/// The server no longer has the archive; prepare the same selection again.
	case expired(FleetPackManifest)
	case failed(String)

	/// A download exists, running or waiting, so another cannot start.
	public var isActive: Bool {
		switch self {
		case .downloading, .downloaded, .installing, .paused: true
		case .idle, .installed, .expired, .failed: false
		}
	}
	public var progress: FleetDownloadProgress? {
		switch self {
		case .downloading(let progress), .installing(let progress): progress
		default: nil
		}
	}
	/// How a download ended. Kept until the app acknowledges it, across relaunches.
	public var isOutcome: Bool {
		switch self {
		case .installed, .expired, .failed: true
		default: false
		}
	}
}

/// The last outcome on disk, so one reached by a background relaunch reaches the app later.
private struct StoredOutcome: Codable {
	var version = 1
	var installed: FleetOfflineManifest?
	var expired: FleetPackManifest?
	var failed: String?

	init?(_ status: FleetDownloadStatus) {
		switch status {
		case .installed(let manifest): installed = manifest
		case .expired(let pack): expired = pack
		case .failed(let message): failed = message
		default: return nil
		}
	}
	var status: FleetDownloadStatus? {
		guard version == 1 else { return nil }
		if let installed { return .installed(installed) }
		if let expired { return .expired(expired) }
		if let failed { return .failed(failed) }
		return nil
	}
}

/// Runs the fleet download the user started: the archive transfer (which may outlive the app's
/// process in a background session) and the install, with `pending.json` as the source of truth.
public actor FleetDownloadCoordinator {
	public typealias Installer = @Sendable (_ file: URL, _ pack: FleetPackManifest, _ progress: @escaping @Sendable (FleetDownloadProgress) -> Void) async throws -> Void

	private let directory: URL
	private let store: OfflineFleetStore
	private let transfer: FleetArchiveTransfer
	private let installer: Installer
	private let now: @Sendable () -> TimeInterval
	public private(set) var status: FleetDownloadStatus
	public private(set) var pending: PendingFleetDownload?
	private var installTask: Task<Void, Never>?
	private var installToken: UUID?
	private var installPausing = false
	/// An install was asked for while a paused one was still unwinding; it starts when that ends.
	private var installAgain = false
	/// False while `pending.json` exists but cannot be read yet. Nothing is cleaned up, discarded or
	/// canceled until it is read, and transfer events wait in `deferredEvents`.
	private var restored: Bool
	private var deferredEvents: [FleetArchiveTransfer.Event] = []
	/// The latest outcome the app has not acknowledged, and whether `outcome.json` has been read.
	private var outcome: FleetDownloadStatus?
	private var outcomeRestored = false
	public static let outcomeFileName = "outcome.json"
	/// Changes with every user action, so a launch reconcile that waited on the session yields to it.
	private var generation = 0
	private var subscribers: [UUID: AsyncStream<FleetDownloadStatus>.Continuation] = [:]
	private let backgroundEventsFinished: (@Sendable () -> Void)?

	/// `backgroundEventsFinished` runs once a background session has delivered everything it held
	/// for the app, after those events are handled. It is set here because a background session
	/// delivers queued events as soon as it is created.
	public init(directory: URL, store: OfflineFleetStore, configuration: URLSessionConfiguration, installer: Installer? = nil,
		now: @escaping @Sendable () -> TimeInterval = { Date().timeIntervalSince1970 },
		backgroundEventsFinished: (@Sendable () -> Void)? = nil) {
		self.directory = directory
		self.store = store
		self.backgroundEventsFinished = backgroundEventsFinished
		self.installer = installer ?? { file, pack, progress in try await store.install(file: file, pack: pack, progress: progress) }
		self.now = now
		switch PendingFleetDownload.removeUnreferenced(in: directory) {
		case .valid(let record): pending = record; restored = true
		case .absent, .invalid: pending = nil; restored = true
		case .unreadable: pending = nil; restored = false
		}
		status = Self.resting(pending)
		switch Self.readOutcome(in: directory) {
		case .some(let value): outcome = value; outcomeRestored = true
		case .none: outcomeRestored = false
		}
		transfer = FleetArchiveTransfer(configuration: configuration, directory: directory)
		let events = transfer.events
		Task { [weak self] in
			for await event in events { await self?.handle(event) }
		}
	}

	deinit { transfer.invalidate(cancelling: false) }

	/// Every status from now on. It starts with an unacknowledged outcome, if any, then the current
	/// status. Each call is its own subscription.
	public func statuses() -> AsyncStream<FleetDownloadStatus> {
		_ = restoreIfNeeded()
		let (stream, continuation) = AsyncStream.makeStream(of: FleetDownloadStatus.self)
		let id = UUID()
		subscribers[id] = continuation
		continuation.onTermination = { [weak self] _ in Task { await self?.unsubscribe(id) } }
		if let outcome { continuation.yield(outcome) }
		continuation.yield(status)
		return stream
	}

	/// The app has shown or acted on this outcome; later subscribers no longer receive it.
	public func acknowledgeOutcome(_ value: FleetDownloadStatus) {
		guard outcome == value else { return }
		outcome = nil
		try? FileManager.default.removeItem(at: directory.appendingPathComponent(Self.outcomeFileName))
	}

	public func start(pack: FleetPackManifest, apiBaseURL: URL) throws {
		guard restoreIfNeeded() else { throw Self.locked }
		guard pending == nil else { throw OfflineFleetError.invalid("A fleet download is already running.") }
		var record = try PendingFleetDownload(pack: pack, apiBaseURL: apiBaseURL, startedAt: now())
		try SnapshotFiles.requireSpace(in: directory, bytes: pack.archiveByteLength + pack.estimatedSavedByteLength)
		removeFiles(of: record)
		// Saved before the task exists, so a relaunch always finds the transfer's record.
		try record.save(to: directory)
		// A new download supersedes an earlier outcome.
		if let outcome { acknowledgeOutcome(outcome) }
		generation += 1
		pending = record
		publish(.downloading(FleetDownloadProgress(stage: .downloading, completedBytes: 0, totalBytes: pack.archiveByteLength)))
		record.taskIdentifier = transfer.start(url: URL(string: record.archiveURL)!, packID: pack.id, expectedBytes: pack.archiveByteLength, resumeData: nil)
		update(record)
	}

	/// Continues a paused download from its resume data, or installs an archive that is waiting.
	public func resume() throws {
		guard restoreIfNeeded() else { throw Self.locked }
		guard var record = pending else { return }
		generation += 1
		switch record.phase {
		case .downloading: return
		case .downloaded: beginInstall(); return
		case .paused: break
		}
		if FileManager.default.fileExists(atPath: archiveFile(record).path) {
			record.phase = .downloaded; record.pause = nil
			update(record)
			beginInstall()
			return
		}
		try SnapshotFiles.requireSpace(in: directory, bytes: record.pack.archiveByteLength + record.pack.estimatedSavedByteLength)
		let url = URL(string: record.archiveURL)!
		let resumeFile = directory.appendingPathComponent(record.resumeFileName)
		// Resume data is used once; a transfer that stops again saves fresh data.
		let data = SnapshotFiles.resumeData(at: resumeFile, for: url)
		try? FileManager.default.removeItem(at: resumeFile)
		record.phase = .downloading; record.pause = nil; record.taskIdentifier = nil
		try record.save(to: directory)
		pending = record
		publish(.downloading(FleetDownloadProgress(stage: .downloading, completedBytes: 0, totalBytes: record.pack.archiveByteLength)))
		record.taskIdentifier = transfer.start(url: url, packID: record.pack.id, expectedBytes: record.pack.archiveByteLength, resumeData: data)
		update(record)
	}

	/// Stops the download and removes its files. The saved fleet is untouched.
	public func cancel() async {
		generation += 1
		stopInstall()
		let readable = restoreIfNeeded()
		if let record = pending {
			removeFiles(of: record)
			PendingFleetDownload.remove(from: directory)
			pending = nil
		} else if !readable {
			// Canceling is the user's explicit choice, so even an unreadable record goes.
			PendingFleetDownload.remove(from: directory)
			restored = true
			PendingFleetDownload.removeUnreferenced(in: directory)
			deferredEvents = []
		}
		if status != .idle { publish(.idle) }
		await cancelStrayTransfers()
	}

	/// Stops only the install, for a system time limit; the archive waits on disk and the status
	/// returns to `downloaded`. A transfer still running keeps going.
	public func pauseInstall() {
		guard let installTask else { return }
		installAgain = false
		installPausing = true
		installTask.cancel()
	}

	/// Installs an archive that was waiting, for example when the app returns to the foreground.
	/// During a paused install's cleanup, the request is kept and served when that cleanup ends.
	public func installIfReady() {
		guard restoreIfNeeded() else { return }
		if pending?.phase == .downloaded { beginInstall() }
	}

	/// Matches the saved record with the session's live tasks after a launch. While the record
	/// cannot be read, nothing is discarded or canceled.
	public func reconcile(apiBaseURL: URL) async {
		guard restoreIfNeeded() else { return }
		let started = generation
		let tasks = await transfer.liveTasks()
		guard started == generation, restored else { return }
		let record = pending
		let decision = FleetDownloadReconciler.action(pending: record, tasks: tasks,
			archiveExists: record.map { FileManager.default.fileExists(atPath: archiveFile($0).path) } ?? false,
			apiBaseURL: apiBaseURL.absoluteString)
		switch decision.action {
		case .none:
			if status.isActive { publish(.idle) }
		case .discard:
			stopInstall()
			if let record { removeFiles(of: record) }
			PendingFleetDownload.remove(from: directory)
			pending = nil
			publish(.idle)
		case .attach(let identifier):
			guard var record else { break }
			record.phase = .downloading; record.pause = nil; record.taskIdentifier = identifier
			update(record)
			let live = tasks.first { $0.taskIdentifier == identifier }
			let received = min(live?.received ?? 0, record.pack.archiveByteLength)
			if (status.progress?.completedBytes ?? -1) < received || status.progress?.stage != .downloading {
				publish(.downloading(FleetDownloadProgress(stage: .downloading, completedBytes: received, totalBytes: record.pack.archiveByteLength)))
			}
		case .install:
			guard var record else { break }
			if record.phase != .downloaded {
				record.phase = .downloaded; record.pause = nil; record.taskIdentifier = nil
				update(record)
			}
			beginInstall()
		case .pause(let reason):
			guard var record else { break }
			record.phase = .paused; record.pause = record.pause ?? reason; record.taskIdentifier = nil
			update(record)
			publish(.paused(record.pause ?? reason))
		case .keepPaused:
			if let record { publish(.paused(record.pause ?? .interrupted)) }
		}
		if !decision.cancel.isEmpty { await transfer.cancel(taskIdentifiers: decision.cancel) }
	}

	/// Stops the transfer as a force quit would, keeping its resume data, so the download waits for
	/// Resume. Used by tests and the app's DEBUG launch override.
	public func interrupt() async {
		guard let identifier = pending?.taskIdentifier else { return }
		await transfer.interrupt(taskIdentifier: identifier)
	}

	/// Ends the session and the status streams. The app's coordinator lives as long as its process.
	public func close() {
		stopInstall()
		transfer.invalidate(cancelling: true)
		for continuation in subscribers.values { continuation.finish() }
		subscribers = [:]
	}

	// MARK: Transfer events

	private func handle(_ event: FleetArchiveTransfer.Event) {
		if case .backgroundEventsFinished = event {
			backgroundEventsFinished?()
			return
		}
		// Until the record can be read, an event cannot be matched to it. Keep it for later;
		// progress alone is not worth keeping. A moved archive stays on disk either way.
		guard restoreIfNeeded() else {
			if case .progress = event { return }
			deferredEvents.append(event)
			return
		}
		switch event {
		case .backgroundEventsFinished:
			break
		case .progress(let packID, let task, let received, let total):
			guard owns(packID, task), pending?.phase == .downloading else { return }
			if let current = status.progress, current.stage == .downloading, current.completedBytes > received { return }
			publish(.downloading(FleetDownloadProgress(stage: .downloading, completedBytes: received, totalBytes: total)))
		case .finished(let packID, let task, let file):
			// Pack ids are the archive's SHA-256, so any finished copy of this pack serves, and the install verifies it.
			guard var record = pending, record.pack.id == packID, record.phase != .downloaded else {
				if pending?.pack.id != packID { try? FileManager.default.removeItem(at: file) }
				return
			}
			let running = record.taskIdentifier
			try? FileManager.default.removeItem(at: directory.appendingPathComponent(record.resumeFileName))
			record.phase = .downloaded; record.pause = nil; record.taskIdentifier = nil
			update(record)
			if let running, running != task { Task { await transfer.cancel(taskIdentifiers: [running]) } }
			beginInstall()
		case .failed(let packID, let task, let failure):
			guard let record = pending, owns(packID, task), record.phase != .downloaded else { return }
			removeFiles(of: record)
			PendingFleetDownload.remove(from: directory)
			pending = nil
			finish(with: failure == .expired ? .expired(record.pack) : .failed(failure.error.localizedDescription))
		case .interrupted(let packID, let task, let data, let reason):
			guard var record = pending, owns(packID, task), record.phase != .downloaded else { return }
			if let data { try? SnapshotFiles.saveResumeData(data, at: directory.appendingPathComponent(record.resumeFileName), for: URL(string: record.archiveURL)!) }
			// A relaunch may already have guessed a generic reason; the session's own reason replaces it.
			record.phase = .paused
			record.pause = record.pause == .forceQuit && reason == .interrupted ? .forceQuit : reason
			record.taskIdentifier = nil
			update(record)
			publish(.paused(record.pause ?? reason))
		}
	}

	/// Events belong to the pending pack's current task, or to any of its tasks before one is recorded.
	private func owns(_ packID: String, _ task: Int) -> Bool {
		guard let pending, pending.pack.id == packID else { return false }
		return pending.taskIdentifier == nil || pending.taskIdentifier == task
	}

	// MARK: Install

	/// Starts installing a downloaded archive, or publishes `downloaded` when it has to wait.
	private func beginInstall() {
		if installTask != nil {
			// A paused install is still unwinding; start again once it has finished.
			if installPausing { installAgain = true }
			return
		}
		guard var record = pending, record.phase == .downloaded else { return }
		let file = archiveFile(record), pack = record.pack
		guard FileManager.default.fileExists(atPath: file.path) else {
			record.phase = .paused; record.pause = .interrupted
			update(record)
			publish(.paused(.interrupted))
			return
		}
		// Before the first unlock after a restart, nothing new can be written here; wait for the app.
		guard canWrite() else {
			if status != .downloaded { publish(.downloaded) }
			return
		}
		let token = UUID()
		installToken = token
		installPausing = false
		publish(.installing(FleetDownloadProgress(stage: .verifying, completedBytes: 0, totalBytes: pack.archiveByteLength)))
		let installer = installer, directory = directory
		installTask = Task {
			var failure: (any Error)?
			do {
				try SnapshotFiles.requireSpace(in: directory, bytes: pack.estimatedSavedByteLength)
				try await installer(file, pack) { progress in
					Task { await self.installProgressed(progress, token: token) }
				}
			} catch { failure = error }
			await self.installEnded(token: token, failure: failure)
		}
	}

	private func installProgressed(_ progress: FleetDownloadProgress, token: UUID) {
		guard installToken == token, case .installing(let current) = status else { return }
		// Updates hop here independently, so a late one never moves the bar backward.
		guard progress.fraction >= current.fraction, progress != current else { return }
		// Keep the stream light: publish stage changes and about every half percent within a stage.
		guard progress.stage != current.stage || progress.fraction - current.fraction >= 0.005 || progress.completedBytes == progress.totalBytes else { return }
		publish(.installing(progress))
	}

	private func installEnded(token: UUID, failure: (any Error)?) async {
		guard installToken == token else { return }
		let paused = installPausing
		installToken = nil; installTask = nil; installPausing = false
		guard let record = pending else { return }
		if failure == nil {
			removeFiles(of: record)
			PendingFleetDownload.remove(from: directory)
			pending = nil
			installAgain = false
			if let saved = await store.manifest() { finish(with: .installed(saved)) } else { publish(.idle) }
		} else if paused || failure is CancellationError {
			// Only the candidate database was removed; the archive installs on the next attempt,
			// which starts now if the app asked for it while this one was unwinding.
			if installAgain {
				installAgain = false
				beginInstall()
			} else {
				publish(.downloaded)
			}
		} else {
			removeFiles(of: record)
			PendingFleetDownload.remove(from: directory)
			pending = nil
			installAgain = false
			finish(with: .failed(failure?.localizedDescription ?? "The fleet download could not be installed."))
		}
	}

	private func stopInstall() {
		installTask?.cancel()
		installTask = nil; installToken = nil; installPausing = false; installAgain = false
	}

	// MARK: Restoring state

	private static var locked: OfflineFleetError {
		.invalid("Fleet downloads are unavailable until this device is unlocked. Try again in a moment.")
	}

	/// Reads `pending.json` (and `outcome.json`) if launch could not. Returns false while the record
	/// still cannot be read. Once it is read, events that waited for it are handled in order.
	private func restoreIfNeeded() -> Bool {
		if !outcomeRestored, let value = Self.readOutcome(in: directory) {
			outcomeRestored = true
			outcome = value
			if let value { for continuation in subscribers.values { continuation.yield(value) } }
		}
		guard !restored else { return true }
		switch PendingFleetDownload.removeUnreferenced(in: directory) {
		case .unreadable: return false
		case .valid(let record): pending = record
		case .absent, .invalid: pending = nil
		}
		restored = true
		publish(Self.resting(pending))
		let waiting = deferredEvents
		deferredEvents = []
		for event in waiting { handle(event) }
		return true
	}

	/// The outcome on disk: `.some(nil)` when there is none or it is unusable, nil when unreadable.
	private static func readOutcome(in directory: URL) -> FleetDownloadStatus?? {
		let file = directory.appendingPathComponent(outcomeFileName)
		do {
			let data = try Data(contentsOf: file)
			guard data.count <= 1_048_576, let status = (try? JSONDecoder().decode(StoredOutcome.self, from: data))?.status else {
				try? FileManager.default.removeItem(at: file)
				return .some(nil)
			}
			return .some(status)
		} catch {
			return SnapshotFiles.isMissing(error) ? .some(nil) : nil
		}
	}

	/// Publishes an outcome and keeps it, on disk too, until the app acknowledges it.
	private func finish(with value: FleetDownloadStatus) {
		outcome = value
		outcomeRestored = true
		if let stored = StoredOutcome(value), let data = try? JSONEncoder().encode(stored) {
			try? data.write(to: directory.appendingPathComponent(Self.outcomeFileName), options: .atomic)
		}
		publish(value)
		publish(.idle)
	}

	// MARK: Helpers

	private static func resting(_ pending: PendingFleetDownload?) -> FleetDownloadStatus {
		guard let pending else { return .idle }
		switch pending.phase {
		case .downloading: return .downloading(FleetDownloadProgress(stage: .downloading, completedBytes: 0, totalBytes: pending.pack.archiveByteLength))
		case .downloaded: return .downloaded
		case .paused: return .paused(pending.pause ?? .interrupted)
		}
	}

	private func publish(_ value: FleetDownloadStatus) {
		status = value
		for continuation in subscribers.values { continuation.yield(value) }
	}

	private func unsubscribe(_ id: UUID) { subscribers[id] = nil }

	private func update(_ record: PendingFleetDownload) {
		pending = record
		try? record.save(to: directory)
	}

	private func archiveFile(_ record: PendingFleetDownload) -> URL { directory.appendingPathComponent(record.archiveFileName) }

	private func removeFiles(of record: PendingFleetDownload) {
		for name in [record.archiveFileName, record.resumeFileName] {
			try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
		}
	}

	/// Cancels every task except the current download's, re-read after waiting on the session.
	private func cancelStrayTransfers() async {
		let live = await transfer.liveTasks()
		let current = pending?.taskIdentifier
		await transfer.cancel(taskIdentifiers: live.map(\.taskIdentifier).filter { $0 != current })
	}

	private func canWrite() -> Bool {
		let probe = directory.appendingPathComponent("\(PendingFleetDownload.filePrefix)probe")
		defer { try? FileManager.default.removeItem(at: probe) }
		return FileManager.default.createFile(atPath: probe.path, contents: Data())
	}
}
