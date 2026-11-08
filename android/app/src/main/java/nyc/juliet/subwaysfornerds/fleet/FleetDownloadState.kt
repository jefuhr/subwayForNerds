package nyc.juliet.subwaysfornerds.fleet

import androidx.work.WorkInfo
import nyc.juliet.subwaysfornerds.ui.data.FleetBackgroundDownload
import nyc.juliet.subwaysfornerds.ui.data.FleetBackgroundDownload.Phase
import nyc.juliet.subwaysfornerds.ui.data.FleetTransfer

/** The unique download work as WorkManager reports it, reduced to what the screen explains. */
data class FleetWorkStatus(val state: State, val attempts: Int = 0, val waitingForNetwork: Boolean = false) {
	enum class State { ENQUEUED, RUNNING, FINISHED }

	companion object {
		/** The live request when there is one, otherwise the last finished one; null when none was ever scheduled. */
		fun of(infos: List<WorkInfo>): FleetWorkStatus? {
			val info = infos.firstOrNull { !it.state.isFinished } ?: infos.lastOrNull() ?: return null
			val state = when (info.state) {
				WorkInfo.State.RUNNING -> State.RUNNING
				WorkInfo.State.ENQUEUED, WorkInfo.State.BLOCKED -> State.ENQUEUED
				else -> State.FINISHED
			}
			return FleetWorkStatus(state, info.runAttemptCount, info.stopReason == WorkInfo.STOP_REASON_CONSTRAINT_CONNECTIVITY)
		}
	}
}

object FleetDownloadState {
	/**
	 * Combines the saved pending record, this process's measured progress and the scheduled work. The
	 * record decides whether a download exists; the work only explains what an active one is doing.
	 */
	fun reconcile(pending: PendingFleetDownload?, progress: FleetDownloadProgress?, work: FleetWorkStatus?): FleetBackgroundDownload? {
		pending ?: return null
		return when (pending.state) {
			PendingFleetDownload.State.FAILED -> FleetBackgroundDownload(pending.pack, pending.apiBase, Phase.FAILED, message = pending.message, requestId = pending.requestId)
			PendingFleetDownload.State.EXPIRED -> FleetBackgroundDownload(pending.pack, pending.apiBase, Phase.EXPIRED, message = pending.message, requestId = pending.requestId)
			PendingFleetDownload.State.ACTIVE -> {
				val transfer = progress?.transfer()
				val phase = when {
					transfer != null -> Phase.RUNNING
					work == null || work.state == FleetWorkStatus.State.FINISHED -> Phase.INTERRUPTED
					work.state == FleetWorkStatus.State.RUNNING -> Phase.RUNNING
					work.waitingForNetwork -> Phase.WAITING_FOR_NETWORK
					work.attempts > 0 -> Phase.RETRYING
					else -> Phase.QUEUED
				}
				FleetBackgroundDownload(pending.pack, pending.apiBase, phase, transfer, requestId = pending.requestId)
			}
		}
	}
}

/** Progress in the measured unit of its stage: records while the server reports them, bytes otherwise. */
fun FleetDownloadProgress.transfer(): FleetTransfer {
	val records = totalBytes == null && totalRecords != null
	return FleetTransfer(stage.label, if (records) completedRecords ?: 0 else completedBytes, if (records) totalRecords else totalBytes, detail, records)
}
