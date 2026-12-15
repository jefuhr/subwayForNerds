package nyc.juliet.subwaysfornerds.core

import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.*
import org.junit.Test

/** Station search over the real served catalog: every station is found by its plain name. */
class StationSearchTest {
	private val stations: List<Station> by lazy {
		val text = javaClass.getResourceAsStream("/fixtures/catalog.json")!!.bufferedReader().use { it.readText() }
		TransitJson.decodeFromString(ListSerializer(Station.serializer()), text).mapNotNull { LineVisibility.station(it, emptyList()) }
	}
	private fun search(query: String): List<String> = stations.filter { Display.stationMatches(it, query) }.map { it.id }

	/** Drops a trailing system suffix such as " (PATH)" or " (HBLR)". */
	private fun plainName(name: String): String = name.replace(Regex("""\s*\([^)]*\)$"""), "")

	@Test fun newportFindsBothPathAndLightRailStations() {
		assertEquals("Newport (PATH)", stations.first { it.id == "path-new" }.name)
		for (query in listOf("Newport", "newport", "NEWPORT", " Newport ", "Newp", "Newport PATH", "Newport (PATH)")) {
			assertTrue(query, "path-new" in search(query))
		}
		assertEquals(setOf("path-new", "njt-lr-30830"), search("Newport").toSet())
		assertEquals(listOf("njt-lr-30830"), search("Newport HBLR"))
	}

	@Test fun everyPathStationIsFoundByItsPlainName() {
		val path = stations.filter { it.id.startsWith("path-") }
		assertEquals(13, path.size)
		for (station in path) {
			val name = plainName(station.name)
			assertNotEquals(station.name, name)
			assertTrue(name, station.id in search(name))
		}
	}

	@Test fun everyStationIsFoundByEachOfItsNames() {
		for (station in stations) {
			for (name in plainName(station.name).split(" / ")) assertTrue("${station.id} $name", station.id in search(name))
		}
	}
}
