import Foundation

/// Carries fleet archives through one URLSession with a session-level delegate, so the same code
/// serves a background session (the app) and an injected ephemeral or default one (tests).
///
/// Background sessions run transfers out of process and never call redirect or async callbacks,
/// so every check happens on the finished response, and the file is moved before the callback returns.
public final class FleetArchiveTransfer: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
	public enum Failure: Error, Sendable, Equatable {
		case expired, httpStatus(Int), oversize, incomplete, foreignOrigin

		public var error: OfflineFleetError {
			switch self {
			case .expired: .expired
			case .httpStatus: .invalid("The fleet download is unavailable. Try preparing it again.")
			case .oversize, .incomplete: .invalid("Fleet download is incomplete. Your previous download is still available.")
			case .foreignOrigin: .invalid("The fleet download is unavailable. Try updating its information.")
			}
		}
	}

	public enum Event: Sendable, Equatable {
		/// Archive bytes on hand, including any part an earlier, resumed transfer already had.
		case progress(packID: String, taskIdentifier: Int, received: Int64, total: Int64)
		/// The complete archive, moved beside the store.
		case finished(packID: String, taskIdentifier: Int, file: URL)
		case failed(packID: String, taskIdentifier: Int, Failure)
		/// Stopped before the archive arrived. Resume data, when present, continues from the same byte.
		case interrupted(packID: String, taskIdentifier: Int, resumeData: Data?, FleetDownloadPause)
		/// A background session delivered everything it held for the app.
		case backgroundEventsFinished
	}

	public struct LiveTask: Sendable, Equatable {
		public var taskIdentifier: Int
		public var packID: String?
		public var received: Int64
		public var expected: Int64
		public init(taskIdentifier: Int, packID: String?, received: Int64, expected: Int64) {
			self.taskIdentifier = taskIdentifier; self.packID = packID; self.received = received; self.expected = expected
		}
	}

	/// One session per identifier per process; it waits for a network and is never discretionary,
	/// since every transfer is one the user just asked for.
	public static func backgroundConfiguration(identifier: String) -> URLSessionConfiguration {
		let configuration = URLSessionConfiguration.background(withIdentifier: identifier)
		configuration.isDiscretionary = false
		#if os(iOS)
		configuration.sessionSendsLaunchEvents = true
		#endif
		return prepared(configuration)
	}

	public static func foregroundConfiguration() -> URLSessionConfiguration {
		let configuration = URLSessionConfiguration.default
		configuration.waitsForConnectivity = true
		return prepared(configuration)
	}

	private static func prepared(_ configuration: URLSessionConfiguration) -> URLSessionConfiguration {
		configuration.timeoutIntervalForRequest = 60
		configuration.timeoutIntervalForResource = 24 * 60 * 60
		// Archives are immutable and large; never keep a second copy in the URL cache.
		configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
		configuration.urlCache = nil
		return configuration
	}

	public let events: AsyncStream<Event>
	private let continuation: AsyncStream<Event>.Continuation
	private let directory: URL
	private let lock = NSLock()
	private var session: URLSession?
	private var reported: [Int: (bytes: Int64, at: ContinuousClock.Instant)] = [:]
	private var offsets: [Int: Int64] = [:]
	/// Tasks already settled by their finished callback, or stopped for growing past their size.
	private var settled: Set<Int> = []
	private var oversized: Set<Int> = []
	/// Tasks stopped on purpose to keep resume data; their resume callback reports them.
	private var interrupting: Set<Int> = []

	public init(configuration: URLSessionConfiguration, directory: URL) {
		(events, continuation) = AsyncStream.makeStream(of: Event.self)
		self.directory = directory
		super.init()
		let queue = OperationQueue()
		queue.name = "nyc.juliet.subways.fleet-archive"
		queue.maxConcurrentOperationCount = 1
		// A background session delivers events queued for the app as soon as it is created,
		// so the stream already exists to receive them.
		let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
		lock.withLock { self.session = session }
	}

	private var activeSession: URLSession? { lock.withLock { session } }

	/// Starts or resumes one archive transfer and returns its task identifier.
	@discardableResult
	public func start(url: URL, packID: String, expectedBytes: Int64, resumeData: Data?) -> Int {
		guard let session = activeSession else { return -1 }
		let task: URLSessionDownloadTask
		if let resumeData {
			task = session.downloadTask(withResumeData: resumeData)
		} else {
			task = session.downloadTask(with: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60))
		}
		task.taskDescription = Self.describe(packID: packID, expectedBytes: expectedBytes)
		task.countOfBytesClientExpectsToReceive = expectedBytes
		task.resume()
		return task.taskIdentifier
	}

	public func liveTasks() async -> [LiveTask] {
		guard let session = activeSession else { return [] }
		return await session.allTasks.compactMap { task in
			guard task.state == .running || task.state == .suspended else { return nil }
			let parsed = Self.parse(task.taskDescription)
			let received = lock.withLock { reported[task.taskIdentifier]?.bytes } ?? task.countOfBytesReceived
			return LiveTask(taskIdentifier: task.taskIdentifier, packID: parsed?.packID, received: received, expected: parsed?.expectedBytes ?? task.countOfBytesExpectedToReceive)
		}
	}

	/// Cancels without keeping resume data; nil cancels every task in the session.
	public func cancel(taskIdentifiers: [Int]?) async {
		guard let session = activeSession else { return }
		for task in await session.allTasks where taskIdentifiers?.contains(task.taskIdentifier) ?? true { task.cancel() }
	}

	/// Stops a transfer and reports it as interrupted with its resume data, as a force quit would.
	public func interrupt(taskIdentifier: Int) async {
		guard let session = activeSession,
			let task = await session.allTasks.first(where: { $0.taskIdentifier == taskIdentifier }) as? URLSessionDownloadTask,
			let parsed = Self.parse(task.taskDescription) else { return }
		lock.withLock { _ = interrupting.insert(taskIdentifier) }
		let data = await task.cancelByProducingResumeData()
		continuation.yield(.interrupted(packID: parsed.packID, taskIdentifier: taskIdentifier, resumeData: Self.bounded(data), .interrupted))
	}

	/// Ends the session, canceling its tasks or letting them finish first. Never used for the app's
	/// background session, which lives as long as the process.
	public func invalidate(cancelling: Bool = true) {
		let session = lock.withLock { () -> URLSession? in defer { self.session = nil }; return self.session }
		guard let session else { continuation.finish(); return }
		if cancelling { session.invalidateAndCancel() } else { session.finishTasksAndInvalidate() }
	}

	// MARK: Task descriptions

	private static let descriptionPrefix = "sfn-fleet-pack"

	/// The session persists this with each task, so a relaunched app knows which pack and size it carries.
	static func describe(packID: String, expectedBytes: Int64) -> String { "\(descriptionPrefix)/\(packID)/\(expectedBytes)" }

	static func parse(_ description: String?) -> (packID: String, expectedBytes: Int64)? {
		let parts = description?.split(separator: "/", omittingEmptySubsequences: false) ?? []
		guard parts.count == 3, parts[0] == descriptionPrefix, parts[1].count == 64,
			parts[1].allSatisfy({ $0.isASCII && $0.isHexDigit }),
			let bytes = Int64(parts[2]), bytes > 0 else { return nil }
		return (String(parts[1]), bytes)
	}

	static func sameOrigin(_ url: URL, _ origin: URL) -> Bool {
		url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port && url.user == nil && url.password == nil
	}

	private static func bounded(_ data: Data?) -> Data? { data.flatMap { $0.count <= 1_048_576 ? $0 : nil } }

	// MARK: URLSession delegate

	public func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didResumeAtOffset fileOffset: Int64, expectedTotalBytes: Int64) {
		guard let parsed = Self.parse(downloadTask.taskDescription) else { return }
		lock.withLock { offsets[downloadTask.taskIdentifier] = fileOffset }
		report(downloadTask.taskIdentifier, packID: parsed.packID, received: min(fileOffset, parsed.expectedBytes), total: parsed.expectedBytes, force: true)
	}

	public func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
		guard let parsed = Self.parse(downloadTask.taskDescription) else { downloadTask.cancel(); return }
		let identifier = downloadTask.taskIdentifier
		// A resumed transfer may count only the bytes after its offset; never report less than the offset.
		let offset = lock.withLock { offsets[identifier] } ?? 0
		let received = totalBytesWritten < offset ? offset + totalBytesWritten : totalBytesWritten
		if received > parsed.expectedBytes {
			lock.withLock { _ = oversized.insert(identifier) }
			downloadTask.cancel()
			return
		}
		report(identifier, packID: parsed.packID, received: received, total: parsed.expectedBytes, force: received == parsed.expectedBytes)
	}

	public func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
		// The system deletes `location` once this returns, so the archive moves before then.
		guard let parsed = Self.parse(downloadTask.taskDescription) else { return }
		let identifier = downloadTask.taskIdentifier
		let failure = lock.withLock { oversized.contains(identifier) } ? .oversize : check(downloadTask, file: location, expectedBytes: parsed.expectedBytes)
		lock.withLock { _ = settled.insert(identifier); _ = oversized.remove(identifier) }
		if let failure {
			continuation.yield(.failed(packID: parsed.packID, taskIdentifier: identifier, failure))
			return
		}
		let destination = directory.appendingPathComponent(PendingFleetDownload.archiveFileName(packID: parsed.packID))
		do {
			try? FileManager.default.removeItem(at: destination)
			try FileManager.default.moveItem(at: location, to: destination)
			report(identifier, packID: parsed.packID, received: parsed.expectedBytes, total: parsed.expectedBytes, force: true)
			continuation.yield(.finished(packID: parsed.packID, taskIdentifier: identifier, file: destination))
		} catch {
			// Not a bad archive: the folder could not take it (for example before the first unlock).
			// The download waits for Resume instead of failing.
			continuation.yield(.interrupted(packID: parsed.packID, taskIdentifier: identifier, resumeData: nil, .interrupted))
		}
	}

	private func check(_ task: URLSessionDownloadTask, file: URL, expectedBytes: Int64) -> Failure? {
		// Redirect callbacks never run in a background session, so the final address is checked here.
		guard let response = task.response as? HTTPURLResponse, let responseURL = response.url,
			let requested = task.originalRequest?.url ?? task.currentRequest?.url,
			Self.sameOrigin(responseURL, requested) else { return .foreignOrigin }
		if response.statusCode == 404 { return .expired }
		guard [200, 206].contains(response.statusCode) else { return .httpStatus(response.statusCode) }
		let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize).flatMap { $0 }.map(Int64.init) ?? -1
		if size > expectedBytes { return .oversize }
		if size < expectedBytes { return .incomplete }
		return nil
	}

	public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
		guard let parsed = Self.parse(task.taskDescription) else { return }
		let identifier = task.taskIdentifier
		let (wasSettled, wasOversized, wasInterrupted) = lock.withLock {
			defer { reported[identifier] = nil; offsets[identifier] = nil }
			return (settled.remove(identifier) != nil, oversized.remove(identifier) != nil, interrupting.remove(identifier) != nil)
		}
		if wasSettled || wasInterrupted { return }
		if wasOversized {
			continuation.yield(.failed(packID: parsed.packID, taskIdentifier: identifier, .oversize))
			return
		}
		guard let error else {
			continuation.yield(.failed(packID: parsed.packID, taskIdentifier: identifier, .incomplete))
			return
		}
		let info = (error as NSError).userInfo
		let resume = Self.bounded(info[NSURLSessionDownloadTaskResumeData] as? Data)
		let forceQuit = info[NSURLErrorBackgroundTaskCancelledReasonKey] as? Int == NSURLErrorCancelledReasonUserForceQuitApplication
		continuation.yield(.interrupted(packID: parsed.packID, taskIdentifier: identifier, resumeData: resume, forceQuit ? .forceQuit : .interrupted))
	}

	public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
		// Only foreground sessions ask; a background session's final address is checked when it finishes.
		let origin = task.originalRequest?.url
		completionHandler(request.url.flatMap { url in origin.map { Self.sameOrigin(url, $0) } } == true ? request : nil)
	}

	public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
		continuation.yield(.backgroundEventsFinished)
	}

	public func urlSession(_ session: URLSession, didBecomeInvalidWithError error: (any Error)?) {
		continuation.finish()
	}

	/// At most ten progress events a second per task, plus every forced one.
	private func report(_ identifier: Int, packID: String, received: Int64, total: Int64, force: Bool) {
		let now = ContinuousClock.now
		let send = lock.withLock { () -> Bool in
			if let last = reported[identifier] {
				guard received >= last.bytes else { return false }
				guard force || now - last.at >= .milliseconds(100) else { return false }
				if received == last.bytes, !force { return false }
			}
			reported[identifier] = (received, now)
			return true
		}
		if send { continuation.yield(.progress(packID: packID, taskIdentifier: identifier, received: received, total: total)) }
	}
}
