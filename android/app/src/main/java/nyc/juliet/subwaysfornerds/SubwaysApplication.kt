package nyc.juliet.subwaysfornerds

import android.app.Application
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import nyc.juliet.subwaysfornerds.data.retireFleetDownloads
import nyc.juliet.subwaysfornerds.ui.AppContainer

/**
 * Widget refresh work is scheduled by the widget receiver when widgets are placed or removed,
 * and again when settings change, so an app without widgets never polls.
 */
class SubwaysApplication : Application() {
	override fun onCreate() {
		super.onCreate()
		CoroutineScope(Dispatchers.IO).launch {
			try {
				retireFleetDownloads(this@SubwaysApplication)
			} catch (cancelled: CancellationException) {
				throw cancelled
			} catch (failure: Exception) {
				Log.w("FleetRetirement", "Fleet cleanup will retry on the next process start.", failure)
			}
		}
	}

	val container: AppContainer by lazy { AppContainer(this) }
}
