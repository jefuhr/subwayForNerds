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
	public static func merge(base: PortableSettings?, local: PortableSettings, remote: PortableSettings?) throws -> SettingsMerge {
		if let base, let remote {
			return try SettingsMerge.merge(base: BetaAvailability.settings(base), local: local, remote: BetaAvailability.settings(remote))
		}
		return try SettingsMerge.merge(base: local, local: local, remote: local)
	}

	public static func outgoing(_ settings: PortableSettings, remote: PortableSettings?) -> PortableSettings {
		remote.map { BetaAvailability.forAccount(settings, preserving: $0) } ?? settings
	}

	/// The wire format cannot express a native all-route override together
	/// with an explicit web-only route list. Preserve a *deliberately present*
	/// native all-route override from the resolved transaction, never infer one
	/// from the accepted hidden-only row. Deletions therefore remain absent.
	public static func acceptedProjection(_ settings: PortableSettings, preserving desired: PortableSettings) -> PortableSettings {
		var projected = BetaAvailability.settings(settings)
		func permitted(_ id: String) -> Bool {
			BetaAvailability.allows(id) && (!id.hasPrefix("combined:") || projected.combinedStations[id] != nil)
		}
		func hiddenOnly(_ routes: [String]?) -> Bool {
			guard let routes else { return false }
			return !routes.isEmpty && routes.allSatisfy { !BetaAvailability.allows($0) }
		}
		for (id, row) in desired.stations where permitted(id) && row.routes.isEmpty && hiddenOnly(settings.stations[id]?.routes) {
			projected.stations[id] = row
		}
		for (id, row) in desired.widgets.stations where permitted(id) && row.routes.isEmpty && hiddenOnly(settings.widgets.stations[id]?.routes) {
			projected.widgets.stations[id] = row
		}
		for (id, row) in desired.transfers.stations where permitted(id) && row.routes.isEmpty && hiddenOnly(settings.transfers.stations[id]?.routes) {
			projected.transfers.stations[id] = row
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
