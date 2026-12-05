import Foundation
import Testing
@testable import TransitCore

struct NativeAccountOverlayTests {
	private static let group = "combined:00000000-0000-0000-0000-000000000042"
	private static let keys = ["602", group]
	private func wire() -> PortableSettings {
		var value = PortableSettings()
		value.combinedStations[Self.group] = .init(name: "Mixed", stationIDs: ["602", "603", "njt-lr-30829"])
		for id in Self.keys {
			value.stations[id] = StationPreference(direction: "SOUTH", routes: ["NJT-HBLR"], view: .family)
			value.widgets.stations[id] = StationPreference(direction: "SOUTH", routes: ["NJT-NLR"])
			value.transfers.stations[id] = TransferStationPreference(direction: "SOUTH", routes: ["NJT-RIVER"])
		}
		return value
	}
	private func overlay(_ wire: PortableSettings) -> PortableSettings {
		var value = BetaAvailability.settings(wire)
		for id in Self.keys {
			value.stations[id] = StationPreference(direction: "NORTH", view: .corridor)
			value.widgets.stations[id] = StationPreference(direction: "NORTH", view: .direction)
			value.transfers.stations[id] = TransferStationPreference(direction: "NORTH")
		}
		return value
	}
	private func state(_ wire: PortableSettings, _ native: PortableSettings?) -> SettingsSyncState {
		SettingsSyncState(userID: "fixture-account", baseline: wire, revision: 7, nativeBaseline: native)
	}
	private func accepted() throws -> (wire: PortableSettings, native: PortableSettings, state: SettingsSyncState) {
		let original = wire()
		let current = overlay(original)
		let transaction = try NativeAccountSettings.prepare(sync: state(original, BetaAvailability.settings(original)), local: current, remote: original)
		#expect(transaction.merged.conflicts.isEmpty)
		let sent = transaction.outgoing(preserving: original)
		let native = NativeAccountSettings.acceptedProjection(sent, preserving: transaction.merged.settings)
		#expect(native == current)
		return (sent, native, state(sent, native))
	}

	@Test func hiddenOnlyAndEmptyAccountAreNotAnEdit() throws {
		let original = wire(), native = BetaAvailability.settings(wire())
		let unchanged = try NativeAccountSettings.prepare(sync: state(original, native), local: native, remote: original)
		#expect(unchanged.outgoing(preserving: original) == original)
		var edited = native; edited.theme = "nyc-ferry"
		let local = try NativeAccountSettings.prepare(sync: state(original, native), local: edited, remote: original)
		var expected = original; expected.theme = edited.theme
		#expect(local.outgoing(preserving: original) == expected)
		let empty = try NativeAccountSettings.prepare(sync: nil, local: edited, remote: nil)
		#expect(empty.outgoing(preserving: nil) == edited)
	}

	@Test func firstAccountChoiceAndLegacyRecordRoundTrip() throws {
		let original = wire(), remoteNative = BetaAvailability.settings(wire())
		// Choosing the account makes its projected settings the accepted base.
		let useAccount = try NativeAccountSettings.prepare(sync: state(original, remoteNative), local: remoteNative, remote: original)
		#expect(useAccount.outgoing(preserving: original) == original)
		// Choosing this device compares its existing settings to that same
		// remote base, rather than marking its desired overlay already accepted.
		let local = overlay(original)
		let keepDevice = try NativeAccountSettings.prepare(sync: state(original, remoteNative), local: local, remote: original)
		let sent = keepDevice.outgoing(preserving: original)
		#expect(sent.stations["602"]?.direction == "NORTH" && sent.stations["602"]?.routes == ["NJT-HBLR"])
		var record = DeviceSettings(settings: local, lastStation: "602")
		record.sync = state(sent, nil)
		let encoded = try JSONEncoder().encode(record)
		let old = try JSONDecoder().decode(DeviceSettings.self, from: encoded)
		#expect(old.settings == local && old.sync?.baseline == sent && old.sync?.nativeBaseline == nil)
		record.sync = state(sent, local)
		let updated = try JSONDecoder().decode(DeviceSettings.self, from: JSONEncoder().encode(record))
		#expect(updated.sync?.baseline == sent && updated.sync?.nativeBaseline == local)
	}

	@Test func adoptedOverlayAndLaterWebChangesDoNotPublishAgain() throws {
		let a = try accepted()
		let unchanged = try NativeAccountSettings.prepare(sync: a.state, local: a.native, remote: a.wire)
		#expect(unchanged.merged.settings == a.native)
		#expect(unchanged.outgoing(preserving: a.wire) == a.wire)
		var web = a.wire
		for id in Self.keys {
			web.stations[id]?.direction = "SOUTH"
			web.stations[id]?.view = .family
			web.widgets.stations[id] = nil
			web.transfers.stations[id]?.direction = "SOUTH"
		}
		let next = try NativeAccountSettings.prepare(sync: a.state, local: a.native, remote: web)
		#expect(next.merged.conflicts.isEmpty)
		#expect(next.outgoing(preserving: web) == web)
		for id in Self.keys {
			#expect(next.merged.settings.stations[id] == StationPreference(direction: "SOUTH", view: .family))
			#expect(next.merged.settings.widgets.stations[id] == nil)
			#expect(next.merged.settings.transfers.stations[id] == TransferStationPreference(direction: "SOUTH"))
		}
		let native = NativeAccountSettings.acceptedProjection(web, preserving: next.merged.settings)
		let later = try NativeAccountSettings.prepare(sync: state(web, native), local: native, remote: web)
		#expect(later.outgoing(preserving: web) == web && later.merged.settings == native)
	}

	@Test func newNativeEditsAndDeletionAreDistinctFromAcceptedOverlay() throws {
		let a = try accepted()
		var current = a.native
		for id in Self.keys {
			current.stations[id]?.direction = "SOUTH"
			current.widgets.stations[id]?.routes = ["1"]
			current.transfers.stations[id] = nil
		}
		let edit = try NativeAccountSettings.prepare(sync: a.state, local: current, remote: a.wire)
		#expect(edit.merged.conflicts.isEmpty)
		let sent = edit.outgoing(preserving: a.wire)
		for id in Self.keys {
			#expect(sent.stations[id]?.direction == "SOUTH" && sent.stations[id]?.routes == ["NJT-HBLR"])
			#expect(Set(sent.widgets.stations[id]?.routes ?? []) == ["NJT-NLR", "1"])
			#expect(sent.transfers.stations[id] == a.wire.transfers.stations[id])
		}
		let native = NativeAccountSettings.acceptedProjection(sent, preserving: edit.merged.settings)
		#expect(native == current)
		let unchanged = try NativeAccountSettings.prepare(sync: state(sent, native), local: native, remote: sent)
		#expect(unchanged.outgoing(preserving: sent) == sent && unchanged.merged.settings == current)
	}

	@Test func hiddenMembershipAndDisjointEditsMergeButRemoteReplacementWins() throws {
		let a = try accepted()
		var web = a.wire; web.stations["602"]?.routes = ["NJT-NLR", "NJT-HBLR"]
		web.widgets.stations["602"]?.routes = ["NJT-NLR", "4"]
		web.combinedStations[Self.group] = nil
		web.stations[Self.group] = nil; web.widgets.stations[Self.group] = nil; web.transfers.stations[Self.group] = nil
		var current = a.native; current.theme = "nyc-ferry"
		let tx = try NativeAccountSettings.prepare(sync: a.state, local: current, remote: web)
		#expect(tx.merged.conflicts.isEmpty)
		var expected = web; expected.theme = current.theme
		#expect(tx.outgoing(preserving: web) == expected)
		#expect(tx.merged.settings.stations["602"] == a.native.stations["602"])
		#expect(tx.merged.settings.widgets.stations["602"]?.routes == ["4"])
		#expect(tx.merged.settings.combinedStations[Self.group] == nil)
		#expect(tx.merged.settings.stations[Self.group] == nil)
	}

	@Test func concurrentEditsUseNativeBaselineAndExplicitConflictChoice() throws {
		let a = try accepted()
		var web = a.wire; web.stations["602"]?.direction = "SOUTH"; web.stations["602"]?.view = .family
		var current = a.native; current.stations["602"]?.direction = "ALL"; current.theme = "nyc-ferry"
		let tx = try NativeAccountSettings.prepare(sync: a.state, local: current, remote: web)
		let path = "/stations/602/direction"
		#expect(tx.merged.conflicts.map(\.path) == [path])
		for choice in ["remote", "local"] {
			let chosen = try SettingsMerge.merge(base: tx.base, local: current, remote: tx.remote, choices: [path: choice])
			#expect(chosen.conflicts.isEmpty)
			let next = try NativeAccountSettings.prepare(sync: state(web, tx.remote), local: chosen.settings, remote: web)
			let sent = next.outgoing(preserving: web)
			#expect(sent.stations["602"]?.direction == (choice == "remote" ? "SOUTH" : "ALL"))
			#expect(sent.stations["602"]?.view == .family && sent.theme == "nyc-ferry")
			#expect(sent.stations["602"]?.routes == ["NJT-HBLR"])
		}
	}

	@Test func distinctMetadataEditsMergeWithoutReplay() throws {
		let a = try accepted()
		var web = a.wire; web.stations["602"]?.view = .family
		var local = a.native; local.stations["602"]?.direction = "ALL"
		let tx = try NativeAccountSettings.prepare(sync: a.state, local: local, remote: web)
		#expect(tx.merged.conflicts.isEmpty)
		let sent = tx.outgoing(preserving: web)
		#expect(sent.stations["602"] == StationPreference(direction: "ALL", routes: ["NJT-HBLR"], view: .family))
		let native = NativeAccountSettings.acceptedProjection(sent, preserving: tx.merged.settings)
		#expect(native.stations["602"] == StationPreference(direction: "ALL", view: .family))
		let next = try NativeAccountSettings.prepare(sync: state(sent, native), local: native, remote: sent)
		#expect(next.outgoing(preserving: sent) == sent)
	}

	@Test func legacyWireOnlyBaselineInfersMatchingOverlayButNotNewMetadata() throws {
		let a = try accepted()
		let old = state(a.wire, nil)
		var web = a.wire; web.stations["602"]?.direction = "SOUTH"
		let legacy = try NativeAccountSettings.prepare(sync: old, local: a.native, remote: web)
		#expect(legacy.outgoing(preserving: web) == web)
		var edit = a.native; edit.stations["602"]?.direction = "ALL"
		let changed = try NativeAccountSettings.prepare(sync: old, local: edit, remote: a.wire)
		#expect(changed.outgoing(preserving: a.wire).stations["602"]?.direction == "ALL")
	}

	@Test func acceptedBaselineDoesNotIncludeInFlightLocalChanges() throws {
		let a = try accepted()
		var local = a.native; local.theme = "nyc-ferry"
		let tx = try NativeAccountSettings.prepare(sync: a.state, local: local, remote: a.wire)
		let sent = tx.outgoing(preserving: a.wire)
		let native = NativeAccountSettings.acceptedProjection(sent, preserving: tx.merged.settings)
		var during = local; during.stations["602"]?.direction = "ALL"
		let rebase = try SettingsMerge.merge(base: local, local: during, remote: native)
		#expect(rebase.conflicts.isEmpty && rebase.settings == during)
		let next = try NativeAccountSettings.prepare(sync: state(sent, native), local: rebase.settings, remote: sent)
		#expect(next.outgoing(preserving: sent).stations["602"]?.direction == "ALL")
		#expect(next.outgoing(preserving: sent).theme == "nyc-ferry")
	}
}
