package nyc.juliet.subwaysfornerds

/**
 * Marks suites or tests that need the Map tab, the track-map fixture or prepared map resources. They run
 * through scripts/test-track-map-android.sh, which builds with the track map enabled; the general fixture
 * runner leaves them out by annotation, because the Android Gradle plugin passes only the first entry of a
 * comma-separated class list.
 */
@Retention(AnnotationRetention.RUNTIME)
@Target(AnnotationTarget.CLASS, AnnotationTarget.FUNCTION)
annotation class RequiresTrackMapFixture
