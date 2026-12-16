import Foundation
import Testing
@testable import TransitCore

struct LegacyFleetCleanupTests {
	@Test(arguments: [
		["active.json", "generation.sqlite", "generation.sqlite-wal", "generation.sqlite-shm"],
		["pending.json", "outcome.json", "archive.jsonl.gz", "archive.partial", "resume.data"],
		[]
	])
	func removesOnlyFleetDataAcrossLaunches(files: [String]) throws {
		let root = OfflineFixtures.temporaryDirectory()
		defer { try? FileManager.default.removeItem(at: root) }
		let packs = root.appendingPathComponent("FleetDownload")
		let temp = root.appendingPathComponent("tmp")
		let staging = temp.appendingPathComponent("sfn-fleet-\(UUID())")
		let otherTemp = temp.appendingPathComponent("sfn-fleet-other-purpose")
		let settings = root.appendingPathComponent("settings.json")
		let bytes = Data("keep me".utf8)
		try FileManager.default.createDirectory(at: otherTemp, withIntermediateDirectories: true)
		try bytes.write(to: settings)
		if !files.isEmpty {
			try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
			try FileManager.default.createDirectory(at: packs, withIntermediateDirectories: true)
			// Neither records nor links are authoritative about what can be deleted.
			for file in files { try Data(settings.path.utf8).write(to: packs.appendingPathComponent(file)) }
			try FileManager.default.createSymbolicLink(at: packs.appendingPathComponent("linked-settings"), withDestinationURL: settings)
		}

		for _ in 0..<2 {
			try LegacyFleetCleanup.remove(from: root, temporaryDirectory: temp)
			#expect(!FileManager.default.fileExists(atPath: packs.path))
			#expect(!FileManager.default.fileExists(atPath: staging.path))
			#expect(FileManager.default.fileExists(atPath: otherTemp.path))
			#expect(try Data(contentsOf: settings) == bytes)
		}
	}

	@Test func interruptedCleanupCanResume() throws {
		let root = OfflineFixtures.temporaryDirectory()
		defer { try? FileManager.default.removeItem(at: root) }
		let packs = root.appendingPathComponent("FleetDownload")
		let temp = root.appendingPathComponent("tmp")
		let staging = temp.appendingPathComponent("sfn-fleet-\(UUID())")
		try FileManager.default.createDirectory(at: packs, withIntermediateDirectories: true)
		try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)

		#expect(throws: CocoaError.self) {
			try LegacyFleetCleanup.remove(from: root, temporaryDirectory: temp, fileManager: InterruptedRemoval())
		}
		#expect(!FileManager.default.fileExists(atPath: packs.path))
		#expect(FileManager.default.fileExists(atPath: staging.path))

		try LegacyFleetCleanup.remove(from: root, temporaryDirectory: temp)
		#expect(!FileManager.default.fileExists(atPath: staging.path))
	}

	@Test func deletingTheFleetLinkDoesNotFollowItsDestination() throws {
		let root = OfflineFixtures.temporaryDirectory()
		defer { try? FileManager.default.removeItem(at: root) }
		let transit = root.appendingPathComponent("OfflineTransit")
		let packs = root.appendingPathComponent("FleetDownload")
		let temp = root.appendingPathComponent("tmp")
		try FileManager.default.createDirectory(at: transit, withIntermediateDirectories: true)
		try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
		try FileManager.default.createSymbolicLink(at: packs, withDestinationURL: transit)

		try LegacyFleetCleanup.remove(from: root, temporaryDirectory: temp)
		#expect(!FileManager.default.fileExists(atPath: packs.path))
		#expect(FileManager.default.fileExists(atPath: transit.path))
	}
}

private final class InterruptedRemoval: FileManager, @unchecked Sendable {
	override func removeItem(at url: URL) throws {
		if url.lastPathComponent.hasPrefix("sfn-fleet-") { throw CocoaError(.fileWriteNoPermission) }
		try super.removeItem(at: url)
	}
}
