import Foundation
import Testing
import TransitCore
@testable import FleetOffline

@Suite struct HTTPDownloadTests {
	@Test(.enabled(if: ProcessInfo.processInfo.environment["SFN_FIXTURE_API"] != nil))
	func realV2PackDownloadAndOfflineRelaunch() async throws {
		let base = try #require(URL(string: ProcessInfo.processInfo.environment["SFN_FIXTURE_API"] ?? ""))
		#expect(["127.0.0.1", "localhost"].contains(base.host ?? ""))
		let api = FleetPackAPI(baseURL: base)
		var job = try await api.prepare(selection: FleetPackSelection(equipment: ["R211A"], historyDays: 7))
		for _ in 0..<120 where job.state == .preparing {
			try await Task.sleep(for: .milliseconds(250))
			job = try await api.status(jobID: job.jobId)
		}
		let pack = try #require(job.manifest)
		#expect(job.state == .ready && pack.schemaVersion == 2)
		#expect(pack.selection.equipment == ["R211A"] && pack.selection.historyDays == 7)
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-v2-http-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let store = try OfflineFleetStore(directory: directory)
		let log = ProgressRecorder()
		try await store.download(pack: pack, apiBaseURL: base) { log.append($0) }
		let saved = try #require(await store.manifest())
		#expect(saved.pack == pack)
		let downloading = log.values.filter { $0.stage == .downloading }
		#expect(downloading.first == FleetDownloadProgress(stage: .downloading, completedBytes: 0, totalBytes: pack.archiveByteLength))
		#expect(downloading.last?.completedBytes == pack.archiveByteLength)
		#expect(log.values.last?.stage == .activating)
		#expect(zip(log.values, log.values.dropFirst()).allSatisfy { $0.fraction <= $1.fraction })
		let page = try await store.page(query: ["view": "cars", "retired": "true"])
		#expect(page.total == pack.counts.cars)
		let detail = try await store.detail(id: "nyct:R211A:4149")
		#expect(!detail.cars.isEmpty && !detail.history.isEmpty)
		#expect(detail.cars.allSatisfy { $0.reporting == false })
		let reopened = try OfflineFleetStore(directory: directory)
		#expect(await reopened.manifest()?.pack == pack)
		#expect(try await reopened.detail(id: "nyct:R211A:4149") == detail)
	}

	/// Through the fixture server's throttled port (`FIXTURE_SLOW_PORT`) the archive takes about
	/// three seconds, so the download must be reported while it runs, not only at its end.
	@Test(.enabled(if: ProcessInfo.processInfo.environment["SFN_FIXTURE_SLOW_API"] != nil))
	func throttledPackDownloadReportsProgressWhileItRuns() async throws {
		let base = try #require(URL(string: ProcessInfo.processInfo.environment["SFN_FIXTURE_SLOW_API"] ?? ""))
		#expect(["127.0.0.1", "localhost"].contains(base.host ?? ""))
		let api = FleetPackAPI(baseURL: base)
		var job = try await api.prepare(selection: FleetPackSelection(equipment: ["R211A"], historyDays: 7))
		for _ in 0..<60 where job.state == .preparing {
			try await Task.sleep(for: .milliseconds(250))
			job = try await api.status(jobID: job.jobId)
		}
		let pack = try #require(job.manifest)
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-v2-slow-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let store = try OfflineFleetStore(directory: directory)
		let log = ProgressRecorder()
		try await store.download(pack: pack, apiBaseURL: base) { log.append($0) }
		let midway = log.values.filter { $0.stage == .downloading && $0.completedBytes > 0 && $0.completedBytes < pack.archiveByteLength }
		#expect(Set(midway.map(\.completedBytes)).count >= 3, "\(log.values)")
		#expect(zip(log.values, log.values.dropFirst()).allSatisfy { $0.fraction <= $1.fraction })
	}

	/// A transfer stopped mid-body (as a force quit does) keeps resume data in `pending.json`'s folder.
	/// A relaunched coordinator resumes from that offset with a Range request instead of starting over.
	@Test(.enabled(if: ProcessInfo.processInfo.environment["SFN_FIXTURE_SLOW_API"] != nil))
	func interruptedPackDownloadResumesFromItsResumeDataAfterRelaunch() async throws {
		let base = try #require(URL(string: ProcessInfo.processInfo.environment["SFN_FIXTURE_SLOW_API"] ?? ""))
		#expect(["127.0.0.1", "localhost"].contains(base.host ?? ""))
		let api = FleetPackAPI(baseURL: base)
		var job = try await api.prepare(selection: FleetPackSelection(equipment: ["R211A"], historyDays: 7))
		for _ in 0..<60 where job.state == .preparing {
			try await Task.sleep(for: .milliseconds(250))
			job = try await api.status(jobID: job.jobId)
		}
		let pack = try #require(job.manifest)
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-v2-resume-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let store = try OfflineFleetStore(directory: directory)
		let first = FleetDownloadCoordinator(directory: directory, store: store, configuration: FleetArchiveTransfer.foregroundConfiguration())
		let before = Collector(await first.statuses())
		try await first.start(pack: pack, apiBaseURL: base)
		let midway = await before.wait(timeout: .seconds(20)) {
			$0.contains { if case .downloading(let progress) = $0 { progress.completedBytes > pack.archiveByteLength / 4 } else { false } }
		}
		let stoppedAt = try #require(midway.compactMap(\.progress).last?.completedBytes)
		#expect(stoppedAt < pack.archiveByteLength)
		await first.interrupt()
		_ = await before.wait { $0.contains(.paused(.interrupted)) }
		let record = try #require(await first.pending)
		#expect(record.phase == .paused)
		#expect(FileManager.default.fileExists(atPath: directory.appendingPathComponent(record.resumeFileName).path))
		await first.close()

		let relaunched = FleetDownloadCoordinator(directory: directory, store: store, configuration: FleetArchiveTransfer.foregroundConfiguration())
		defer { Task { await relaunched.close() } }
		await relaunched.reconcile(apiBaseURL: base)
		#expect(await relaunched.status == .paused(.interrupted))
		let after = Collector(await relaunched.statuses())
		try await relaunched.resume()
		let values = await after.wait(timeout: .seconds(30)) { $0.contains { if case .installed = $0 { true } else { false } } }
		#expect(values.contains { if case .installed = $0 { true } else { false } }, "\(values)")
		let resumed = values.compactMap(\.progress).filter { $0.stage == .downloading && $0.completedBytes > 0 }
		// The first bytes reported after resuming already include the part saved before the stop.
		#expect((resumed.first?.completedBytes ?? 0) >= stoppedAt / 2, "\(resumed.prefix(3)) after stopping at \(stoppedAt)")
		#expect(await store.manifest()?.pack == pack)
		#expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.hasPrefix("pending") }.isEmpty)
	}

	/// Run against the recorded fixture server, never against a live upstream service.
	@Test(.enabled(if: ProcessInfo.processInfo.environment["SFN_FIXTURE_API"] != nil))
	func realManifestDownloadAndOfflineQueries() async throws {
		let base = try #require(URL(string: ProcessInfo.processInfo.environment["SFN_FIXTURE_API"] ?? ""))
		#expect(["127.0.0.1", "localhost"].contains(base.host ?? ""))
		let api = TransitAPI(baseURL: base)
		let manifest = try await api.offlineManifest()
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-http-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let store = try OfflineFleetStore(directory: directory)
		let log = ProgressRecorder()
		try await store.download(manifest: manifest, apiBaseURL: base) { log.append($0) }
		#expect(log.values.last { $0.stage == .downloading }?.completedBytes == manifest.downloadByteLength)
		#expect(log.values.last?.stage == .activating)
		try await assertSavedSnapshot(store: store, manifest: manifest, directory: directory)
	}

	/// Exercises the real backend export even in environments that cannot bind a local HTTP port.
	@Test(.enabled(if: ProcessInfo.processInfo.environment["SFN_FIXTURE_SNAPSHOT_DIRECTORY"] != nil))
	func backendGzipArtifactInstallsAndQueriesOffline() async throws {
		let source = URL(fileURLWithPath: ProcessInfo.processInfo.environment["SFN_FIXTURE_SNAPSHOT_DIRECTORY"] ?? "")
		let manifest = try JSONDecoder().decode(FleetOfflineManifest.self, from: Data(contentsOf: source.appendingPathComponent("manifest.json")))
		#expect(manifest.compression == "gzip")
		let fileName = try #require(URL(string: manifest.downloadURL)?.lastPathComponent)
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sfn-backend-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let store = try OfflineFleetStore(directory: directory)
		try await store.install(file: source.appendingPathComponent(fileName), manifest: manifest)
		try await assertSavedSnapshot(store: store, manifest: manifest, directory: directory)
	}

	private func assertSavedSnapshot(store: OfflineFleetStore, manifest: FleetOfflineManifest, directory: URL) async throws {
		let installed = await store.manifest()
		#expect(installed?.sha256 == manifest.sha256)
		let page = try await store.page(query: ["view": "cars", "retired": "true"])
		#expect(page.total == manifest.counts.cars)
		#expect(page.rows.count == min(100, manifest.counts.cars))
		#expect(page.rows.allSatisfy { !$0.reporting })
		let searched = try await store.page(query: ["q": "4149", "view": "cars", "retired": "true"])
		#expect(searched.rows.contains { $0.id == "nyct:R211A:4149" })
		let detail = try await store.detail(id: "nyct:R211A:4149")
		#expect(!detail.history.isEmpty)
		#expect(detail.cars.allSatisfy { $0.reporting == false })
		let reopened = try OfflineFleetStore(directory: directory)
		let restored = try await reopened.detail(id: "nyct:R211A:4149")
		#expect(restored == detail)
	}
}
