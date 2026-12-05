import Foundation
import Testing
import TransitCore
@testable import FleetOffline

@Suite struct PendingFleetDownloadTests {
	private static let base = URL(string: "https://fleet.example/api/v1/")!

	@Test func recordRoundTripsWithItsStartTimeInTheJSON() throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let record = try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: Self.base, startedAt: 1_800_000_000.5)
		#expect(record.version == 1 && record.phase == .downloading && record.pause == nil)
		#expect(record.archiveURL == "https://fleet.example/pack.gz")
		try record.save(to: fixture.directory)
		#expect(try PendingFleetDownload.load(from: fixture.directory) == record)
		let raw = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: fixture.directory.appendingPathComponent("pending.json"))) as? [String: Any])
		// The start time is kept in the record itself, never read back from file metadata.
		#expect(raw["version"] as? Int == 1 && raw["startedAt"] as? Double == 1_800_000_000.5)
		var paused = record
		paused.phase = .paused; paused.pause = .forceQuit; paused.taskIdentifier = 7
		try paused.save(to: fixture.directory)
		#expect(try PendingFleetDownload.load(from: fixture.directory) == paused)
		PendingFleetDownload.remove(from: fixture.directory)
		#expect(try PendingFleetDownload.load(from: fixture.directory) == nil)
	}

	@Test func newerDamagedAndOversizedRecordsAreRejected() throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let file = fixture.directory.appendingPathComponent("pending.json")
		let record = try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: Self.base, startedAt: 1)
		var object = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(record)) as? [String: Any])
		object["version"] = 2
		try JSONSerialization.data(withJSONObject: object).write(to: file)
		#expect(throws: OfflineFleetError.self) { try PendingFleetDownload.load(from: fixture.directory) }
		// A version 2 record may have a different shape; only the version is read before rejecting it.
		try Data(#"{"version":2,"somethingNew":true}"#.utf8).write(to: file)
		#expect(throws: OfflineFleetError.self) { try PendingFleetDownload.load(from: fixture.directory) }
		try Data("not json".utf8).write(to: file)
		#expect(throws: OfflineFleetError.self) { try PendingFleetDownload.load(from: fixture.directory) }
		try Data(repeating: 32, count: 1_048_577).write(to: file)
		#expect(throws: OfflineFleetError.self) { try PendingFleetDownload.load(from: fixture.directory) }
	}

	@Test func savedFileNamesNeverLeaveTheDirectory() throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let record = try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: Self.base, startedAt: 1)
		for name in [record.archiveFileName, record.resumeFileName] {
			#expect(name == URL(fileURLWithPath: name).lastPathComponent && !name.contains("..") && name.hasPrefix("pending-"))
		}
		let file = fixture.directory.appendingPathComponent("pending.json")
		var object = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(record)) as? [String: Any])
		var pack = try #require(object["pack"] as? [String: Any])
		// File names come from the pack id, so an id that is not a SHA-256 is refused.
		for id in ["../../Library/Preferences/evil", "/etc/passwd", String(repeating: "g", count: 64)] {
			pack["id"] = id; pack["archiveSha256"] = id
			object["pack"] = pack
			try JSONSerialization.data(withJSONObject: object).write(to: file)
			#expect(throws: OfflineFleetError.self) { try PendingFleetDownload.load(from: fixture.directory) }
		}
		// The archive address must be the pack's own address on the API's origin.
		object = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(record)) as? [String: Any])
		object["archiveURL"] = "https://other.example/pack.gz"
		try JSONSerialization.data(withJSONObject: object).write(to: file)
		#expect(throws: OfflineFleetError.self) { try PendingFleetDownload.load(from: fixture.directory) }
		#expect(throws: OfflineFleetError.self) { try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: URL(string: "http://fleet.example/api/v1/")!, startedAt: 1) }
	}

	@Test func storeReopenKeepsOnlyTheFilesThePendingDownloadReferences() async throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let directory = fixture.directory.appendingPathComponent("installed")
		let store = try OfflineFleetStore(directory: directory)
		try await store.install(file: fixture.file, pack: fixture.manifest)
		let saved = await store.manifest()
		let record = try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: Self.base, startedAt: 1)
		try record.save(to: directory)
		let other = String(repeating: "a", count: 64)
		for name in [record.archiveFileName, record.resumeFileName, "pending-archive-\(other).jsonl.gz", "pending-resume-\(other).json", "candidate.sqlite"] {
			try Data([1, 2, 3]).write(to: directory.appendingPathComponent(name))
		}
		let reopened = try OfflineFleetStore(directory: directory)
		var names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
		#expect(names.isSuperset(of: ["pending.json", record.archiveFileName, record.resumeFileName]))
		#expect(!names.contains("pending-archive-\(other).jsonl.gz") && !names.contains("pending-resume-\(other).json") && !names.contains("candidate.sqlite"))
		#expect(await reopened.manifest() == saved)
		// Deleting the saved fleet never removes a download in progress.
		try await reopened.delete()
		names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
		#expect(names == ["pending.json", record.archiveFileName, record.resumeFileName])
		// A record this app cannot read takes its files with it.
		try Data(#"{"version":2}"#.utf8).write(to: directory.appendingPathComponent("pending.json"))
		_ = try OfflineFleetStore(directory: directory)
		#expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)
	}

	/// Review R1: before the first unlock a record exists but cannot be read. That is not absence:
	/// the record, its archive and resume data stay, and restoring waits for a successful read.
	@Test func unreadableRecordKeepsEveryFileUntilItCanBeRead() async throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let directory = fixture.directory.appendingPathComponent("installed")
		let store = try OfflineFleetStore(directory: directory)
		let record = try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: Self.base, startedAt: 1)
		try record.save(to: directory)
		try Data([1, 2, 3]).write(to: directory.appendingPathComponent(record.resumeFileName))
		let file = directory.appendingPathComponent("pending.json")
		try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
		defer { try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path) }
		#expect(PendingFleetDownload.read(from: directory) == .unreadable)
		let expected: Set<String> = ["pending.json", record.resumeFileName]
		_ = try OfflineFleetStore(directory: directory)
		#expect(Set(try FileManager.default.contentsOfDirectory(atPath: directory.path)) == expected)
		let coordinator = FleetDownloadCoordinator(directory: directory, store: store, configuration: ArchiveStub.configuration())
		defer { Task { await coordinator.close() } }
		await coordinator.reconcile(apiBaseURL: Self.base)
		#expect(await coordinator.pending == nil)
		#expect(Set(try FileManager.default.contentsOfDirectory(atPath: directory.path)) == expected, "An unreadable record must not be discarded")
		// Readable again (the device unlocked): the next launch step restores it.
		try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
		await coordinator.reconcile(apiBaseURL: Self.base)
		#expect(await coordinator.pending?.pack == fixture.manifest)
		#expect(await coordinator.status == .paused(.interrupted))
		#expect(Set(try FileManager.default.contentsOfDirectory(atPath: directory.path)) == expected)
	}

	/// Review R1: an unreadable active pointer is not a missing one, so the saved database stays.
	@Test func unreadableActivePointerNeverDeletesTheSavedFleet() async throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let directory = fixture.directory.appendingPathComponent("installed")
		let store = try OfflineFleetStore(directory: directory)
		try await store.install(file: fixture.file, pack: fixture.manifest)
		let saved = try #require(await store.manifest())
		let database = try #require(FileManager.default.contentsOfDirectory(atPath: directory.path).first { $0.hasSuffix(".sqlite") })
		try Data([1]).write(to: directory.appendingPathComponent("interrupted.sqlite"))
		let pointer = directory.appendingPathComponent("active.json")
		try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: pointer.path)
		defer { try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: pointer.path) }
		let locked = try OfflineFleetStore(directory: directory)
		var names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
		#expect(names.contains(database), "The saved fleet was deleted because its pointer could not be read")
		#expect(names.contains("interrupted.sqlite"), "Cleanup waits for a successful read")
		#expect(await locked.manifest() == nil)
		try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: pointer.path)
		#expect(await locked.manifest() == saved)
		names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
		#expect(names.contains(database) && !names.contains("interrupted.sqlite"))
		#expect(try await locked.detail(id: "car:1").cars.count == 1)
	}

	@Test(arguments: ReconcileCase.all)
	func reconcilerChoosesOneActionPerLaunchState(_ example: ReconcileCase) throws {
		let fixture = try PackFixture()
		defer { fixture.remove() }
		let pending = try example.phase.map { phase in
			var record = try PendingFleetDownload(pack: fixture.manifest, apiBaseURL: Self.base, startedAt: 1)
			record.phase = phase
			if phase == .paused { record.pause = .forceQuit }
			record.taskIdentifier = 4
			return record
		}
		let tasks = example.tasks.map { identifier, mine in
			FleetArchiveTransfer.LiveTask(taskIdentifier: identifier, packID: mine ? fixture.manifest.id : String(repeating: "b", count: 64), received: 10, expected: 100)
		}
		let decision = FleetDownloadReconciler.action(pending: pending, tasks: tasks, archiveExists: example.archive,
			apiBaseURL: example.sameEndpoint ? Self.base.absoluteString : "https://elsewhere.example/api/v1/")
		#expect(decision.action == example.action, "\(example.name)")
		#expect(Set(decision.cancel) == Set(example.cancel), "\(example.name)")
	}
}

struct ReconcileCase: Sendable, CustomTestStringConvertible {
	let name: String
	let phase: PendingFleetDownload.Phase?
	let sameEndpoint: Bool
	/// Live session tasks: identifier, and whether it is this pack's.
	let tasks: [(Int, Bool)]
	let archive: Bool
	let action: FleetDownloadReconciler.Action
	let cancel: [Int]
	var testDescription: String { name }

	static let all: [ReconcileCase] = [
		ReconcileCase(name: "nothing pending", phase: nil, sameEndpoint: true, tasks: [], archive: false, action: .none, cancel: []),
		ReconcileCase(name: "stray tasks without a record", phase: nil, sameEndpoint: true, tasks: [(1, false), (2, true)], archive: false, action: .none, cancel: [1, 2]),
		ReconcileCase(name: "endpoint changed", phase: .downloading, sameEndpoint: false, tasks: [(4, true)], archive: false, action: .discard, cancel: [4]),
		ReconcileCase(name: "transfer still running", phase: .downloading, sameEndpoint: true, tasks: [(4, true)], archive: false, action: .attach(taskIdentifier: 4), cancel: []),
		ReconcileCase(name: "running beside a stray", phase: .downloading, sameEndpoint: true, tasks: [(4, true), (9, false)], archive: false, action: .attach(taskIdentifier: 4), cancel: [9]),
		ReconcileCase(name: "finished while the app was gone", phase: .downloading, sameEndpoint: true, tasks: [], archive: true, action: .install, cancel: []),
		ReconcileCase(name: "transfer gone without a file", phase: .downloading, sameEndpoint: true, tasks: [], archive: false, action: .pause(.interrupted), cancel: []),
		ReconcileCase(name: "downloaded, install pending", phase: .downloaded, sameEndpoint: true, tasks: [], archive: true, action: .install, cancel: []),
		ReconcileCase(name: "downloaded with a leftover task", phase: .downloaded, sameEndpoint: true, tasks: [(4, true)], archive: true, action: .install, cancel: [4]),
		ReconcileCase(name: "downloaded but the archive is gone", phase: .downloaded, sameEndpoint: true, tasks: [], archive: false, action: .pause(.interrupted), cancel: []),
		ReconcileCase(name: "paused after force quit", phase: .paused, sameEndpoint: true, tasks: [], archive: false, action: .keepPaused, cancel: []),
		ReconcileCase(name: "paused, but the system kept it running", phase: .paused, sameEndpoint: true, tasks: [(4, true)], archive: false, action: .attach(taskIdentifier: 4), cancel: []),
		ReconcileCase(name: "paused and the file arrived", phase: .paused, sameEndpoint: true, tasks: [], archive: true, action: .install, cancel: []),
	]
}
