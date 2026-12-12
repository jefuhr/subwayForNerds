package nyc.juliet.subwaysfornerds.data

import android.app.NotificationManager
import android.content.Context
import androidx.work.WorkManager
import androidx.work.await
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

private const val LEGACY_FLEET_WORK = "fleet-pack-download"

/** Runs on every process start so interruptions, skipped releases and reinstated legacy files can recover. */
internal suspend fun retireFleetDownloads(context: Context) = withContext(Dispatchers.IO) {
	val work = WorkManager.getInstance(context)
	work.cancelUniqueWork(LEGACY_FLEET_WORK).await()
	work.cancelAllWorkByTag(LEGACY_FLEET_WORK).await()

	context.getSystemService(NotificationManager::class.java)?.apply {
		cancel(4_101)
		cancel(4_102)
		deleteNotificationChannel("fleet_downloads")
	}
	val flags = context.getSharedPreferences("ui-flags", Context.MODE_PRIVATE)
	if (flags.contains("fleetNotificationsRequested") && !flags.edit().remove("fleetNotificationsRequested").commit()) {
		throw IOException("Could not clear the legacy notification prompt flag.")
	}
	removeLegacyFleetFiles(context.noBackupFilesDir)
}

internal fun removeLegacyFleetFiles(noBackupDir: File, delete: (Path) -> Unit = Files::delete) {
	val root = File(noBackupDir, "fleet-v1").toPath()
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
