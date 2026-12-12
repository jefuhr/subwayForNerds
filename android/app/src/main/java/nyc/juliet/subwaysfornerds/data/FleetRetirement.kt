package nyc.juliet.subwaysfornerds.data

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.UserManager
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.WorkManager
import androidx.work.await
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

private const val LEGACY_FLEET_WORK = "fleet-pack-download"
private const val WORK_CANCELLATION_WINDOW_MILLIS = 60_000L

/** Rechecks legacy state on process start, waiting for credential-protected storage when needed. */
internal suspend fun retireFleetDownloads(context: Context) = withContext(Dispatchers.IO) {
	val user = checkNotNull(context.getSystemService(UserManager::class.java))
	awaitFleetStorageUnlock({ user.isUserUnlocked }) { onUnlock ->
		val receiver = object : BroadcastReceiver() {
			override fun onReceive(context: Context, intent: Intent) {
				if (intent.action == Intent.ACTION_USER_UNLOCKED && user.isUserUnlocked) onUnlock()
			}
		}
		ContextCompat.registerReceiver(context, receiver, IntentFilter(Intent.ACTION_USER_UNLOCKED), ContextCompat.RECEIVER_NOT_EXPORTED)
		AutoCloseable { context.unregisterReceiver(receiver) }
	}

	val flags by lazy { context.getSharedPreferences("ui-flags", Context.MODE_PRIVATE) }
	finishFleetRetirement(
		cancelWork = {
			val work = WorkManager.getInstance(context)
			work.cancelUniqueWork(LEGACY_FLEET_WORK).await()
			work.cancelAllWorkByTag(LEGACY_FLEET_WORK).await()
		},
		removeFiles = { removeLegacyFleetFiles(context.noBackupFilesDir) },
		clearNotifications = {
			context.getSystemService(NotificationManager::class.java)?.apply {
				cancel(4_101)
				cancel(4_102)
				deleteNotificationChannel("fleet_downloads")
			}
		},
		promptFlagExists = { flags.contains("fleetNotificationsRequested") },
		removePromptFlag = { flags.edit().remove("fleetNotificationsRequested").commit() },
		onFailure = { message, failure -> Log.w("FleetRetirement", message, failure) },
	)
}

internal suspend fun awaitFleetStorageUnlock(isUnlocked: () -> Boolean, register: (() -> Unit) -> AutoCloseable) {
	if (isUnlocked()) return
	val unlocked = CompletableDeferred<Unit>()
	register { unlocked.complete(Unit) }.use {
		// Unlock may have happened before the receiver was registered.
		if (!isUnlocked()) unlocked.await()
	}
}

internal suspend fun finishFleetRetirement(
	cancelWork: suspend () -> Unit,
	removeFiles: () -> Unit,
	clearNotifications: () -> Unit,
	promptFlagExists: () -> Boolean,
	removePromptFlag: () -> Boolean,
	onFailure: (String, Exception) -> Unit,
) {
	coroutineScope {
		// A full package update stops the old beta process, which owned every fleet writer.
		// Restored requests in this process run the no-op worker, so deletion can proceed
		// while WorkManager is unable to update its database.
		launch { retryFleetCleanup("reclaiming legacy fleet files", onFailure) { removeFiles() } }
		launch {
			val finished = withTimeoutOrNull(WORK_CANCELLATION_WINDOW_MILLIS) {
				retryFleetCleanup("cancelling legacy fleet work", onFailure, cancelWork)
			}
			if (finished == null) {
				onFailure("Legacy fleet work cancellation will retry on the next process start.", IOException("Cancellation timed out."))
			}
		}
		launch { retryFleetCleanup("clearing legacy fleet notifications", onFailure) { clearNotifications() } }
		launch {
			var removalPending = false
			retryFleetCleanup("clearing the legacy notification prompt flag", onFailure) {
				// A failed SharedPreferences commit can still remove the flag in memory.
				removalPending = removalPending || promptFlagExists()
				if (removalPending && !removePromptFlag()) {
					throw IOException("Could not write the legacy notification prompt removal.")
				}
			}
		}
	}
}

private suspend fun retryFleetCleanup(
	step: String,
	onFailure: (String, Exception) -> Unit,
	action: suspend () -> Unit,
) {
	var backoffMillis = 1_000L
	while (true) {
		try {
			action()
			return
		} catch (cancelled: CancellationException) {
			throw cancelled
		} catch (failure: Exception) {
			onFailure("Will retry $step.", failure)
			delay(backoffMillis)
			backoffMillis = (backoffMillis * 2).coerceAtMost(60_000L)
		}
	}
}

private fun legacyFleetPath(noBackupDir: File): Path = File(noBackupDir, "fleet-v1").toPath()

/** Counts remaining fleet files without crossing links, including during a partial cleanup. */
internal fun legacyFleetBytes(noBackupDir: File): Long {
	var bytes = 0L
	Files.walkFileTree(legacyFleetPath(noBackupDir), object : SimpleFileVisitor<Path>() {
		override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
			if (attrs.isRegularFile) bytes += attrs.size()
			return FileVisitResult.CONTINUE
		}

		// Cleanup can delete an entry between directory enumeration and reading its attributes.
		override fun visitFileFailed(file: Path, exc: IOException): FileVisitResult = FileVisitResult.CONTINUE
		override fun postVisitDirectory(dir: Path, exc: IOException?): FileVisitResult = FileVisitResult.CONTINUE
	})
	return bytes
}

internal fun removeLegacyFleetFiles(noBackupDir: File, delete: (Path) -> Unit = Files::delete) {
	val root = legacyFleetPath(noBackupDir)
	// The default walk never follows links. The old manifest and pending records are never read.
	Files.walkFileTree(root, object : SimpleFileVisitor<Path>() {
		override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
			delete(file)
			return FileVisitResult.CONTINUE
		}

		override fun postVisitDirectory(dir: Path, exc: IOException?): FileVisitResult {
			exc?.let { throw it }
			delete(dir)
			return FileVisitResult.CONTINUE
		}

		override fun visitFileFailed(file: Path, exc: IOException): FileVisitResult {
			if (file == root && exc is NoSuchFileException) return FileVisitResult.TERMINATE
			throw exc
		}
	})
}
