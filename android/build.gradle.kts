// Root build file. Plugin versions are declared here and applied per module.
//
// Version choices are constrained from both ends and are not free to bump casually:
//   - The only JDK on this machine is Android Studio's bundled JBR, which is **JDK 25**.
//   - AGP 9.3.0 requires Gradle 9.5+; Gradle 9.7 is the first line that runs on JDK 25.
//   - Kotlin 2.2.20 is the newest release AGP 9.3 accepts without a compatibility warning.
// The earlier pin (AGP 8.7.3 / Gradle 8.x / Kotlin 2.0.21) was written before anything could be
// compiled here; it cannot run on JDK 25 at all.
plugins {
    id("com.android.application") version "9.3.0" apply false
    // `org.jetbrains.kotlin.android` is deliberately absent — AGP 9.0+ brings Kotlin itself and
    // rejects the plugin if applied. `kotlin.jvm` is still needed for the pure-JVM :core-crypto.
    id("org.jetbrains.kotlin.jvm") version "2.2.20" apply false
    // Since Kotlin 2.0 the Compose compiler ships with Kotlin itself, applied as a plugin, rather
    // than being pinned separately via composeOptions.kotlinCompilerExtensionVersion.
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.20" apply false
}
