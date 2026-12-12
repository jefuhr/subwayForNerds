import Foundation

/// Retires the fleet directories used by older app versions, including skipped upgrades.
public enum LegacyFleetCleanup {
	public static func remove(
		from stateDirectory: URL,
		temporaryDirectory: URL = FileManager.default.temporaryDirectory,
		fileManager: FileManager = .default
	) throws {
		// The app-support root is shared with settings and offline transit. Never
		// resolve a link at that root or read paths from the legacy pack records.
		if let attributes = try? fileManager.attributesOfItem(atPath: stateDirectory.path),
		   attributes[.type] as? FileAttributeType == .typeSymbolicLink {
			throw CocoaError(.fileWriteInvalidFileName)
		}
		try removeIfPresent(stateDirectory.appendingPathComponent("FleetDownload"), fileManager: fileManager)

		let stagingPrefix = "sfn-fleet-"
		for url in try fileManager.contentsOfDirectory(at: temporaryDirectory, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) {
			let name = url.lastPathComponent
			guard name.hasPrefix(stagingPrefix),
				  UUID(uuidString: String(name.dropFirst(stagingPrefix.count))) != nil else { continue }
			let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
			guard values.isDirectory == true || values.isSymbolicLink == true else { continue }
			try removeIfPresent(url, fileManager: fileManager)
		}
	}

	private static func removeIfPresent(_ url: URL, fileManager: FileManager) throws {
		// Foundation removes a symlink itself when removing an item or its enclosing directory.
		do { try fileManager.removeItem(at: url) }
		catch {
			let failure = error as NSError
			guard failure.domain == NSCocoaErrorDomain,
				  failure.code == CocoaError.Code.fileNoSuchFile.rawValue else { throw error }
		}
	}
}
