import Foundation
import Testing
import TransitCore
@testable import FleetOffline

@Suite struct FleetDownloadCoordinatorTests {
	/// One store directory, an archive served at the pack's address, and a coordinator on a stub session.
	private struct Harness {
		let fixture: PackFixture
		let directory: URL
		let base: URL
		let store: OfflineFleetStore
		let coordinator: FleetDownloadCoordinator
		let statuses: Collector<FleetDownloadStatus>
		var archiveURL: URL { try! SnapshotFiles.downloadURL(fixture.manifest.downloadURL, relativeTo: base) }

		init(route: (PackFixture) throws -> ArchiveStub.Route = { ArchiveStub.Route(body: try Data(contentsOf: $0.file)) },
			installer: FleetDownloadCoordinator.Installer? = nil) async throws {
			fixture = try PackFixture()
			directory = fixture.directory.appendingPathComponent("installed")
			base = ArchiveStub.origin()
			store = try OfflineFleetStore(directory: directory)
			ArchiveStub.serve(try SnapshotFiles.downloadURL(fixture.manifest.downloadURL, relativeTo: base), try route(fixture))
			coordinator = FleetDownloadCoordinator(directory: directory, store: store, configuration: ArchiveStub.configuration(), installer: installer)
			statuses = Collector(await coordinator.statuses())
		}
		func remove() async { await coordinator.close(); fixture.remove() }
		func until(_ condition: @escaping @Sendable (FleetDownloadStatus) -> Bool) async -> [FleetDownloadStatus] {
			await statuses.wait { $0.contains(where: condition) }
		}
		var pendingFiles: [String] {
			((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []).filter { $0.hasPrefix("pending") }.sorted()
		}
	}

	@Test func downloadInstallsAndReportsEachStageInOrder() async throws {
		let harness = try await Harness()
		defer { Task { await harness.remove() } }
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		let values = await harness.until { if case .installed = $0 { true } else { false } }
		guard case .installed(let saved) = values.first(where: { if case .installed = $0 { true } else { false } }) else { Issue.record("\(values)"); return }
		#expect(saved.pack == harness.fixture.manifest)
		#expect(await harness.store.manifest()?.pack == harness.fixture.manifest)
		let settled = await harness.until { $0 == .idle }
		#expect(settled.first == .idle && settled.last == .idle)
		// Download progress, then the install stages, never moving backward.
		let progress = settled.compactMap(\.progress)
		#expect(progress.first?.stage == .downloading)
		#expect(zip(progress, progress.dropFirst()).allSatisfy { $0.fraction <= $1.fraction })
		#expect(progress.contains { $0.stage == .downloading && $0.completedBytes == harness.fixture.manifest.archiveByteLength })
		#expect(progress.contains { $0.stage == .importing })
		#expect(harness.pendingFiles.isEmpty)
	}

	@Test func secondStartWhileRunningIsRefusedAndOnlyOneTransferRuns() async throws {
		let harness = try await Harness()
		defer { Task { await harness.remove() } }
		let coordinator = harness.coordinator, pack = harness.fixture.manifest, base = harness.base
		let first = Task { try await coordinator.start(pack: pack, apiBaseURL: base) }
		let second = Task { try await coordinator.start(pack: pack, apiBaseURL: base) }
		let results = [await first.result, await second.result]
		#expect(results.filter { if case .success = $0 { true } else { false } }.count == 1)
		#expect(results.contains { if case .failure(let error) = $0 { error is OfflineFleetError } else { false } })
		_ = await harness.until { if case .installed = $0 { true } else { false } }
		#expect(ArchiveStub.requests(harness.archiveURL) == 1)
	}

	@Test func cancelStopsTheTransferAndKeepsTheActiveFleet() async throws {
		let harness = try await Harness(route: { ArchiveStub.Route(body: try Data(contentsOf: $0.file), stall: true) })
		defer { Task { await harness.remove() } }
		let previous = try PackFixture()
		defer { previous.remove() }
		var lines = previous.lines
		lines[1] = ["car", "car:1", (previous.lines[1][2] as! String).replacingOccurrences(of: "\"number\":\"1\"", with: "\"number\":\"9\"")]
		let (file, older) = try previous.archive(lines: lines)
		try await harness.store.install(file: file, pack: older)
		let active = await harness.store.manifest()
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		_ = await harness.until { if case .downloading(let progress) = $0 { progress.completedBytes == harness.fixture.manifest.archiveByteLength } else { false } }
		#expect(harness.pendingFiles == ["pending.json"])
		await harness.coordinator.cancel()
		#expect(await harness.coordinator.status == .idle)
		#expect(await harness.coordinator.pending == nil)
		#expect(await harness.store.manifest() == active)
		try await Task.sleep(for: .milliseconds(200))
		#expect(harness.pendingFiles.isEmpty)
		#expect(await harness.coordinator.status == .idle)
	}

	@Test func pausingAnInstallReturnsToDownloadedAndFinishesLater() async throws {
		let attempts = Counter(), holder = StoreHolder()
		let harness = try await Harness(installer: { file, pack, progress in
			progress(FleetDownloadProgress(stage: .verifying, completedBytes: 0, totalBytes: pack.archiveByteLength))
			if await attempts.next() == 1 {
				// Long enough that only a pause ends it.
				try await Task.sleep(for: .seconds(60))
			}
			try await holder.store!.install(file: file, pack: pack, progress: progress)
		})
		defer { Task { await harness.remove() } }
		await holder.set(harness.store)
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		_ = await harness.until { if case .installing = $0 { true } else { false } }
		await harness.coordinator.pauseInstall()
		// `downloaded` also precedes the first install; wait for the one after it.
		_ = await harness.statuses.wait { values in
			guard values.last == .downloaded, let installing = values.firstIndex(where: { if case .installing = $0 { true } else { false } }) else { return false }
			return values.lastIndex(of: .downloaded)! > installing
		}
		#expect(await harness.coordinator.status == .downloaded)
		#expect(await harness.coordinator.pending?.phase == .downloaded)
		#expect(harness.pendingFiles == ["pending-archive-\(harness.fixture.manifest.id).jsonl.gz", "pending.json"])
		// The archive waits on disk; a relaunched coordinator sees the same state.
		let reopened = FleetDownloadCoordinator(directory: harness.directory, store: harness.store, configuration: ArchiveStub.configuration())
		#expect(await reopened.status == .downloaded)
		await reopened.close()
		await harness.coordinator.installIfReady()
		let values = await harness.until { if case .installed = $0 { true } else { false } }
		#expect(values.contains { if case .installed = $0 { true } else { false } })
		#expect(await attempts.value == 2)
		#expect(harness.pendingFiles.isEmpty)
	}

	/// Review R2: the app returns while a paused install is still unwinding. That request is kept,
	/// and exactly one more install starts once the old one has finished.
	@Test func foregroundRequestDuringInstallCancellationStartsOneMoreInstall() async throws {
		let attempts = Counter(), holder = StoreHolder(), gate = Gate()
		let harness = try await Harness(installer: { file, pack, progress in
			progress(FleetDownloadProgress(stage: .verifying, completedBytes: 0, totalBytes: pack.archiveByteLength))
			if await attempts.next() == 1 {
				do { try await Task.sleep(for: .seconds(60)) }
				catch {
					// Stands in for an importer still deleting its candidate database.
					await gate.unwinding()
					await gate.waitForRelease()
					throw error
				}
			}
			try await holder.store!.install(file: file, pack: pack, progress: progress)
		})
		defer { Task { await harness.remove() } }
		await holder.set(harness.store)
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		_ = await harness.until { if case .installing = $0 { true } else { false } }
		await harness.coordinator.pauseInstall()
		await gate.waitForUnwinding()
		await harness.coordinator.installIfReady()
		await gate.release()
		let values = await harness.until { if case .installed = $0 { true } else { false } }
		#expect(values.contains { if case .installed = $0 { true } else { false } }, "\(values)")
		#expect(await attempts.value == 2)
		#expect(harness.pendingFiles.isEmpty)
	}

	/// An install that cannot start on its own (for example before the first unlock) waits as
	/// `downloaded`, and the same call that Resume makes installs it once it can.
	@Test func waitingArchiveInstallsWhenResumed() async throws {
		let harness = try await Harness()
		defer { Task { await harness.remove() } }
		var record = try PendingFleetDownload(pack: harness.fixture.manifest, apiBaseURL: harness.base, startedAt: 1)
		record.phase = .downloaded
		try record.save(to: harness.directory)
		try FileManager.default.copyItem(at: harness.fixture.file, to: harness.directory.appendingPathComponent(record.archiveFileName))
		let reopened = FleetDownloadCoordinator(directory: harness.directory, store: harness.store, configuration: ArchiveStub.configuration())
		defer { Task { await reopened.close() } }
		#expect(await reopened.status == .downloaded)
		let statuses = Collector(await reopened.statuses())
		try await reopened.resume()
		let values = await statuses.wait { $0.contains { if case .installed = $0 { true } else { false } } }
		#expect(values.contains { if case .installed = $0 { true } else { false } }, "\(values)")
	}

	/// Review R4: an outcome that arrives before anyone subscribes (a background relaunch delivering
	/// a 404) is kept, across a relaunch, until the app acknowledges it.
	@Test func expiredOutcomeWaitsForALateSubscriberAndSurvivesRelaunch() async throws {
		let harness = try await Harness(route: { _ in ArchiveStub.Route(status: 404, body: Data("expired".utf8)) })
		defer { Task { await harness.remove() } }
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		_ = await harness.statuses.wait { $0.last == .idle && $0.contains(.expired(harness.fixture.manifest)) }
		#expect(await harness.coordinator.pending == nil)
		let late = Collector(await harness.coordinator.statuses())
		let first = await late.wait { !$0.isEmpty }
		#expect(first.first == .expired(harness.fixture.manifest), "\(first)")
		await harness.coordinator.close()
		let relaunched = FleetDownloadCoordinator(directory: harness.directory, store: harness.store, configuration: ArchiveStub.configuration())
		defer { Task { await relaunched.close() } }
		let replay = Collector(await relaunched.statuses())
		let replayed = await replay.wait { $0.count >= 2 }
		#expect(replayed == [.expired(harness.fixture.manifest), .idle], "\(replayed)")
		await relaunched.acknowledgeOutcome(.expired(harness.fixture.manifest))
		let after = Collector(await relaunched.statuses())
		#expect(await after.wait { !$0.isEmpty } == [.idle])
		let third = FleetDownloadCoordinator(directory: harness.directory, store: harness.store, configuration: ArchiveStub.configuration())
		defer { Task { await third.close() } }
		#expect(await Collector(await third.statuses()).wait { !$0.isEmpty } == [.idle])
	}

	@Test func failedOutcomeIsReplayedUntilAcknowledged() async throws {
		let harness = try await Harness()
		defer { Task { await harness.remove() } }
		var wrong = harness.fixture.manifest
		wrong.archiveSha256 = String(repeating: "e", count: 64); wrong.id = wrong.archiveSha256
		try await harness.coordinator.start(pack: wrong, apiBaseURL: harness.base)
		_ = await harness.statuses.wait { $0.last == .idle && $0.contains { if case .failed = $0 { true } else { false } } }
		let late = await Collector(await harness.coordinator.statuses()).wait { $0.count >= 2 }
		#expect(late == [.failed("Fleet download checksum failed. Please retry."), .idle], "\(late)")
		await harness.coordinator.acknowledgeOutcome(.failed("Fleet download checksum failed. Please retry."))
		#expect(await Collector(await harness.coordinator.statuses()).wait { !$0.isEmpty } == [.idle])
	}

	@Test func checksumMismatchFailsCleansUpAndKeepsTheActiveFleet() async throws {
		let harness = try await Harness()
		defer { Task { await harness.remove() } }
		try await harness.store.install(file: harness.fixture.file, pack: harness.fixture.manifest)
		let active = await harness.store.manifest()
		var wrong = harness.fixture.manifest
		wrong.archiveSha256 = String(repeating: "e", count: 64); wrong.id = wrong.archiveSha256
		try await harness.coordinator.start(pack: wrong, apiBaseURL: harness.base)
		let values = await harness.until { if case .failed = $0 { true } else { false } }
		#expect(values.contains(.failed("Fleet download checksum failed. Please retry.")), "\(values)")
		_ = await harness.until { $0 == .idle }
		#expect(await harness.store.manifest() == active)
		#expect(await harness.coordinator.pending == nil)
		#expect(harness.pendingFiles.isEmpty)
	}

	@Test func expiredArchiveReportsThePackToPrepareAgain() async throws {
		let harness = try await Harness(route: { _ in ArchiveStub.Route(status: 404, body: Data("expired".utf8)) })
		defer { Task { await harness.remove() } }
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		let values = await harness.until { $0 == .expired(harness.fixture.manifest) }
		#expect(values.contains(.expired(harness.fixture.manifest)))
		_ = await harness.until { $0 == .idle }
		#expect(await harness.coordinator.pending == nil)
		#expect(harness.pendingFiles.isEmpty)
	}

	@Test func interruptedTransferPausesAndRelaunchReconcilesToPaused() async throws {
		let harness = try await Harness(route: { ArchiveStub.Route(body: try Data(contentsOf: $0.file), stall: true) })
		defer { Task { await harness.remove() } }
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		_ = await harness.until { if case .downloading(let progress) = $0 { progress.completedBytes > 0 } else { false } }
		await harness.coordinator.interrupt()
		_ = await harness.until { $0 == .paused(.interrupted) }
		#expect(await harness.coordinator.pending?.phase == .paused)
		await harness.coordinator.close()
		// A new process: no transfer is running, so the record stays paused until Resume.
		let reopened = FleetDownloadCoordinator(directory: harness.directory, store: harness.store, configuration: ArchiveStub.configuration())
		defer { Task { await reopened.close() } }
		await reopened.reconcile(apiBaseURL: harness.base)
		#expect(await reopened.status == .paused(.interrupted))
		ArchiveStub.serve(harness.archiveURL, ArchiveStub.Route(body: try Data(contentsOf: harness.fixture.file)))
		let statuses = Collector(await reopened.statuses())
		try await reopened.resume()
		let values = await statuses.wait { $0.contains { if case .installed = $0 { true } else { false } } }
		#expect(values.contains { if case .installed = $0 { true } else { false } }, "\(values)")
	}

	@Test func relaunchOnAnotherEndpointDiscardsThePendingDownload() async throws {
		let harness = try await Harness(route: { ArchiveStub.Route(body: try Data(contentsOf: $0.file), stall: true) })
		defer { Task { await harness.remove() } }
		try await harness.coordinator.start(pack: harness.fixture.manifest, apiBaseURL: harness.base)
		await harness.coordinator.reconcile(apiBaseURL: URL(string: "https://elsewhere.example/api/v1/")!)
		#expect(await harness.coordinator.status == .idle)
		#expect(await harness.coordinator.pending == nil)
		try await Task.sleep(for: .milliseconds(200))
		#expect(harness.pendingFiles.isEmpty)
	}
}

actor Counter {
	private(set) var value = 0
	func next() -> Int { value += 1; return value }
}

/// Holds a cancelled install mid-unwind until the test releases it.
actor Gate {
	private var isUnwinding = false, isReleased = false
	func unwinding() { isUnwinding = true }
	func release() { isReleased = true }
	func waitForUnwinding() async { while !isUnwinding { try? await Task.sleep(for: .milliseconds(5)) } }
	func waitForRelease() async { while !isReleased { try? await Task.sleep(for: .milliseconds(5)) } }
}

/// Lets an installer built before the harness reach the harness's store.
actor StoreHolder {
	var store: OfflineFleetStore?
	func set(_ value: OfflineFleetStore) { store = value }
}
