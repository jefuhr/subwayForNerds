import Foundation
import TransitCore

extension StorageMeasure {
	/// Reads the volume for the System status storage display. This stays in the app target so the
	/// widget executable, which links TransitCore but shows no storage, contains no disk-space API.
	static func volume(containing url: URL) -> StorageVolume {
		let values = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey, .volumeTotalCapacityKey])
		return volume(importantFree: values?.volumeAvailableCapacityForImportantUsage, free: values?.volumeAvailableCapacity, total: values?.volumeTotalCapacity)
	}
}
