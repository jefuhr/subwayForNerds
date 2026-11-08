package nyc.juliet.subwaysfornerds.fleet

import androidx.work.Data
import androidx.work.WorkInfo
import nyc.juliet.subwaysfornerds.ui.data.FleetBackgroundDownload.Phase
import nyc.juliet.subwaysfornerds.ui.fixturePack
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.util.UUID

/** The saved record decides whether a download exists; WorkManager only explains an active one. */
class FleetDownloadStateTest {
	private val pending = PendingFleetDownload(pack = fixturePack(), apiBase = "https://example.test/api/v1/", startedAt = 1.0)
	private fun work(state: FleetWorkStatus.State, attempts: Int = 0, network: Boolean = false) = FleetWorkStatus(state, attempts, network)
	private fun phase(pending: PendingFleetDownload? = this.pending, progress: FleetDownloadProgress? = null, work: FleetWorkStatus?) = FleetDownloadState.reconcile(pending, progress, work)?.phase

	@Test fun noRecordMeansNoDownloadWhateverTheWorkSays() {
		assertNull(phase(pending = null, work = work(FleetWorkStatus.State.RUNNING)))
		assertNull(phase(pending = null, work = null))
	}

	@Test fun activeRecordsAreExplainedByTheirWork() {
		assertEquals(Phase.QUEUED, phase(work = work(FleetWorkStatus.State.ENQUEUED)))
		assertEquals(Phase.WAITING_FOR_NETWORK, phase(work = work(FleetWorkStatus.State.ENQUEUED, attempts = 1, network = true)))
		assertEquals(Phase.RETRYING, phase(work = work(FleetWorkStatus.State.ENQUEUED, attempts = 2)))
		assertEquals(Phase.RUNNING, phase(work = work(FleetWorkStatus.State.RUNNING)))
		// Measured progress in this process wins over a stale work state.
		val progress = FleetDownloadProgress(FleetDownloadStage.DOWNLOADING, 10, 100)
		val running = FleetDownloadState.reconcile(pending, progress, work(FleetWorkStatus.State.ENQUEUED))!!
		assertEquals(Phase.RUNNING, running.phase)
		assertEquals(10L, running.transfer!!.completed)
		assertEquals(100L, running.transfer!!.total)
	}

	@Test fun everyStateCarriesItsRequestId() {
		for (state in PendingFleetDownload.State.entries) {
			val record = pending.copy(state = state)
			assertEquals(record.requestId, FleetDownloadState.reconcile(record, null, work(FleetWorkStatus.State.FINISHED))!!.requestId)
		}
	}

	@Test fun anActiveRecordWithoutLiveWorkIsInterrupted() {
		assertEquals(Phase.INTERRUPTED, phase(work = null))
		assertEquals(Phase.INTERRUPTED, phase(work = work(FleetWorkStatus.State.FINISHED)))
	}

	@Test fun settledOutcomesKeepTheirMessage() {
		val failed = FleetDownloadState.reconcile(pending.copy(state = PendingFleetDownload.State.FAILED, message = "No space"), null, work(FleetWorkStatus.State.RUNNING))!!
		assertEquals(Phase.FAILED, failed.phase); assertEquals("No space", failed.message)
		assertEquals(Phase.EXPIRED, phase(pending = pending.copy(state = PendingFleetDownload.State.EXPIRED), work = null))
	}

	@Test fun workInfoPrefersTheLiveRequestAndReadsTheConnectivityStop() {
		fun info(state: WorkInfo.State, attempts: Int = 0, stop: Int = WorkInfo.STOP_REASON_NOT_STOPPED) =
			WorkInfo(UUID.randomUUID(), state, emptySet(), Data.EMPTY, Data.EMPTY, attempts, 0, androidx.work.Constraints.NONE, 0, null, Long.MAX_VALUE, stop)
		assertNull(FleetWorkStatus.of(emptyList()))
		assertEquals(work(FleetWorkStatus.State.RUNNING), FleetWorkStatus.of(listOf(info(WorkInfo.State.SUCCEEDED), info(WorkInfo.State.RUNNING))))
		assertEquals(work(FleetWorkStatus.State.FINISHED), FleetWorkStatus.of(listOf(info(WorkInfo.State.CANCELLED))))
		assertEquals(work(FleetWorkStatus.State.ENQUEUED, 1, true), FleetWorkStatus.of(listOf(info(WorkInfo.State.ENQUEUED, 1, WorkInfo.STOP_REASON_CONSTRAINT_CONNECTIVITY))))
	}

	@Test fun recordsWhileTheServerCountsAndBytesOtherwise() {
		val records = FleetDownloadProgress(FleetDownloadStage.PREPARING, completedRecords = 5, totalRecords = 50).transfer()
		assertEquals(true, records.records); assertEquals(5L, records.completed); assertEquals(50L, records.total)
		val bytes = FleetDownloadProgress(FleetDownloadStage.IMPORTING, 7, 70).transfer()
		assertEquals(false, bytes.records); assertEquals("Importing saved fleet", bytes.stageLabel)
	}
}
