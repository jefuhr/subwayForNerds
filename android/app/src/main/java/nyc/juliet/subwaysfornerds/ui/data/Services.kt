package nyc.juliet.subwaysfornerds.ui.data

import nyc.juliet.subwaysfornerds.core.Board
import nyc.juliet.subwaysfornerds.core.FleetDetail
import nyc.juliet.subwaysfornerds.core.FleetPage
import nyc.juliet.subwaysfornerds.core.Settings
import nyc.juliet.subwaysfornerds.core.SettingsRevision
import nyc.juliet.subwaysfornerds.core.Station
import nyc.juliet.subwaysfornerds.core.StationContext
import nyc.juliet.subwaysfornerds.core.StationLocation
import nyc.juliet.subwaysfornerds.core.TransferResult
import nyc.juliet.subwaysfornerds.core.TripDetail
import nyc.juliet.subwaysfornerds.core.TrackMapSnapshot
import nyc.juliet.subwaysfornerds.core.TransitException
import nyc.juliet.subwaysfornerds.core.TransferProgressHandler
import nyc.juliet.subwaysfornerds.core.AuthConfig
import nyc.juliet.subwaysfornerds.core.AndroidAuthPending
import nyc.juliet.subwaysfornerds.core.AccountSession
import kotlinx.coroutines.flow.Flow
import nyc.juliet.subwaysfornerds.data.LocalSettingsSnapshot
import nyc.juliet.subwaysfornerds.data.SyncBaseline

typealias TransferSink = TransferProgressHandler

/** Network requests the screens make. Production wraps core's TransitClient; tests use fixtures. */
interface TransitService {
	val baseUrl: String
	val host: String
	suspend fun stations(progress: TransferSink? = null): List<Station>
	suspend fun board(stationID: String, progress: TransferSink? = null): Board
	suspend fun trip(key: String, progress: TransferSink? = null): TripDetail
	suspend fun transfers(key: String, stopID: String, sequence: Int?, progress: TransferSink? = null): TransferResult
	suspend fun context(stationID: String, progress: TransferSink? = null): StationContext
	fun knownExcludedFleetIDs(): Set<String> = emptySet()
	suspend fun fleet(query: Map<String, String>, progress: TransferSink? = null): FleetPage
	suspend fun fleetDetail(kind: String, id: String, progress: TransferSink? = null): FleetDetail
	/** Live train placement for the installed track map. Services without a map report it as missing. */
	suspend fun trackMapSnapshot(mapVersion: String, progress: TransferSink? = null): TrackMapSnapshot = throw TransitException.NotFound()
}

enum class LocationPermission { GRANTED, DENIED, NOT_REQUESTED }

/** Device location for nearby stations, the startup board and widgets. Never requests permission itself. */
interface LocationSource {
	fun foregroundPermission(): LocationPermission
	/** Permissions to request with the system dialog for foreground use. */
	val foregroundPermissionNames: Array<String>
	fun backgroundAllowed(): Boolean
	suspend fun locate(timeoutMillis: Long = 12_000): StationLocation
	/** The optional background widget location, which starts disabled. */
	suspend fun backgroundEnabled(): Boolean
	suspend fun setBackgroundEnabled(value: Boolean)
	/** Shares the latest foreground fix with widgets. Coordinates stay on the device. */
	suspend fun publishAppLocation(location: StationLocation)
}

class LocationException(message: String) : Exception(message)

/** Optional accounts, mirroring core's AccountClient so tests can replace the server. */
interface AccountService {
	suspend fun config(): AuthConfig
	/** Starts a PKCE browser sign-in; the pending state stays in memory until the callback. */
	suspend fun startAndroid(provider: String, intent: String, token: String?): AndroidAuthPending
	suspend fun exchangeAndroid(callback: String, pending: AndroidAuthPending, token: String?): AccountSession
	suspend fun account(token: String): AccountSession
	suspend fun settings(token: String): SettingsRevision
	suspend fun putSettings(token: String, settings: Settings, revision: Long): SettingsRevision
	suspend fun logout(token: String)
	suspend fun unlink(provider: String, token: String)
	suspend fun deleteAccount(token: String)
}

/** Widget refresh and rendering, after settings or rides change. */
interface WidgetHooks {
	/** Newly learned fleet identities affect the app and its same-process widget readers. */
	fun fleetInventoryChanged(endpoint: String, ids: Set<String>) {}
	/** Settings or rides changed: reload widgets now from saved data. */
	suspend fun settingsChanged()
	/** A fetched board was saved; widgets keep its merged, untrimmed rows without another request. */
	suspend fun boardSaved(board: Board)
}

/** Settings, station, endpoint and sync baseline on this device. */
interface SettingsStorage {
	/** One consistent read of everything saved; throws when the saved record cannot be read. */
	suspend fun snapshot(): LocalSettingsSnapshot
	suspend fun save(settings: Settings)
	suspend fun portableSettings(native: Settings): Settings
	suspend fun saveLastStation(id: String)
	suspend fun saveApiBase(base: String)
	/** Saves settings, station and baseline in one activation. Only an explicit import may replace an unreadable record. */
	suspend fun saveAccepted(settings: Settings, lastStation: String, baseline: SyncBaseline?, replaceUnreadable: Boolean)
}
