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
    implementation("org.bouncycastle:bcprov-jdk18on:1.87")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20261213")
}

tasks.test {
    // Vectors live outside the module; run from the repo root so the relative lookup resolves.
    workingDir = rootProject.projectDir.parentFile
    // Gradle only knows what it is told about. Without this line a changed vector left the task
    // up to date, or restored from the build cache, and the release gate reported a pass that never ran.
    inputs.dir(rootProject.file("../packages/crypto-core/vectors")).withPathSensitivity(PathSensitivity.RELATIVE)
    testLogging {
        events("passed", "failed", "skipped")
        showStandardStreams = true
    }
}

/**
 * The Kotlin leg of the live three-way interop check: `./gradlew :core-crypto:interop -Pdir=<path>`.
 *
 * Vectors prove each implementation reproduces the reference's output. They cannot prove the reverse
 * — that what one implementation *writes* is readable by the others — because every fixture came
 * from the reference. That gap is not theoretical: name handling diverged across all three
 * implementations and the vectors did not notice, because no fixture carries a name long enough to
 * trigger it.
 *
 * A task rather than a hand-assembled `java -cp`, so `tools/verify.ps1` can run this leg without
 * hunting jars out of the Gradle cache and silently skipping the check when it guesses wrong.
 */
tasks.register<JavaExec>("interop") {
    group = "verification"
    description = "Open a vault another implementation wrote, read it, write into it, re-seal it."
    mainClass.set("dev.obscura.crypto.VectorTestKt")
    classpath = sourceSets["test"].runtimeClasspath
    args("--interop", project.findProperty("dir") as String? ?: "")
    doFirst {
        require((project.findProperty("dir") as String?).isNullOrEmpty().not()) {
            "pass the interop directory: ./gradlew :core-crypto:interop -Pdir=<path>"
        }
    }
}
