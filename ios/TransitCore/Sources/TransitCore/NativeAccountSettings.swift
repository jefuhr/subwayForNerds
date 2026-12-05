import Foundation

public struct AccountSettingsRevision: Codable, Sendable {
	public let revision: Int
	public let settings: PortableSettings?

	public init(revision: Int, settings: PortableSettings?) {
		self.revision = revision; self.settings = settings
	}
}

/// The native settings exchange, shared by the account model and the local
/// request fixture. Credential ownership and generation/cancellation checks
/// remain in AccountModel; this type only prepares the settings transaction.
public enum NativeAccountSettings {
	public struct Transaction: Sendable {
		public let base: PortableSettings
		public let remote: PortableSettings
		public let merged: SettingsMerge
		public func outgoing(preserving wire: PortableSettings?) -> PortableSettings {
			// A native no-op must never rewrite any part of the fresh wire
			// revision, even if its native representation is lossy.
			if let wire, merged.settings == remote { return wire }
			return wire.map { BetaAvailability.forAccount(merged.settings, preserving: $0) } ?? merged.settings
		}
	}

	public static func prepare(sync: SettingsSyncState?, local: PortableSettings, remote: PortableSettings?, choices: [String: String] = [:]) throws -> Transaction {
		guard let sync, let remote else {
			return Transaction(base: local, remote: local, merged: try SettingsMerge.merge(base: local, local: local, remote: local, choices: choices))
		}
		// Legacy device records cannot distinguish every historical intent.
		// Reconstruct only existing all-route overlays with hidden-only wire
		// backing, using the *old wire metadata*, never the current edit.
		let base = sync.nativeBaseline.map(BetaAvailability.settings)
			?? overlayProjection(sync.baseline, preserving: local, backedBy: sync.baseline)
		let projected = overlayProjection(remote, preserving: base, backedBy: sync.baseline)
		let merged = try SettingsMerge.merge(base: base, local: local, remote: projected, choices: choices)
		return Transaction(base: base, remote: projected, merged: merged)
	}

	/// Preserve a deliberately present all-route override in the accepted
	/// native state, not one inferred from a hidden-only account row.
	public static func acceptedProjection(_ settings: PortableSettings, preserving desired: PortableSettings) -> PortableSettings {
		overlayProjection(settings, preserving: desired, backedBy: nil)
	}

	/// When reading a later wire revision, only overlays already backed by
	/// hidden-only rows in the previous wire revision may carry over. Their
	/// metadata follows the current wire row. A visible replacement or
	/// deletion is an ordinary remote edit and cannot revive an overlay.
	private static func overlayProjection(_ settings: PortableSettings, preserving native: PortableSettings, backedBy previous: PortableSettings?) -> PortableSettings {
		var projected = BetaAvailability.settings(settings)
		func permitted(_ id: String) -> Bool {
			BetaAvailability.allows(id) && (!id.hasPrefix("combined:") || projected.combinedStations[id] != nil)
		}
		func hiddenOnly(_ routes: [String]?) -> Bool {
			guard let routes else { return false }
			return !routes.isEmpty && routes.allSatisfy { !BetaAvailability.allows($0) }
		}
		for (id, row) in native.stations where permitted(id) && row.routes.isEmpty {
			if var wire = settings.stations[id], hiddenOnly(wire.routes), previous == nil || hiddenOnly(previous?.stations[id]?.routes) {
				wire.routes = []; projected.stations[id] = wire
			}
		}
		for (id, row) in native.widgets.stations where permitted(id) && row.routes.isEmpty {
			if var wire = settings.widgets.stations[id], hiddenOnly(wire.routes), previous == nil || hiddenOnly(previous?.widgets.stations[id]?.routes) {
				wire.routes = []; projected.widgets.stations[id] = wire
			}
		}
		for (id, row) in native.transfers.stations where permitted(id) && row.routes.isEmpty {
			if var wire = settings.transfers.stations[id], hiddenOnly(wire.routes), previous == nil || hiddenOnly(previous?.transfers.stations[id]?.routes) {
				wire.routes = []; projected.transfers.stations[id] = wire
			}
		}
		return projected
	}

	public static func readRequest(baseURL: URL, token: String?) -> URLRequest {
		var request = URLRequest(url: baseURL.appendingPathComponent("account/settings"), cachePolicy: .reloadIgnoringLocalCacheData)
		request.httpMethod = "GET"
		request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
		if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
		return request
	}

	public static func writeRequest(baseURL: URL, token: String?, settings: PortableSettings, revision: Int) throws -> URLRequest {
		var request = readRequest(baseURL: baseURL, token: token)
		request.httpMethod = "PUT"
		request.httpBody = try JSONEncoder().encode(settings)
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		request.setValue("\"\(revision)\"", forHTTPHeaderField: "If-Match")
		return request
	}
}
