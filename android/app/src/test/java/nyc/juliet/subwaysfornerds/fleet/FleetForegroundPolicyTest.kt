package nyc.juliet.subwaysfornerds.fleet

import androidx.work.WorkInfo
import nyc.juliet.subwaysfornerds.fleet.FleetForegroundPolicy.Mode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * When a fleet download asks for a foreground service, and what happens when it does not get one.
 * WorkManager 2.10.5 moves a run into its foreground set before starting the service and does not
 * move it back when the start is refused, so a refused run ends and the request continues as
 * fresh ordinary work.
 */
class FleetForegroundPolicyTest {
	@Test fun aNewRequestAsksForTheForegroundService() {
		assertEquals(Mode.FOREGROUND_SERVICE, FleetForegroundPolicy.mode(withoutForegroundService = false, appVisible = false))
		assertEquals(Mode.FOREGROUND_SERVICE, FleetForegroundPolicy.mode(withoutForegroundService = false, appVisible = true))
	}

	@Test fun aRefusedRequestContinuesAsOrdinaryWorkUntilTheAppIsOnScreen() {
		assertEquals(Mode.ORDINARY_WORK, FleetForegroundPolicy.mode(withoutForegroundService = true, appVisible = false))
		// On screen, Android allows the start again and resets the data sync time limit.
		assertEquals(Mode.FOREGROUND_SERVICE, FleetForegroundPolicy.mode(withoutForegroundService = true, appVisible = true))
	}

	@Test fun onlyAStartedForegroundServiceCountsAsPromoted() {
		assertTrue(FleetForegroundPolicy.promoted(requestSucceeded = true, serviceInForeground = true))
		// The updater's future failed: Processor.startForeground threw after moving the run.
		assertFalse(FleetForegroundPolicy.promoted(requestSucceeded = false, serviceInForeground = false))
		// The future succeeded, but SystemForegroundService only logged its own startForeground failure.
		assertFalse(FleetForegroundPolicy.promoted(requestSucceeded = true, serviceInForeground = false))
		assertFalse(FleetForegroundPolicy.promoted(requestSucceeded = false, serviceInForeground = true))
	}

	@Test fun theDataSyncTimeLimitSendsTheNextRunToOrdinaryWork() {
		assertTrue(FleetForegroundPolicy.ordinaryWorkAfterStop(WorkInfo.STOP_REASON_FOREGROUND_SERVICE_TIMEOUT))
		for (reason in listOf(WorkInfo.STOP_REASON_CONSTRAINT_CONNECTIVITY, WorkInfo.STOP_REASON_CANCELLED_BY_APP, WorkInfo.STOP_REASON_TIMEOUT, WorkInfo.STOP_REASON_QUOTA, WorkInfo.STOP_REASON_UNKNOWN, WorkInfo.STOP_REASON_NOT_STOPPED))
			assertFalse("stop reason $reason", FleetForegroundPolicy.ordinaryWorkAfterStop(reason))
	}
}
