package nyc.juliet.subwaysfornerds.ui

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.launch
import nyc.juliet.subwaysfornerds.core.BetaAvailability
import nyc.juliet.subwaysfornerds.core.FleetFacets
import nyc.juliet.subwaysfornerds.core.FleetOfflineManifest
import nyc.juliet.subwaysfornerds.core.FleetPackJob
import nyc.juliet.subwaysfornerds.core.FleetPackManifest
import nyc.juliet.subwaysfornerds.core.FleetPackSelection
import nyc.juliet.subwaysfornerds.core.LoadProgress
import nyc.juliet.subwaysfornerds.core.TransitException
import nyc.juliet.subwaysfornerds.core.load
import nyc.juliet.subwaysfornerds.ui.data.FleetBackgroundDownload
import nyc.juliet.subwaysfornerds.ui.data.FleetBackgroundDownload.Phase
import nyc.juliet.subwaysfornerds.ui.data.FleetStorage
import nyc.juliet.subwaysfornerds.ui.data.FleetTransfer
import nyc.juliet.subwaysfornerds.ui.data.TransitService
import java.net.URI
import java.util.UUID

/**
 * Explicit fleet downloads: prepare a pack for the chosen scope, review its sizes, then download.
 * Preparing polls the server only while the app is on screen. The archive transfer and install
 * continue in the background with a progress notification. A failed or canceled update always
 * keeps the previous saved fleet.
 */
@Stable
class FleetPackModel(private val scope: CoroutineScope, private val app: AppModel, val store: FleetStorage?, private val flags: UiFlags = UiFlags.Memory()) {
	var offlineManifest by mutableStateOf<FleetOfflineManifest?>(null); private set
	var availablePack by mutableStateOf<FleetPackManifest?>(null); private set
	var selection by mutableStateOf(FleetPackSelection()); private set
	var facets by mutableStateOf(FleetFacets()); private set
	var facetsError by mutableStateOf<String?>(null); private set
	var isPreparing by mutableStateOf(false); private set
	/** The pack job while the server prepares it; null until the request is accepted. */
	var job by mutableStateOf<FleetPackJob?>(null); private set
	/** The shown progress of a background download. */
	var download by mutableStateOf<FleetTransfer?>(null); private set
	/** The background download, from its saved record and the scheduled work. */
	var background by mutableStateOf<FleetBackgroundDownload?>(null); private set
	var error by mutableStateOf<String?>(null); private set
	/** Browse the saved download instead of live fleet reports. */
	var useSavedFleet by mutableStateOf(false)

	/** A request for the activity to check notification permission, asking at most once per device. */
	data class NotificationCheck(val token: UUID, val mayAsk: Boolean)
	var notificationCheck by mutableStateOf<NotificationCheck?>(null); private set
	/** Notifications are off, so progress shows only in the app. The download runs either way. */
	var notificationsDenied by mutableStateOf(false); private set

	/** Preparation that paused when the app left the screen; the server keeps building the pack. */
	private data class PausedPrepare(val selection: FleetPackSelection, val jobID: String?, val client: TransitService, val afterExpiry: Boolean)

	private var prepareTask by mutableStateOf<Job?>(null)
	/** The preparation in flight, so leaving the screen can pause and later continue the same request. */
	private var inFlight: PausedPrepare? = null
	private var paused by mutableStateOf<PausedPrepare?>(null)
	private var startJob by mutableStateOf<Job?>(null)
	/**
	 * A download was just requested and the persisted stream has not reported since. It only keeps
	 * a second tap from starting another request; it is never shown, so it cannot hide a completion.
	 */
	private var awaitingReport by mutableStateOf(false)
	private var generation: UUID? = null
	private var foreground = true
	/** The request already rescheduled after an interruption, so a lost request is retried once, not in a loop. */
	private var rescheduled: String? = null
	/** An expired outcome seen while away; it re-prepares once the app is back on screen. */
	private var expiredWhileAway: FleetBackgroundDownload? = null

	val isDownloading: Boolean get() = prepareTask != null || paused != null || startJob != null || awaitingReport || background?.active == true

	suspend fun refreshManifest() {
		offlineManifest = runCatching { store?.manifest() }.getOrNull()
	}

	suspend fun loadFacets() {
		val requested = app.endpoint
		if (!app.connected) return
		facetsError = null
		try {
			val page = app.service.fleet(mapOf("view" to "cars", "retired" to "true"))
			if (requested == app.endpoint) facets = BetaAvailability.fleet(page).facets
		} catch (failure: CancellationException) { throw failure }
		catch (_: Exception) {
			if (requested == app.endpoint) facetsError = "Car type and yard choices are unavailable. You can still prepare all cars or retry loading the choices."
		}
	}

	fun chooseSelection(value: FleetPackSelection) {
		if (isDownloading) return
		selection = BetaAvailability.packSelection(value) ?: run { error = "Choose available car types and yards."; return }
		availablePack = null
		error = null
	}

	/** Asks the server to build the pack and waits, showing its own build progress once reported. */
	fun prepare() {
		if (isDownloading) return
		error = null
		availablePack = null
		launchPrepare(selection, app.service, jobID = null, afterExpiry = false)
	}

	private fun launchPrepare(raw: FleetPackSelection, client: TransitService, jobID: String?, afterExpiry: Boolean) {
		val wanted = BetaAvailability.packSelection(raw) ?: run { error = "Choose available car types and yards before preparing a new pack."; return }
		val resumeID = jobID.takeIf { wanted == raw }
		val token = UUID.randomUUID()
		generation = token
		isPreparing = true
		if (resumeID == null) job = null
		inFlight = PausedPrepare(wanted, resumeID, client, afterExpiry)
		prepareTask = scope.launch {
			try {
				val pack = preparePack(client, wanted, resumeID) { if (generation == token) job = it }
				if (generation == token && client === app.service) {
					availablePack = pack
					if (afterExpiry) error = "The previous archive expired. A fresh pack is ready; review its size and choose Download again."
				}
			} catch (failure: CancellationException) {
				// Leaving the screen pauses polling; keep the job so returning continues it.
				if (generation == token && foreground) finishPrepare(token)
				throw failure
			} catch (failure: Exception) {
				if (generation == token) error = failure.message ?: "The fleet pack could not be prepared."
			}
			finishPrepare(token)
		}
	}

	private suspend fun preparePack(client: TransitService, wanted: FleetPackSelection, jobID: String?, update: (FleetPackJob) -> Unit): FleetPackManifest {
		var restarted = false
		suspend fun again(): FleetPackJob { restarted = true; return client.prepareFleetPack(wanted) }
		// A paused preparation continues its server job; one that expired meanwhile is asked for again.
		var current = if (jobID == null) client.prepareFleetPack(wanted) else try { client.fleetPackStatus(jobID) } catch (_: TransitException.NotFound) { again() }
		update(current)
		// The server may scan several million recent events on its first build; wait through its 20-minute limit.
		val deadline = System.currentTimeMillis() + 21 * 60 * 1000L
		while (current.state == "preparing") {
			if (System.currentTimeMillis() > deadline) throw IllegalStateException("This fleet pack is taking longer than expected. Try preparing it again. Your saved fleet is still available.")
			delay(1000)
			current = try { client.fleetPackStatus(current.jobId) } catch (expired: TransitException.NotFound) {
				if (restarted) throw expired
				again()
			}
			update(current)
		}
		val pack = current.manifest
		if (current.state != "ready" || pack == null || pack.selection.historyDays != wanted.historyDays ||
			pack.selection.equipment.toSet() != wanted.equipment.toSet() || pack.selection.yards.toSet() != wanted.yards.toSet()) {
			throw IllegalStateException("The server returned a fleet pack for a different selection. Prepare it again.")
		}
		return pack
	}

	private fun finishPrepare(token: UUID) {
		if (generation != token) return
		job = null
		isPreparing = false
		generation = null
		prepareTask = null
		inFlight = null
	}

	/** Schedules the prepared pack's download; it continues if the rider leaves the app. */
	fun startDownload() {
		val pack = availablePack ?: return
		if (BetaAvailability.packSelection(pack.selection) != pack.selection) { error = "Choose available car types and yards before preparing a new pack."; return }
		val storage = store ?: return
		if (isDownloading) return
		error = null
		download = FleetTransfer("Downloading fleet archive", 0, pack.archiveByteLength, null)
		val mayAsk = !flags.get(NOTIFICATIONS_REQUESTED)
		if (mayAsk) flags.set(NOTIFICATIONS_REQUESTED, true)
		notificationCheck = NotificationCheck(UUID.randomUUID(), mayAsk)
		val base = app.endpoint
		rescheduled = null
		awaitingReport = true
		startJob = scope.launch {
			try {
				// The persisted record and its work are the only source of state: the work may already
				// have finished by the time enqueue returns, so nothing is assumed here.
				storage.enqueueDownload(pack, base)
			} catch (failure: CancellationException) { awaitingReport = false; throw failure }
			catch (failure: Exception) {
				awaitingReport = false
				download = null
				error = failure.message ?: "The fleet download could not start. Your previous download is still available."
			} finally { startJob = null }
		}
	}

	/** The activity's answer to [notificationCheck]. */
	fun notificationPermissionResult(granted: Boolean) {
		notificationCheck = null
		notificationsDenied = !granted
	}

	/**
	 * Follows the background download while the app is on screen. Finished downloads refresh the
	 * saved fleet; failed and expired ones are shown once and acknowledged.
	 */
	suspend fun watchDownloads() {
		val storage = store ?: return
		storage.backgroundDownload.conflate().collect { update(storage, it) }
	}

	private suspend fun update(storage: FleetStorage, state: FleetBackgroundDownload?) {
		val previous = background
		background = state
		// The stream has reported since the request; from here it alone decides what is shown.
		awaitingReport = false
		when (state?.phase) {
			null -> {
				download = null
				rescheduled = null
				if (previous != null) refreshManifest()
			}
			Phase.FAILED -> {
				rescheduled = null
				download = null
				background = null
				if (state.apiBase == app.endpoint && !isPreparing && availablePack == null && BetaAvailability.packSelection(state.pack.selection) == state.pack.selection) availablePack = state.pack
				error = state.message ?: "The fleet download failed. Your previous download is still available."
				runCatching { storage.acknowledgeOutcome() }
				refreshManifest()
			}
			Phase.EXPIRED -> {
				rescheduled = null
				download = null
				background = null
				runCatching { storage.acknowledgeOutcome() }
				if (state.apiBase != app.endpoint) return
				if (!foreground) { expiredWhileAway = state; return }
				reprepareExpired(state)
			}
			Phase.INTERRUPTED -> {
				download = state.transfer ?: download
				if (rescheduled != state.requestId && startJob == null) {
					rescheduled = state.requestId
					try { storage.resumeDownload() }
					catch (failure: CancellationException) { throw failure }
					catch (failure: Exception) { error = failure.message ?: "The fleet download could not continue. Your previous download is still available." }
				}
			}
			else -> {
				val transfer = state.transfer
				val current = download
				// Updates can arrive out of order; within a stage the bar only moves forward.
				download = when {
					transfer == null -> current?.takeIf { previous?.pack?.id == state.pack.id } ?: FleetTransfer("Downloading fleet archive", 0, state.pack.archiveByteLength, null)
					current == null || current.stageLabel != transfer.stageLabel || (transfer.fraction ?: 0.0) >= (current.fraction ?: 0.0) -> transfer
					else -> current
				}
			}
		}
	}

	private fun reprepareExpired(state: FleetBackgroundDownload) {
		if (prepareTask != null || paused != null) return
		availablePack = null
		error = null
		launchPrepare(state.pack.selection, app.service, jobID = null, afterExpiry = true)
	}

	/**
	 * The app is leaving the foreground. A background download continues; preparing keeps its
	 * server job and pauses polling until the app returns.
	 */
	fun leavingForeground() {
		foreground = false
		val running = prepareTask ?: return
		paused = inFlight?.copy(jobID = job?.jobId ?: inFlight?.jobID)
		prepareTask = null
		running.cancel()
	}

	/** The app is back on screen: paused preparation continues with its job, or an expired download prepares again. */
	fun returnedToForeground() {
		foreground = true
		paused?.let { resume ->
			paused = null
			if (resume.client !== app.service) { isPreparing = false; job = null; return@let }
			launchPrepare(resume.selection, resume.client, resume.jobID, resume.afterExpiry)
		}
		expiredWhileAway?.let { expiredWhileAway = null; if (it.apiBase == app.endpoint) reprepareExpired(it) }
	}

	fun cancel() {
		prepareTask?.let { running ->
			running.cancel()
			generation?.let { finishPrepare(it) }
			return
		}
		if (paused != null) { paused = null; isPreparing = false; job = null; generation = null; inFlight = null; return }
		val storage = store ?: return
		if (startJob == null && !awaitingReport && background?.active != true) return
		val starting = startJob
		background = null
		download = null
		rescheduled = null
		awaitingReport = false
		startJob = scope.launch {
			try {
				starting?.join()
				storage.cancelDownload()
			} catch (failure: CancellationException) { throw failure }
			catch (failure: Exception) { error = failure.message ?: "The fleet download could not be cancelled." }
			finally { startJob = null }
			refreshManifest()
		}
	}

	suspend fun delete() {
		if (isDownloading) return
		try {
			store?.delete()
			offlineManifest = null
			useSavedFleet = false
		} catch (failure: CancellationException) { throw failure }
		catch (failure: Exception) { error = failure.message }
	}

	/** Cached content belongs to one endpoint; a download from the previous endpoint stops. */
	fun endpointChanged() {
		cancel()
		availablePack = null
		facets = FleetFacets()
	}

	/** The bar while the server builds a pack: its own build progress once the job reports it. */
	val packLoad: LoadProgress get() {
		val current = job ?: return LoadProgress(null, "Sending your fleet selection to ${hostOf(app.endpoint)}…")
		val progress = current.progress ?: return LoadProgress(null, "The server is preparing your fleet pack…")
		return progress.load
	}
	val downloadLoad: LoadProgress get() {
		val state = background
		return when {
			state?.phase == Phase.WAITING_FOR_NETWORK || (state?.phase == Phase.QUEUED && !app.connected) -> LoadProgress(null, "Waiting for a network connection…")
			state?.phase == Phase.RETRYING -> LoadProgress(download?.fraction, "The connection dropped. The download will continue…")
			else -> (download ?: FleetTransfer("Downloading fleet archive", 0, null, null)).load
		}
	}

	private fun hostOf(endpoint: String): String = runCatching { URI(endpoint).host }.getOrNull() ?: "the server"

	companion object {
		/** Set once the notification permission has been offered, so the system dialog appears only once. */
		const val NOTIFICATIONS_REQUESTED = "fleetNotificationsRequested"
	}
}
