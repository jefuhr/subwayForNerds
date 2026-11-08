plugins {
	id("com.android.application")
	id("org.jetbrains.kotlin.plugin.compose")
	kotlin("plugin.serialization")
}

// Play upload signing. The keystore path, alias and passwords come from environment variables or
// the Gradle user home (~/.gradle/gradle.properties), never from this repository. Debug and
// optimized builds keep the debug key. bundleRelease, the Play upload, stops with instructions
// when the upload key is missing; assembleRelease still builds an unsigned APK for local checks.
val uploadSigningNames = listOf("SFN_UPLOAD_STORE_FILE", "SFN_UPLOAD_STORE_PASSWORD", "SFN_UPLOAD_KEY_ALIAS", "SFN_UPLOAD_KEY_PASSWORD")
val uploadSigning: Map<String, String> = uploadSigningNames.mapNotNull { name ->
	(providers.environmentVariable(name).orNull ?: providers.gradleProperty(name).orNull)?.takeIf { it.isNotBlank() }?.let { name to it }
}.toMap()
val uploadStoreFile: File? = uploadSigning["SFN_UPLOAD_STORE_FILE"]?.let { File(it.replaceFirst(Regex("^~(?=/)"), System.getProperty("user.home"))) }
val uploadSigningProblem: String? = when {
	rootProject.file("gradle.properties").let { file -> file.isFile && file.readLines().any { line -> uploadSigningNames.any { line.trim().startsWith(it) } } } ->
		"Remove the SFN_UPLOAD_* values from android/gradle.properties. Upload signing values belong in environment variables or ~/.gradle/gradle.properties, outside the repository."
	uploadSigning.isEmpty() ->
		"Release signing is not configured. Set ${uploadSigningNames.joinToString()} as environment variables or in ~/.gradle/gradle.properties. See docs/store-readiness.md."
	uploadSigning.size < uploadSigningNames.size ->
		"Release signing is missing ${uploadSigningNames.filterNot(uploadSigning::containsKey).joinToString()}. Set them as environment variables or in ~/.gradle/gradle.properties."
	uploadStoreFile?.isAbsolute != true -> "SFN_UPLOAD_STORE_FILE must be an absolute path to a keystore outside the repository."
	!uploadStoreFile.isFile -> "The upload keystore ${uploadStoreFile.path} does not exist."
	uploadStoreFile.canonicalFile.startsWith(rootDir.parentFile.canonicalFile) ->
		"Keep the upload keystore outside the repository; ${uploadStoreFile.path} is inside it."
	else -> null
}
gradle.taskGraph.whenReady {
	val problem = uploadSigningProblem ?: return@whenReady
	val requested = allTasks.filter { it.project == project }.map { it.name }
	val uploads = requested.filter { it == "bundleRelease" || it == "signReleaseBundle" || it.startsWith("publishRelease") }
	if (uploads.isNotEmpty()) throw GradleException("$problem (needed by ${uploads.joinToString()})")
	if ("assembleRelease" in requested) logger.warn("assembleRelease will build an unsigned APK. $problem")
}

val trackMap = providers.gradleProperty("sfn.trackMap").orNull == "true"

android {
	namespace = "nyc.juliet.subwaysfornerds"
	compileSdk { version = release(37) { minorApiLevel = 0 } }
	defaultConfig {
		applicationId = "nyc.juliet.subwaysfornerds"
		minSdk = 31
		targetSdk = 37
		versionCode = 1
		versionName = "0.8.0"
		testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
		// Leaves out suites bound to another dedicated AVD; the Android Gradle plugin reports
		// assumption skips as failures.
		testInstrumentationRunnerArguments["filter"] = "nyc.juliet.subwaysfornerds.DedicatedAvdFilter"
		// The track map is a delayed feature: builds leave out its tab and any locally prepared
		// artwork unless -Psfn.trackMap=true, which scripts/test-track-map-android.sh passes.
		buildConfigField("boolean", "TRACK_MAP", trackMap.toString())
	}
	if (!trackMap) androidResources.ignoreAssetsPatterns += "<dir>track-map"
	signingConfigs {
		if (uploadSigningProblem == null) create("release") {
			storeFile = uploadStoreFile
			storePassword = uploadSigning.getValue("SFN_UPLOAD_STORE_PASSWORD")
			keyAlias = uploadSigning.getValue("SFN_UPLOAD_KEY_ALIAS")
			keyPassword = uploadSigning.getValue("SFN_UPLOAD_KEY_PASSWORD")
		}
	}
	buildTypes {
		debug { applicationIdSuffix = ".debug" }
		release {
			signingConfig = signingConfigs.findByName("release")
			isMinifyEnabled = false
			proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
		}
		create("optimized") {
			initWith(getByName("release"))
			applicationIdSuffix = ".debug"
			isDebuggable = false
			isMinifyEnabled = true
			isShrinkResources = true
			// An in-place performance build for the installed debug app; production signing stays separate.
			signingConfig = signingConfigs.getByName("debug")
			matchingFallbacks += listOf("release")
		}
	}
	buildFeatures { compose = true; buildConfig = true }
	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_17
		targetCompatibility = JavaVersion.VERSION_17
	}
	testOptions { unitTests.isIncludeAndroidResources = true }
	packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
}
dependencies {
	implementation(project(":transit-core"))
	implementation(project(":fleet-offline"))
	implementation(platform("androidx.compose:compose-bom:2026.09.00"))
	implementation("androidx.core:core-ktx:1.17.0")
	implementation("androidx.activity:activity-compose:1.11.0")
	implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
	implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.4")
	implementation("androidx.navigation:navigation-compose:2.9.5")
	implementation("androidx.compose.material3:material3")
	implementation("androidx.compose.material:material-icons-extended")
	implementation("androidx.compose.ui:ui")
	implementation("androidx.compose.ui:ui-tooling-preview")
	implementation("androidx.browser:browser:1.9.0")
	implementation("androidx.datastore:datastore-preferences:1.1.7")
	implementation("androidx.work:work-runtime-ktx:2.10.5")
	implementation("androidx.glance:glance-appwidget:1.2.0")
	implementation("androidx.glance:glance-material3:1.2.0")
	implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
	implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
	implementation("com.squareup.okhttp3:okhttp:4.12.0")
	testImplementation("junit:junit:4.13.2")
	testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
	testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
	androidTestImplementation(platform("androidx.compose:compose-bom:2026.09.00"))
	androidTestImplementation("androidx.test:runner:1.7.0")
	androidTestImplementation("androidx.test.ext:junit:1.3.0")
	androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
	androidTestImplementation("androidx.work:work-testing:2.10.5")
	androidTestImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
	androidTestImplementation("androidx.compose.ui:ui-test-junit4")
	debugImplementation("androidx.compose.ui:ui-test-manifest")
	debugImplementation("androidx.compose.ui:ui-tooling")
}
