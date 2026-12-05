import Foundation
import TransitCore

/// Why a fleet download stopped before finishing and waits for Resume.
public enum FleetDownloadPause: String, Codable, Sendable, Equatable {
	/// The app was closed from the app switcher, which cancels its background transfers.
	case forceQuit
	/// The transfer ended early for another reason, or vanished while the app was not running.
	case interrupted

	public var message: String {
		switch self {
		case .forceQuit: "The fleet download paused because the app was closed from the app switcher. Your saved fleet is still available."
		case .interrupted: "The fleet download paused before it finished. Your saved fleet is still available."
		}
	}
}

/// The one fleet download in progress, saved as `pending.json` beside the saved fleet. It is the
/// source of truth after a relaunch, so the app can reattach to its transfer or finish installing.
public struct PendingFleetDownload: Codable, Sendable, Equatable {
	public enum Phase: String, Codable, Sendable {
		/// A session transfer is running or about to.
		case downloading
		/// The archive is saved beside the store and waits to be verified and imported.
		case downloaded
		/// Stopped before the archive arrived; Resume continues it.
		case paused
	}

	public static let currentVersion = 1
	static let fileName = "pending.json"
	/// Saved transfer files share this prefix, so the store can tell them from snapshots.
	static let filePrefix = "pending-"
	private static let maximumBytes = 1_048_576

	public var version: Int
	public var pack: FleetPackManifest
	/// The API the pack was prepared on. Another endpoint discards the download.
	public var apiBaseURL: String
	public var archiveURL: String
	public var phase: Phase
	public var pause: FleetDownloadPause?
	/// The session task carrying the archive, when one has been created.
	public var taskIdentifier: Int?
	/// Seconds since 1970. Kept in the record, so no file timestamp is ever read back.
	public var startedAt: TimeInterval

	public init(pack: FleetPackManifest, apiBaseURL: URL, startedAt: TimeInterval) throws {
		try SnapshotFiles.validate(pack)
		version = Self.currentVersion
		self.pack = pack
		self.apiBaseURL = apiBaseURL.absoluteString
		archiveURL = try SnapshotFiles.downloadURL(pack.downloadURL, relativeTo: apiBaseURL).absoluteString
		phase = .downloading
		self.startedAt = startedAt
	}

	/// Both names derive from the validated SHA-256 pack id, never from text read from disk.
	public var archiveFileName: String { Self.archiveFileName(packID: pack.id) }
	public var resumeFileName: String { "\(Self.filePrefix)resume-\(pack.id).json" }
	static func archiveFileName(packID: String) -> String { "\(filePrefix)archive-\(packID).jsonl.gz" }
	var referencedFiles: Set<String> { [Self.fileName, archiveFileName, resumeFileName] }

	/// What reading `pending.json` found. Only a definite answer allows cleanup: a file that exists but
	/// cannot be read yet (before the first unlock, or an I/O error) keeps every related file.
	public enum Read: Sendable, Equatable {
		case absent
		/// The file exists but could not be read; try again later.
		case unreadable
		/// The contents were read and are not a usable v1 record.
		case invalid
		case valid(PendingFleetDownload)
	}

	public static func read(from directory: URL) -> Read {
		let file = directory.appendingPathComponent(fileName)
		let data: Data
		do {
			guard let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return .unreadable }
			guard size <= maximumBytes else { return .invalid }
			data = try Data(contentsOf: file)
		} catch {
			return SnapshotFiles.isMissing(error) ? .absent : .unreadable
		}
		// Only the version is decoded first, so a newer record of another shape is rejected cleanly.
		struct Header: Decodable { let version: Int }
		guard let header = try? JSONDecoder().decode(Header.self, from: data), header.version == currentVersion,
			let record = try? JSONDecoder().decode(PendingFleetDownload.self, from: data),
			record.pack.isValid, record.startedAt.isFinite,
			let base = URL(string: record.apiBaseURL),
			(try? SnapshotFiles.downloadURL(record.pack.downloadURL, relativeTo: base).absoluteString) == record.archiveURL,
			(record.phase == .paused) == (record.pause != nil) else { return .invalid }
		return .valid(record)
	}

	/// Nil when nothing is pending. Throws for a record this version cannot use, or one not readable yet.
	public static func load(from directory: URL) throws -> PendingFleetDownload? {
		switch read(from: directory) {
		case .absent: return nil
		case .valid(let record): return record
		case .invalid: throw unusable
		case .unreadable: throw OfflineFleetError.invalid("The fleet download in progress is not available until this device is unlocked.")
		}
	}

	public func save(to directory: URL) throws {
		let data = try JSONEncoder().encode(self)
		guard data.count <= Self.maximumBytes else { throw Self.unusable }
		try data.write(to: directory.appendingPathComponent(Self.fileName), options: .atomic)
	}

	public static func remove(from directory: URL) {
		try? FileManager.default.removeItem(at: directory.appendingPathComponent(fileName))
	}

	/// Whether `name` belongs to the download in progress as far as `read` can tell.
	/// While the record is unreadable, every transfer file is kept.
	static func keeps(_ name: String, after read: Read) -> Bool {
		switch read {
		case .valid(let record): record.referencedFiles.contains(name)
		case .unreadable: name == fileName || name.hasPrefix(filePrefix)
		case .absent, .invalid: false
		}
	}

	/// Removes transfer files the record does not name, and the record itself when it is definitely
	/// unusable. Nothing is removed while the record cannot be read.
	@discardableResult
	static func removeUnreferenced(in directory: URL) -> Read {
		let read = read(from: directory)
		guard read != .unreadable else { return read }
		if read == .invalid { remove(from: directory) }
		for name in (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
			where name.hasPrefix(filePrefix) && !keeps(name, after: read) {
			try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
		}
		return read
	}

	private static var unusable: OfflineFleetError {
		.invalid("The fleet download in progress could not be read. Prepare it again.")
	}
}

/// Decides, at launch, what a saved pending download and the session's live tasks mean together.
public enum FleetDownloadReconciler {
	public enum Action: Sendable, Equatable {
		/// Nothing is pending.
		case none
		/// The record belongs to another endpoint, so it and its files go.
		case discard
		/// The session is still carrying the archive; follow its task.
		case attach(taskIdentifier: Int)
		/// The archive is on disk; verify and import it.
		case install
		/// The transfer is gone without an archive; wait for Resume.
		case pause(FleetDownloadPause)
		/// Already paused; keep waiting for Resume.
		case keepPaused
	}
	public struct Decision: Sendable, Equatable {
		public var action: Action
		/// Session tasks no record accounts for.
		public var cancel: [Int]
	}

	public static func action(pending: PendingFleetDownload?, tasks: [FleetArchiveTransfer.LiveTask], archiveExists: Bool, apiBaseURL: String) -> Decision {
		guard let pending else { return Decision(action: .none, cancel: tasks.map(\.taskIdentifier)) }
		guard pending.apiBaseURL == apiBaseURL else { return Decision(action: .discard, cancel: tasks.map(\.taskIdentifier)) }
		if archiveExists, pending.phase != .downloading || !tasks.contains(where: { $0.packID == pending.pack.id }) {
			return Decision(action: .install, cancel: tasks.map(\.taskIdentifier))
		}
		let mine = tasks.first { $0.packID == pending.pack.id && (pending.taskIdentifier == nil || pending.phase == .paused || $0.taskIdentifier == pending.taskIdentifier) }
			?? tasks.first { $0.packID == pending.pack.id }
		let others = tasks.map(\.taskIdentifier).filter { $0 != mine?.taskIdentifier }
		if pending.phase != .downloaded, let mine { return Decision(action: .attach(taskIdentifier: mine.taskIdentifier), cancel: others) }
		if pending.phase == .paused { return Decision(action: .keepPaused, cancel: tasks.map(\.taskIdentifier)) }
		return Decision(action: .pause(.interrupted), cancel: tasks.map(\.taskIdentifier))
	}
}
