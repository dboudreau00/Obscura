plugins {
    id("com.android.application")
    // No `org.jetbrains.kotlin.android`: AGP 9.0+ applies Kotlin support itself, and applying it
    // explicitly is now a hard error (issuetracker 438678642).
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.obscura.app"
    // Forced by the AndroidX libraries: Compose 2026.12 declares a minimum compileSdk of 37.1. Building
    // needs the SDK package `platforms;android-37.1`.
    compileSdk { version = release(37) { minorApiLevel = 1 } }

    defaultConfig {
        applicationId = "dev.obscura.app"
        minSdk = 26        // Covers about 95% of the phones in use
        // Raising compileSdk only lets newer APIs be *called*; raising targetSdk opts every user into
        // new runtime behaviour. The Android 17 (API 37) list was read for this app: of its changes only
        // certificate transparency and the local-network permission touch networking, and neither
        // applies. Tested on API 36; Android 17 itself has not been run.
        targetSdk = 37
        versionCode = 2
        versionName = "0.6.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    /**
     * Two builds: one that can talk to Google, and one that has no Google code in it at all.
     *
     * `foss` is the default and the one that matters here. On GrapheneOS most people have no Play
     * services — sandboxed or otherwise — and an app that merely *degrades* without them still ships
     * Google's libraries inside the APK, still lists them in a reproducible-build diff, and still
     * has to be trusted not to call them. Excluding them from the variant removes the question.
     *
     * Nothing in `src/main` imports a Google class today, which is what makes this a build-file
     * change rather than a refactor — and it is worth keeping that way. Anything Play-specific
     * belongs in `src/play`, so the compiler enforces the boundary instead of a code review.
     */
    flavorDimensions += "distribution"
    productFlavors {
        create("foss") {
            dimension = "distribution"
            isDefault = true
            // Drive needs an OAuth client id at build time; without one the storage screen shows
            // the option greyed out with the reason, rather than hiding it.
            buildConfigField("boolean", "GOOGLE_AVAILABLE", "false")
        }
        create("play") {
            dimension = "distribution"
            buildConfigField("boolean", "GOOGLE_AVAILABLE", "true")
        }
    }

    // The release key is not in the repository, and nothing about it is. Where it lies and what opens it comes from the
    // environment. If any of the four is missing the release stays unsigned, and no other key takes its place: an app
    // that was signed with a different one can never be updated.
    val key = listOf("OBSCURA_KEYSTORE", "OBSCURA_KEYSTORE_PASSWORD", "OBSCURA_KEY_ALIAS", "OBSCURA_KEY_PASSWORD")
        .mapNotNull { providers.environmentVariable(it).orNull?.ifEmpty { null } }
    if (key.size == 4) {
        signingConfigs.create("release") {
            storeFile = file(key[0])
            storePassword = key[1]
            keyAlias = key[2]
            keyPassword = key[3]
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            // Without this, R8 shrinks code but keeps every resource — including the ones belonging
            // to the code it just removed.
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        // Needed for the per-flavour GOOGLE_AVAILABLE constant.
        buildConfig = true
    }
    // No composeOptions block: the Compose compiler comes from the Kotlin plugin now, and pinning
    // kotlinCompilerExtensionVersion here would conflict with it.
}

// AGP 9 removed the `android { kotlinOptions { … } }` block. Kotlin is configured through the
// Kotlin extension directly now.
kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(project(":core-crypto"))

    implementation("androidx.core:core-ktx:1.20.0")

    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1")

    // Background camera-roll backup
    implementation("androidx.work:work-runtime-ktx:2.12.0")

    // Seekable playback of encrypted video, via EncryptedDataSource → ObscuraVault.readRange
    implementation("androidx.media3:media3-exoplayer:1.11.2")
    implementation("androidx.media3:media3-datasource:1.11.2")
    implementation("androidx.media3:media3-ui:1.11.2")

    // Drive authorisation. NOTE: request `drive.file` ONLY — it is non-restricted and avoids the annual
    // CASA security assessment. See docs/RESEARCH.md §1.2. This library alone is enough: the app asks
    // for access to its own Drive files and never needs to know who the user is, so there is no sign-in.
    //
    // `playImplementation`, not `implementation`: the foss variant contains none of this. On a
    // device with no Play services these libraries are dead weight at best, and their presence is
    // exactly what someone auditing the APK would object to.
    "playImplementation"("com.google.android.gms:play-services-auth:22.0.0")

    // Only for the journey on a device, src/androidTest.
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.1")
}
