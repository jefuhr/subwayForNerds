package nyc.juliet.subwaysfornerds

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.runner.Description
import org.junit.runner.manipulation.Filter

/** Marks a suite that runs only on the named dedicated AVD, as passed in SFN_DEDICATED_AVD. */
@Retention(AnnotationRetention.RUNTIME)
@Target(AnnotationTarget.CLASS)
annotation class RequiresDedicatedAvd(val name: String)

/**
 * Leaves out [RequiresDedicatedAvd] suites when the runner names another AVD. A filter is used
 * instead of an assumption, because the Android Gradle plugin reports assumption skips as failures.
 */
class DedicatedAvdFilter : Filter() {
	private val avd = InstrumentationRegistry.getArguments().getString("SFN_DEDICATED_AVD")

	override fun shouldRun(description: Description): Boolean {
		val required = description.testClass?.getAnnotation(RequiresDedicatedAvd::class.java) ?: return true
		return required.name == avd
	}

	override fun describe() = "suites whose dedicated AVD is $avd"
}
