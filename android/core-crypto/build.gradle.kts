/**
 * Pure Kotlin/JVM — deliberately NO Android dependencies.
 *
 * That is what lets the OBSCURA-1 implementation, the vault layer, the manifest parser, and the
 * Drive client all run under plain JUnit on the JVM, in CI, without an emulator or the Android SDK.
 * Anything Android-specific (Keystore, biometrics, MediaStore, Compose) belongs in :app, not here.
 */
plugins {
    id("org.jetbrains.kotlin.jvm")
}

/*
 * Target Java 17 bytecode without requiring a Java 17 *toolchain*.
 *
 * `jvmToolchain(17)` would be the tidier declaration, but it makes the build fail outright on a
 * machine whose only JDK is Android Studio's bundled JBR (currently 25) unless Gradle is allowed to
 * download a second JDK. Compiling with 25 and targeting 17 gets the same class files — Android
 * requires class file version 61 — with no extra download and no toolchain repository.
 */
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

tasks.withType<JavaCompile>().configureEach {
    // `--release` rather than source/target alone: it also checks that no API newer than 17 is
    // referenced, which source/target silently permit and Android then fails on at runtime.
    options.release.set(17)
}

dependencies {
    implementation("org.bouncycastle:bcprov-jdk18on:1.81")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}

tasks.test {
    // Vectors live outside the module; run from the repo root so the relative lookup resolves.
    workingDir = rootProject.projectDir.parentFile
    testLogging {
        events("passed", "failed", "skipped")
        showStandardStreams = true
    }
}
