plugins {
    id("com.android.application")
    // No `org.jetbrains.kotlin.android`: AGP 9.0+ applies Kotlin support itself, and applying it
    // explicitly is now a hard error (issuetracker 438678642).
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.obscura.app"
    // Forced by the AndroidX libraries: lifecycle 2.11 declares a minimum compileSdk of 37.
    compileSdk = 37

    defaultConfig {
        applicationId = "dev.obscura.app"
        minSdk = 26        // Keystore StrongBox + modern crypto; covers ~95% of active devices
        // Deliberately one behind compileSdk. Raising compileSdk only lets newer APIs be *called*;
        // raising targetSdk opts every user into new runtime behaviour — background limits,
        // permission changes, foreground-service rules — none of which has been tested on a device
        // yet. That is a step to take with a device in hand, not to inherit from a dependency bump.
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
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

    buildTypes {
        release {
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

    implementation("androidx.core:core-ktx:1.19.0")

    implementation(platform("androidx.compose:compose-bom:2026.06.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.0")

    // Background camera-roll backup
    implementation("androidx.work:work-runtime-ktx:2.11.2")

    // Seekable playback of encrypted video, via EncryptedDataSource → ObscuraVault.readRange
    implementation("androidx.media3:media3-exoplayer:1.11.0")
    implementation("androidx.media3:media3-datasource:1.11.0")
    implementation("androidx.media3:media3-ui:1.11.0")

    // Local encrypted index
    implementation("androidx.room:room-runtime:2.8.4")
    implementation("androidx.room:room-ktx:2.8.4")

    // Biometric-gated Keystore unlock
    implementation("androidx.biometric:biometric:1.2.0-alpha05")

    // Google sign-in + Drive authorisation. NOTE: request `drive.file` ONLY — it is non-restricted
    // and avoids the annual CASA security assessment. See docs/RESEARCH.md §1.2.
    //
    // `playImplementation`, not `implementation`: the foss variant contains none of this. On a
    // device with no Play services these libraries are dead weight at best, and their presence is
    // exactly what someone auditing the APK would object to.
    "playImplementation"("androidx.credentials:credentials:1.6.0")
    // Required for Credential Manager to reach Play services on Android 13 and below. Without it
    // sign-in simply fails there, and minSdk is 26 — most of the supported range.
    "playImplementation"("androidx.credentials:credentials-play-services-auth:1.6.0")
    "playImplementation"("com.google.android.gms:play-services-auth:21.6.0")
}
