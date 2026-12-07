package nyc.juliet.subwaysfornerds.coretests

import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import nyc.juliet.subwaysfornerds.core.BetaAvailability
import nyc.juliet.subwaysfornerds.core.ServiceAlert
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** Exercise the operator token matcher on Android's actual regex/normalization runtime. */
@RunWith(AndroidJUnit4::class)
class BetaAvailabilityAndroidTest {
	@Test fun unicodeAndPunctuatedOperatorNamesAreSuppressedOnAndroid() {
		val original = Regex("(?<![a-z0-9])(?:N[.\\s]*J[.\\s_-]*Transit|New[\\s._-]+Jersey[\\s._-]+Transit|NJT)(?![a-z0-9])", RegexOption.IGNORE_CASE)
		val safe = ServiceAlert("notice", "Hoboken", "Service in New Jersey", routes = listOf("PATH-HOB", "A"))
		for (variant in listOf("N.J.T.", "NJ\u00a0Transit", "N\u202fJ\u2009Transit", "Ｎ．Ｊ．Ｔ．", "N\u200bJ\u200bT")) {
			Log.i("BetaAvailabilityProbe", "legacy recognized ${variant.map { it.code }} = ${original.containsMatchIn(variant)}")
			assertNull(variant, BetaAvailability.alert(safe.copy(description = variant)))
			assertNull(variant, BetaAvailability.alert(safe.copy(raw = buildJsonObject { put("translation", variant) })))
		}
		assertEquals(safe, BetaAvailability.alert(safe))
	}
}
