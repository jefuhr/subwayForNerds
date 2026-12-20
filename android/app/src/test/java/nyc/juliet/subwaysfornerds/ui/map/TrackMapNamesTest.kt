package nyc.juliet.subwaysfornerds.ui.map

import org.junit.Assert.assertEquals
import org.junit.Test

/** The track map names a line the same way as its bullet, the board filters and the departure rows. */
class TrackMapNamesTest {
	@Test fun lineChipsUseTheFullLineName() {
		assertEquals("Line 6 express", TrackMapModel.chipDescription("6X", shown = false))
		assertEquals("Line 6 express, shown", TrackMapModel.chipDescription("6X", shown = true))
		assertEquals("Line S", TrackMapModel.chipDescription("GS", shown = false))
		assertEquals("Line L, shown", TrackMapModel.chipDescription("L", shown = true))
	}

	@Test fun trainRowsStartWithTheLineNameAndKeepTheirDetails() {
		assertEquals(
			"Line 7 express to 34 St-Hudson Yards. Track 2 reported. Near Queensboro Plaza. Live",
			TrackMapModel.trainDescription("7X", "34 St-Hudson Yards", listOf("Track 2 reported", "Near Queensboro Plaza", "Live", null)),
		)
		assertEquals("Line SIR to Tottenville", TrackMapModel.trainDescription("SI", "Tottenville", emptyList()))
	}

	@Test fun theMapButtonSaysWhichTrainItShows() {
		assertEquals("Show line 6 express to Pelham Bay Park on the map", TrackMapModel.showOnMapDescription("6X", "Pelham Bay Park"))
		assertEquals("Show PATH HOB–33 to 33 St on the map", TrackMapModel.showOnMapDescription("PATH-HOB-33", "33 St"))
	}
}
