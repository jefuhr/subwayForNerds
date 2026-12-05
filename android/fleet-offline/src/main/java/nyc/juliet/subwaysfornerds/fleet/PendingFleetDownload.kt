package nyc.juliet.subwaysfornerds.fleet

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import nyc.juliet.subwaysfornerds.core.FleetPackManifest

/**
 * The background fleet download, saved as `pending.json` beside the saved fleet. It names the pack
 * and the endpoint it came from, so a relaunch or a killed process continues the same archive.
 * Failed and expired outcomes stay until the app acknowledges them.
 */
@OptIn(ExperimentalSerializationApi::class)
@Serializable data class PendingFleetDownload(
	val version: Int = 1,
	val pack: FleetPackManifest,
	val apiBase: String,
	/** Unix seconds when the download was requested; stored here rather than read from file times. */
	val startedAt: Double,
	val state: State = State.ACTIVE,
	@EncodeDefault(EncodeDefault.Mode.NEVER) val message: String? = null,
	/**
	 * One rider request. Saving the same active pack again keeps it; any later request gets a new id,
	 * so recovery and fallback decisions never carry over to another request for the same archive.
	 * A record written before ids existed gets a stable one from its pack and start time.
	 */
	val requestId: String = "${pack.id.take(16)}-$startedAt",
	/** The system refused this request a foreground service, so it continues as ordinary background work. */
	val withoutForegroundService: Boolean = false,
) {
	@Serializable enum class State { @SerialName("active") ACTIVE, @SerialName("failed") FAILED, @SerialName("expired") EXPIRED }

	/** One partial archive per pack. The id is a validated SHA-256, so it never names another path. */
	val archiveFileName: String get() = "${pack.id.lowercase()}.archive"
}
