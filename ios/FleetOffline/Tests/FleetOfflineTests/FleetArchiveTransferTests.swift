import Foundation
import Testing
@testable import FleetOffline

@Suite struct FleetArchiveTransferTests {
	private static let packID = String(repeating: "c", count: 64)

	private struct Run {
		let directory: URL
		let transfer: FleetArchiveTransfer
		let events: Collector<FleetArchiveTransfer.Event>
		let url: URL
		func remove() { transfer.invalidate(); try? FileManager.default.removeItem(at: directory) }
		func outcome() async -> [FleetArchiveTransfer.Event] {
			await events.wait { $0.contains { if case .progress = $0 { false } else { true } } }
		}
		var savedFiles: [String] { (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [] }
	}

	private func run(_ route: ArchiveStub.Route, expected: Int64) throws -> Run {
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-transfer-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		let url = ArchiveStub.origin().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("pack.gz")
		ArchiveStub.serve(url, route)
		let transfer = FleetArchiveTransfer(configuration: ArchiveStub.configuration(), directory: directory)
		let events = Collector(transfer.events)
		_ = transfer.start(url: url, packID: Self.packID, expectedBytes: expected, resumeData: nil)
		return Run(directory: directory, transfer: transfer, events: events, url: url)
	}

	@Test(arguments: [200, 206])
	func completeArchiveIsMovedBesideTheStoreWithMonotonicProgress(status: Int) async throws {
		let body = Data((0..<4_000).map { UInt8($0 % 251) })
		let run = try run(ArchiveStub.Route(status: status, body: body, pieces: 8), expected: Int64(body.count))
		defer { run.remove() }
		let events = await run.outcome()
		guard case .finished(let id, _, let file) = try #require(events.last) else { Issue.record("\(events)"); return }
		#expect(id == Self.packID)
		#expect(file == run.directory.appendingPathComponent("pending-archive-\(Self.packID).jsonl.gz"))
		#expect(try Data(contentsOf: file) == body)
		let received = events.compactMap { if case .progress(_, _, let bytes, let total) = $0 { (bytes, total) } else { nil } }
		#expect(received.count >= 2, "\(received)")
		#expect(received.allSatisfy { $0.1 == Int64(body.count) && $0.0 <= $0.1 })
		#expect(zip(received, received.dropFirst()).allSatisfy { $0.0 <= $1.0 })
		#expect(received.last?.0 == Int64(body.count))
	}

	@Test func missingArchiveMeansThePackExpired() async throws {
		let run = try run(ArchiveStub.Route(status: 404, body: Data("expired".utf8)), expected: 100)
		defer { run.remove() }
		let events = await run.outcome()
		#expect(events.last == .failed(packID: Self.packID, taskIdentifier: try #require(Self.task(events.last)), .expired))
		#expect(run.savedFiles.isEmpty)
	}

	@Test func serverErrorsFailWithoutSavingTheBody() async throws {
		let run = try run(ArchiveStub.Route(status: 500, body: Data("oops".utf8)), expected: 100)
		defer { run.remove() }
		let events = await run.outcome()
		#expect(events.last == .failed(packID: Self.packID, taskIdentifier: try #require(Self.task(events.last)), .httpStatus(500)))
		#expect(run.savedFiles.isEmpty)
	}

	@Test func archiveLargerThanAnnouncedIsStopped() async throws {
		let run = try run(ArchiveStub.Route(body: Data(repeating: 7, count: 2_000), pieces: 4), expected: 600)
		defer { run.remove() }
		let events = await run.outcome()
		#expect(events.last == .failed(packID: Self.packID, taskIdentifier: try #require(Self.task(events.last)), .oversize))
		#expect(events.filter { if case .failed = $0 { true } else { false } }.count == 1)
		#expect(run.savedFiles.isEmpty)
		let progress = events.compactMap { if case .progress(_, _, let bytes, _) = $0 { bytes } else { nil } }
		#expect(progress.allSatisfy { $0 <= 600 })
	}

	@Test func archiveFromAnotherOriginIsRejected() async throws {
		let body = Data(repeating: 1, count: 100)
		let run = try run(ArchiveStub.Route(body: body, responseURL: URL(string: "https://elsewhere.example/pack.gz")!), expected: 100)
		defer { run.remove() }
		let events = await run.outcome()
		#expect(events.last == .failed(packID: Self.packID, taskIdentifier: try #require(Self.task(events.last)), .foreignOrigin))
		#expect(run.savedFiles.isEmpty)
	}

	@Test func shortArchiveIsIncomplete() async throws {
		let run = try run(ArchiveStub.Route(body: Data(repeating: 1, count: 50)), expected: 100)
		defer { run.remove() }
		let events = await run.outcome()
		#expect(events.last == .failed(packID: Self.packID, taskIdentifier: try #require(Self.task(events.last)), .incomplete))
		#expect(run.savedFiles.isEmpty)
	}

	/// A file that cannot be moved beside the store (for example while the device is still locked)
	/// leaves the download resumable rather than failed.
	@Test func archiveThatCannotBeSavedPausesTheDownload() async throws {
		let body = Data(repeating: 1, count: 100)
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-transfer-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)
		defer {
			try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
			try? FileManager.default.removeItem(at: directory)
		}
		let url = ArchiveStub.origin().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("pack.gz")
		ArchiveStub.serve(url, ArchiveStub.Route(body: body))
		let transfer = FleetArchiveTransfer(configuration: ArchiveStub.configuration(), directory: directory)
		defer { transfer.invalidate() }
		let events = Collector(transfer.events)
		let task = transfer.start(url: url, packID: Self.packID, expectedBytes: 100, resumeData: nil)
		let values = await events.wait { $0.contains { if case .progress = $0 { false } else { true } } }
		#expect(values.last == .interrupted(packID: Self.packID, taskIdentifier: task, resumeData: nil, .interrupted), "\(values)")
	}

	@Test func liveTasksNameTheirPackAndCancelStopsThem() async throws {
		let run = try run(ArchiveStub.Route(body: Data(repeating: 1, count: 100), stall: true), expected: 100)
		defer { run.remove() }
		_ = await run.events.wait { $0.contains { if case .progress(_, _, 100, _) = $0 { true } else { false } } }
		let tasks = await run.transfer.liveTasks()
		#expect(tasks.count == 1 && tasks.first?.packID == Self.packID && tasks.first?.expected == 100)
		await run.transfer.cancel(taskIdentifiers: tasks.map(\.taskIdentifier))
		let events = await run.outcome()
		guard case .interrupted(let id, _, _, .interrupted) = try #require(events.last) else { Issue.record("\(events)"); return }
		#expect(id == Self.packID)
		#expect(await run.transfer.liveTasks().isEmpty)
		#expect(run.savedFiles.isEmpty)
	}

	@Test func taskDescriptionsOnlyNameValidPacks() {
		let description = FleetArchiveTransfer.describe(packID: Self.packID, expectedBytes: 42)
		#expect(FleetArchiveTransfer.parse(description)?.packID == Self.packID && FleetArchiveTransfer.parse(description)?.expectedBytes == 42)
		for invalid in [nil, "", "sfn-fleet-pack/../../x/42", "sfn-fleet-pack/\(Self.packID)/0", "sfn-fleet-pack/\(Self.packID)/-1", "other/\(Self.packID)/42"] {
			#expect(FleetArchiveTransfer.parse(invalid) == nil)
		}
	}

	private static func task(_ event: FleetArchiveTransfer.Event?) -> Int? {
		switch event {
		case .progress(_, let id, _, _), .finished(_, let id, _), .failed(_, let id, _), .interrupted(_, let id, _, _): id
		default: nil
		}
	}
}
