// Root build file. Plugin versions are declared here and applied per module.
//
// These move together, and are not free to bump one at a time:
//   - The JDK on the development machine is Android Studio's bundled JBR, which is **JDK 25**. Gradle
//     has run on it since 9.7.
//   - The Android Gradle plugin sets a minimum Gradle version. Check its release notes first.
//   - The Compose compiler ships with Kotlin, so both Kotlin plugins carry the same version.
//   - AndroidX sets the minimum compileSdk (see app/build.gradle.kts).
// Last checked together on 2026-12-23: Gradle 9.9.4, plugin 9.5.3, Kotlin 2.5.0, JDK 25.
plugins {
    id("com.android.application") version "9.5.3" apply false
    // `org.jetbrains.kotlin.android` is deliberately absent: since version 9 the Android plugin brings
    // Kotlin itself and rejects that one. `kotlin.jvm` is still needed for the pure-JVM :core-crypto.
    id("org.jetbrains.kotlin.jvm") version "2.5.0" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.5.0" apply false
}
