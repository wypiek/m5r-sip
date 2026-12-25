import com.android.build.api.dsl.ApplicationExtension

plugins { id("com.android.application") }

// The version is shared with the desktop app, so both go out in one release.
val release = Regex("\"version\": \"(\\d+)\\.(\\d+)\\.(\\d+)\"").find(rootDir.resolve("../desktop/package.json").readText())!!
val (major, minor, patch) = release.destructured

/** Made with new-key.sh. Phones only accept updates signed with the same key as before. */
val keyFile: String? = System.getenv("M5R_ANDROID_KEY_FILE")

configure<ApplicationExtension> {
    namespace = "uk.m5r.app"
    compileSdk = 37
    defaultConfig {
        applicationId = "uk.m5r.app"
        minSdk = 29
        targetSdk = 36
        versionCode = major.toInt() * 10000 + minor.toInt() * 100 + patch.toInt()
        versionName = "$major.$minor.$patch"
    }
    buildFeatures { buildConfig = true }
    if (keyFile != null) signingConfigs.create("release") {
        storeFile = file(keyFile)
        storeType = "PKCS12"
        storePassword = "m5r-key"
        keyAlias = "m5r"
        keyPassword = "m5r-key"
    }
    buildTypes {
        // Shrunk as well, so that the tests run what people get.
        all {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        release {
            if (keyFile != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.1")
    implementation("androidx.core:core-ktx:1.20.0")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
}
