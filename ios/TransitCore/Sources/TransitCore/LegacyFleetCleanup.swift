import Foundation

/// Retires the fleet directories used by older app versions, including skipped upgrades.
public enum LegacyFleetCleanup {
	public static func remove(
		from stateDirectory: URL,
		temporaryDirectory: URL = FileManager.default.temporaryDirectory,
		fileManager: FileManager = .default
	) throws {
		try removeIfPresent(packDirectory(in: stateDirectory, fileManager: fileManager), fileManager: fileManager)
		for url in try stagingCandidates(in: temporaryDirectory, fileManager: fileManager) {
			if try isStaging(url) { try removeIfPresent(url, fileManager: fileManager) }
		}
	}

	/// Counts what is readable while cleanup is pending. The caller reports the incomplete cleanup separately.
	public static func remainingBytes(in stateDirectory: URL, temporaryDirectory: URL) -> Int64 {
		let packs = try? packDirectory(in: stateDirectory, fileManager: .default)
		let staging = (try? stagingCandidates(in: temporaryDirectory, fileManager: .default)) ?? []
		return (packs.map(StorageMeasure.bytes(at:)) ?? 0)
			+ StorageMeasure.bytes(at: staging.filter { (try? isStaging($0)) == true })
	}

	private static func packDirectory(in stateDirectory: URL, fileManager: FileManager) throws -> URL {
		// The app-support root is shared with settings and offline transit. Never
		// resolve a link at that root or read paths from the legacy pack records.
		if let attributes = try? fileManager.attributesOfItem(atPath: stateDirectory.path),
		   attributes[.type] as? FileAttributeType == .typeSymbolicLink {
			throw CocoaError(.fileWriteInvalidFileName)
		}
		return stateDirectory.appendingPathComponent("FleetDownload")
	}

	private static func stagingCandidates(in directory: URL, fileManager: FileManager) throws -> [URL] {
		let stagingPrefix = "sfn-fleet-"
		return try fileManager.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]).filter { url in
			let name = url.lastPathComponent
			return name.hasPrefix(stagingPrefix) && UUID(uuidString: String(name.dropFirst(stagingPrefix.count))) != nil
		}
	}

	private static func isStaging(_ url: URL) throws -> Bool {
		let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
		return values.isDirectory == true || values.isSymbolicLink == true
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
