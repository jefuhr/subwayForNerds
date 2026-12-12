#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
native_artifacts="$PWD/artifacts/native-startup"
test -f "$native_artifacts/libTransitCore.dylib"

harness_dir=$(mktemp -d)
trap 'rm -rf -- "$harness_dir"' EXIT
mkdir "$harness_dir/tmp"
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
	func getPendingTaskRequests(_ callback: ([Request]) -> Void) { callback([]) }
	func cancel(taskRequestWithIdentifier identifier: String) {}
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
	try expect(Bundle.main.bundleIdentifier == nil, "Expected a standalone process with no background URL session")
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

do { try testLaunch() }
catch { print("FAIL: \(error)"); exit(1) }
SWIFT
} > "$harness_dir/main.swift"

SFN_LAUNCH_TEST_TEMP="$harness_dir/tmp" SFN_LAUNCH_TEST_STATE="$harness_dir/state" \
	swift -swift-version 6 -I "$native_artifacts/modules" -L "$native_artifacts" -lTransitCore "$harness_dir/main.swift"
