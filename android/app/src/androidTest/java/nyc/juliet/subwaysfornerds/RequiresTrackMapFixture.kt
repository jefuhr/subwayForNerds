package nyc.juliet.subwaysfornerds

/**
 * Marks suites that need the track-map fixture and prepared map resources. They run through
 * scripts/test-track-map-android.sh; the general fixture runner leaves them out by annotation,
 * because the Android Gradle plugin passes only the first entry of a comma-separated class list.
 */
@Retention(AnnotationRetention.RUNTIME)
@Target(AnnotationTarget.CLASS)
annotation class RequiresTrackMapFixture
