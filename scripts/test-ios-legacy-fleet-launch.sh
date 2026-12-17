#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
native_artifacts="$PWD/artifacts/native-startup"
test -f "$native_artifacts/libTransitCore.dylib"

harness_dir=$(mktemp -d)
trap 'rm -rf -- "$harness_dir"' EXIT
mkdir -p "$harness_dir/tmp" "$harness_dir/App.bundle/Contents"
bundle_id=$(awk '$1 == "PRODUCT_BUNDLE_IDENTIFIER" { print $3; exit }' ios/Config/App.xcconfig)
test -n "$bundle_id"
bundle_info="$harness_dir/App.bundle/Contents/Info.plist"
plutil -create xml1 "$bundle_info"
plutil -insert CFBundleIdentifier -string "$bundle_id" "$bundle_info"
plutil -insert CFBundlePackageType -string BNDL "$bundle_info"
{
	cat <<'SWIFT'
import Foundation

// Stand-ins for the lifecycle handoff. The delegate and file removal are production code.
@MainActor final class UIApplication {
	struct LaunchOptionsKey: Hashable {}
	let isProtectedDataAvailable: Bool
	init(isProtectedDataAvailable: Bool) { self.isProtectedDataAvailable = isProtectedDataAvailable }
}

@MainActor protocol UIApplicationDelegate {}

@MainActor final class BGTaskScheduler {
	struct Request { let identifier: String }
	static let shared = BGTaskScheduler()
	var requests: [Request] = []
	private(set) var canceled: [String] = []
	func getPendingTaskRequests(_ callback: ([Request]) -> Void) { callback(requests) }
	func cancel(taskRequestWithIdentifier identifier: String) { canceled.append(identifier) }
}

enum Bundle {
	static let main = Foundation.Bundle(url: URL(fileURLWithPath: ProcessInfo.processInfo.environment["SFN_LAUNCH_TEST_BUNDLE"]!))!
}

struct URLSessionConfiguration {
	let identifier: String
	static func background(withIdentifier identifier: String) -> Self { Self(identifier: identifier) }
}

protocol URLSessionDownloadDelegate: AnyObject {}

final class URLSessionDownloadTask: @unchecked Sendable {
	private(set) var cancellations = 0
	func cancel() { cancellations += 1 }
}

// Task enumeration and daemon callbacks are delivered explicitly to exercise their ordering.
final class URLSession: @unchecked Sendable {
	@MainActor private(set) static var created: [URLSession] = []
	let identifier: String
	private var reattach: (@Sendable ([URLSessionDownloadTask]) -> Void)?
	private(set) var invalidations = 0

	@MainActor init(configuration: URLSessionConfiguration, delegate: any URLSessionDownloadDelegate, delegateQueue: OperationQueue?) {
		identifier = configuration.identifier
		Self.created.append(self)
	}

	func getAllTasks(_ completion: @escaping @Sendable ([URLSessionDownloadTask]) -> Void) { reattach = completion }

	func deliverTasks(_ tasks: [URLSessionDownloadTask]) throws {
		guard let reattach else { throw LaunchFailure(description: "The delegate must ask for reattached tasks") }
		self.reattach = nil
		reattach(tasks)
	}

	func invalidateAndCancel() { invalidations += 1 }
}

// Only the path accessor is available. The harness never constructs an app model or scene.
enum AppModel {
	static var defaultStateDirectory: URL {
		URL(fileURLWithPath: ProcessInfo.processInfo.environment["SFN_LAUNCH_TEST_STATE"]!)
	}
}

// Redirect the default temporary directory to the disposable fixture.
enum LegacyFleetCleanup {
	static var temporaryDirectory: URL {
		URL(fileURLWithPath: ProcessInfo.processInfo.environment["SFN_LAUNCH_TEST_TEMP"]!)
	}
	static func remove(from stateDirectory: URL) throws {
		try TransitCore.LegacyFleetCleanup.remove(from: stateDirectory, temporaryDirectory: temporaryDirectory)
	}
}
SWIFT
	sed '/^import BackgroundTasks$/d; /^import UIKit$/d' ios/SubwaysForNerds/App/LegacyFleetSession.swift
	cat <<'SWIFT'
struct LaunchFailure: Error, CustomStringConvertible { let description: String }

func expect(_ condition: Bool, _ failure: String) throws {
	guard condition else { throw LaunchFailure(description: failure) }
}

@MainActor func testLaunch() throws {
	let files = FileManager.default
	let temporary = LegacyFleetCleanup.temporaryDirectory
	try expect(Bundle.main.bundleIdentifier == ProcessInfo.processInfo.environment["SFN_LAUNCH_TEST_BUNDLE_ID"],
		"The harness must load the app's real bundle identifier")
	let state = AppModel.defaultStateDirectory
	let retained = ["settings.json", "OfflineTransit/v1/index.json", "Widgets/state.json"]
	let bytes = Data("retained fixture".utf8)
	for path in retained {
		let file = state.appendingPathComponent(path)
		try files.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
		try bytes.write(to: file)
	}
	for protectedDataAvailable in [true, false] {
		let pack = state.appendingPathComponent("FleetDownload")
		let staging = temporary.appendingPathComponent("sfn-fleet-\(UUID())")
		for target in [pack, staging] {
			try files.createDirectory(at: target, withIntermediateDirectories: false)
			try Data("legacy bytes".utf8).write(to: target.appendingPathComponent("archive.partial"))
		}

		let application = UIApplication(isProtectedDataAvailable: protectedDataAvailable)
		let delegate = LegacyFleetSession()
		try expect(delegate.application(application, didFinishLaunchingWithOptions: nil), "Launch must succeed")
		if !protectedDataAvailable {
			try expect(files.fileExists(atPath: pack.path) && files.fileExists(atPath: staging.path), "A locked launch must defer cleanup")
			delegate.applicationProtectedDataDidBecomeAvailable(UIApplication(isProtectedDataAvailable: true))
		}
		try expect(!files.fileExists(atPath: pack.path) && !files.fileExists(atPath: staging.path),
			"Background launch with readable protected data must remove the pack and staging")
		for path in retained {
			try expect(try Data(contentsOf: state.appendingPathComponent(path)) == bytes, "Launch modified \(path)")
		}
	}
	print("PASS: background-only launch removes pack and staging when data is available, retries after unlock, and preserves retained files")
}

@MainActor func drainMainQueue() async {
	await withCheckedContinuation { continuation in
		DispatchQueue.main.async { continuation.resume() }
	}
}

@MainActor func testSessionCompletions() async throws {
	let bundleID = try expectValue(Bundle.main.bundleIdentifier, "App bundle identifier")
	let archiveID = bundleID + ".fleet-archive"
	let fleetTask = bundleID + ".fleet-download." + UUID().uuidString
	BGTaskScheduler.shared.requests = [.init(identifier: fleetTask), .init(identifier: bundleID + ".widget-refresh")]
	let delegate = LegacyFleetSession()
	let application = UIApplication(isProtectedDataAvailable: true)
	let beforeLaunch = URLSession.created.count
	try expect(delegate.application(application, didFinishLaunchingWithOptions: nil), "Launch must succeed")
	try expect(BGTaskScheduler.shared.canceled == [fleetTask], "Only the concrete retired fleet task should be canceled")
	let first = try expectValue(URLSession.created.last, "Legacy archive session")
	try expect(first.identifier == archiveID && URLSession.created.count == beforeLaunch + 1,
		"Launch must reattach exactly one session using the legacy identifier")

	var delivered: [String] = []
	delegate.application(application, handleEventsForBackgroundURLSession: archiveID) { delivered.append("first") }
	delegate.application(application, handleEventsForBackgroundURLSession: archiveID) { delivered.append("second") }
	try expect(delivered.isEmpty && URLSession.created.count == beforeLaunch + 1,
		"The OS completions must wait for the existing session to drain")
	let task = URLSessionDownloadTask()
	let lateFile = LegacyFleetCleanup.temporaryDirectory.appendingPathComponent("late-transfer")
	try Data("late archive".utf8).write(to: lateFile)
	delegate.urlSession(first, downloadTask: task, didFinishDownloadingTo: lateFile)
	let pack = AppModel.defaultStateDirectory.appendingPathComponent("FleetDownload")
	try expect(!FileManager.default.fileExists(atPath: pack.path), "Late archive callback must not recreate the pack")
	try first.deliverTasks([task])
	try expect(task.cancellations == 1 && first.invalidations == 1 && delivered.isEmpty,
		"Reattached tasks must be canceled before the queued OS completions are released")
	delegate.urlSessionDidFinishEvents(forBackgroundURLSession: first)
	await drainMainQueue()
	try expect(delivered == ["first", "second"], "Event drain must release each queued completion once and in order")
	delegate.application(application, handleEventsForBackgroundURLSession: archiveID) { delivered.append("after drain") }
	delegate.urlSession(first, didBecomeInvalidWithError: nil)
	await drainMainQueue()
	try expect(delivered == ["first", "second", "after drain"], "Late registration and invalidation must not replay completions")

	delegate.application(application, handleEventsForBackgroundURLSession: archiveID) { delivered.append("new session") }
	let next = try expectValue(URLSession.created.last, "Reattached session")
	try expect(next !== first && next.identifier == archiveID, "A later wake must reattach its own session")
	delegate.urlSessionDidFinishEvents(forBackgroundURLSession: first)
	delegate.urlSession(first, didBecomeInvalidWithError: nil)
	await drainMainQueue()
	try expect(delivered.count == 3, "Stale callbacks must not release the current session's OS completion")
	try next.deliverTasks([])
	delegate.urlSession(next, didBecomeInvalidWithError: nil)
	await drainMainQueue()
	delegate.urlSessionDidFinishEvents(forBackgroundURLSession: next)
	await drainMainQueue()
	try expect(delivered == ["first", "second", "after drain", "new session"],
		"Invalidation must release the current completion once when event drain arrives late")
	print("PASS: real bundle and session identifiers, scoped task cancellation, ordered OS completions, and late callbacks")
}

func expectValue<T>(_ value: T?, _ label: String) throws -> T {
	guard let value else { throw LaunchFailure(description: "Missing " + label) }
	return value
}

do {
	try testLaunch()
	try await testSessionCompletions()
}
catch { print("FAIL: \(error)"); exit(1) }
SWIFT
} > "$harness_dir/main.swift"

SFN_LAUNCH_TEST_TEMP="$harness_dir/tmp" SFN_LAUNCH_TEST_STATE="$harness_dir/state" \
	SFN_LAUNCH_TEST_BUNDLE="$harness_dir/App.bundle" SFN_LAUNCH_TEST_BUNDLE_ID="$bundle_id" \
	swift -swift-version 6 -I "$native_artifacts/modules" -L "$native_artifacts" -lTransitCore "$harness_dir/main.swift"
