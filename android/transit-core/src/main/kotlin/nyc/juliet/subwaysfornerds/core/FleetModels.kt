@file:OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)

package nyc.juliet.subwaysfornerds.core

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.EncodeDefault.Mode.NEVER
import kotlinx.serialization.Serializable

@Serializable data class Evidence(val url: String, val date: String, val note: String)
@Serializable data class YardEvidence(val url: String, val date: String, val note: String, val name: String)
@Serializable data class FleetNextStop(val name: String, val time: Double? = null, @EncodeDefault(NEVER) val stationId: String? = null)
@Serializable data class FleetObservation(
	val timestamp: Double, val location: String, val route: String, val tripKey: String, val consistId: String,
	val cars: List<String> = emptyList(), @EncodeDefault(NEVER) val locationTimestamp: Double? = null,
	@EncodeDefault(NEVER) val next: FleetNextStop? = null,
)
@Serializable data class FleetCar(
	val id: String, val number: String, val equipment: String, val category: String, val aliases: List<String> = emptyList(),
	val lifecycle: String, val evidence: List<Evidence> = emptyList(),
	@EncodeDefault(NEVER) val conflicts: List<String>? = null,
	@EncodeDefault(NEVER) val fixedSet: String? = null,
	@EncodeDefault(NEVER) val facts: Map<String, String>? = null,
	@EncodeDefault(NEVER) val yard: YardEvidence? = null,
	@EncodeDefault(NEVER) val last: FleetObservation? = null,
	@EncodeDefault(NEVER) val reporting: Boolean? = null,
	@EncodeDefault(NEVER) val estimatedYard: YardEvidence? = null,
)
@Serializable data class FleetRow(val id: String, val kind: String, val cars: List<FleetCar> = emptyList(), val reporting: Boolean)
@Serializable data class FleetCoverage(val category: String, val count: Int, val note: String)
@Serializable data class FleetFacets(val equipment: List<String> = emptyList(), val route: List<String> = emptyList(), val yard: List<String> = emptyList())
@Serializable data class FleetPage(
	val rows: List<FleetRow> = emptyList(), val total: Int, val page: Int, val pages: Int, val generatedAt: Double,
	val coverage: List<FleetCoverage> = emptyList(), val facets: FleetFacets = FleetFacets(), val sources: List<Evidence> = emptyList(),
	@EncodeDefault(NEVER) val error: String? = null,
)
@Serializable data class FleetDetail(val cars: List<FleetCar> = emptyList(), val history: List<FleetObservation> = emptyList(), val generatedAt: Double)
@Serializable data class FleetSnapshotObservation(
	val timestamp: Double, val location: String, val route: String, val tripKey: String,
	@EncodeDefault(NEVER) val locationTimestamp: Double? = null,
	@EncodeDefault(NEVER) val next: FleetNextStop? = null,
)
@Serializable data class FleetSnapshot(val cars: List<ConsistCar>, val namespace: String, val observation: FleetSnapshotObservation)
@Serializable data class FleetOfflineCounts(val cars: Int, val consists: Int, val events: Int, val assertions: Int)
