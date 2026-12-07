package nyc.juliet.subwaysfornerds.core

import org.junit.Assert.*
import org.junit.Test

class BetaAccountSyncTest {
	private val id = "602"
	private val hidden = "NJT-HBLR"
	private val row = StationSettings("NORTH", listOf(hidden))
	private val wire = Settings(favorites = listOf("njt-lr-station", id), stations = mapOf(id to row),
		widgets = WidgetSettings(stations = mapOf(id to row)), transfers = TransferSettings(stations = mapOf(id to TransferFilter("NORTH", row.routes))))
	@Test fun hiddenMembershipSurvivesNativeDeletionAndNoop() {
		val mixed = wire.copy(stations = mapOf(id to row.copy(routes = listOf(hidden, "A"))),
			widgets = wire.widgets.copy(stations = mapOf(id to row.copy(routes = listOf(hidden, "A")))),
			transfers = wire.transfers.copy(stations = mapOf(id to TransferFilter("NORTH", listOf(hidden, "A")))))
		val base = BetaAvailability.settings(mixed)
		val local = base.copy(stations = emptyMap(), widgets = base.widgets.copy(stations = emptyMap()), transfers = base.transfers.copy(stations = emptyMap()))
		val preview = AccountSync.preview("u", local, AccountSyncBaseline("u", 1, mixed, base), SettingsRevision(1, mixed))
		assertEquals(wire, preview.outgoingSettings)
		assertEquals(local, AccountSync.acceptedProjection(preview.outgoingSettings, preview.settings))
		val next = AccountSync.preview("u", local, AccountSyncBaseline("u", 2, wire, local), SettingsRevision(2, wire))
		assertFalse(next.needsUpload); assertEquals(local, next.settings)
	}
	@Test fun acceptedOverlayDoesNotRevertLaterWebEdits() {
		val visible = BetaAvailability.settings(wire)
		val overlay = visible.copy(stations = mapOf(id to row.copy(routes = emptyList())),
			widgets = visible.widgets.copy(stations = mapOf(id to row.copy(routes = emptyList()))),
			transfers = visible.transfers.copy(stations = mapOf(id to TransferFilter("NORTH"))))
		val web = wire.copy(stations = mapOf(id to row.copy(direction = "SOUTH")),
			widgets = wire.widgets.copy(stations = emptyMap()),
			transfers = wire.transfers.copy(stations = mapOf(id to TransferFilter("SOUTH", row.routes))))
		val preview = AccountSync.preview("u", overlay, AccountSyncBaseline("u", 7, wire, overlay), SettingsRevision(8, web))
		assertFalse(preview.needsUpload); assertTrue(preview.conflicts.isEmpty()); assertEquals(web, preview.outgoingSettings)
		assertEquals("SOUTH", preview.settings.stations[id]?.direction)
		assertEquals("SOUTH", preview.settings.transfers.stations[id]?.direction)
		assertTrue(preview.settings.widgets.stations.isEmpty())
	}
}
