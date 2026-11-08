package nyc.juliet.subwaysfornerds.fleet

import android.app.ActivityManager
import android.content.Context
import android.os.Process
import android.os.SystemClock
import androidx.work.WorkInfo
import kotlinx.coroutines.delay

/**
 * Whether a fleet download run asks for a foreground service, and what a refusal means.
 *
 * WorkManager 2.10.5 moves a run into its foreground set (`Processor.startForeground`) before it
 * calls `startForegroundService`, and nothing moves it back when that call is refused; a refusal
 * of the service's own `startForeground` is only logged inside `SystemForegroundService`. Either
 * way the run is no longer ordinary work, so a refused run ends (WorkManager then cleans it up) and
 * the request continues as fresh ordinary work on its next run.
 */
object FleetForegroundPolicy {
	enum class Mode { FOREGROUND_SERVICE, ORDINARY_WORK }

	/**
	 * A request asks for the foreground service until the system refuses it; after that it stays
	 * ordinary work, except while the app is on screen, where Android allows the start again and
	 * resets the data sync time limit.
	 */
	fun mode(withoutForegroundService: Boolean, appVisible: Boolean): Mode =
		if (!withoutForegroundService || appVisible) Mode.FOREGROUND_SERVICE else Mode.ORDINARY_WORK

	/** A run counts as promoted only when the request succeeded and the service really is in the foreground. */
	fun promoted(requestSucceeded: Boolean, serviceInForeground: Boolean): Boolean = requestSucceeded && serviceInForeground

	/** Android 15's data sync limit stopped the service; starting another one would be refused. */
	fun ordinaryWorkAfterStop(stopReason: Int): Boolean = stopReason == WorkInfo.STOP_REASON_FOREGROUND_SERVICE_TIMEOUT
}

/** What the device says about this process. */
object FleetForegroundCheck {
	private const val SERVICE = "androidx.work.impl.foreground.SystemForegroundService"

	/**
	 * Waits briefly for WorkManager's service to be in the foreground in this process. A refusal
	 * inside the service is only logged by WorkManager, so this reads the service's actual state.
	 */
	suspend fun awaitForegroundService(context: Context, timeoutMillis: Long = 10_000): Boolean {
		val manager = context.getSystemService(ActivityManager::class.java) ?: return false
		val deadline = SystemClock.elapsedRealtime() + timeoutMillis
		while (true) {
			// Deprecated for other apps' services; it still reports the caller's own.
			@Suppress("DEPRECATION")
			val running = manager.getRunningServices(Int.MAX_VALUE).orEmpty().any {
				it.service.className == SERVICE && it.service.packageName == context.packageName && it.pid == Process.myPid() && it.foreground
			}
			if (running) return true
			if (SystemClock.elapsedRealtime() >= deadline) return false
			delay(200)
		}
	}

	/** An activity of this app is visible to the rider. */
	fun appVisible(): Boolean {
		val state = ActivityManager.RunningAppProcessInfo().also { ActivityManager.getMyMemoryState(it) }
		return state.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
	}
}
