# R8 rules for the release build.
#
# The guiding worry here is specific: R8 failures in a crypto app are not "the app crashes on
# launch". They are "one code path that is only reached by reflection gets stripped, and the vault
# stops opening on the release build only" — after shipping, on someone else's photos. So the rules
# below are deliberately conservative in the crypto layer and leave the rest to R8.

# ── BouncyCastle ─────────────────────────────────────────────────────────────
# The Kotlin implementation calls GCMSIVBlockCipher, Argon2BytesGenerator, and HKDFBytesGenerator
# directly, so those survive on their own. BC also resolves algorithm implementations by name
# through its JCE provider layer, which R8 cannot see. Keeping the library whole costs some APK
# size; getting it wrong costs the ability to decrypt.
-keep class org.bouncycastle.** { *; }
-dontwarn org.bouncycastle.**
# BC references JDK APIs that do not exist on Android. They are never reached at runtime.
-dontwarn javax.naming.**
-dontwarn java.lang.management.**

# ── Obscura crypto core ──────────────────────────────────────────────────────
# Keep names in the format layer. Not for correctness — nothing here is reflective — but so a
# release-build stack trace from a user is legible enough to act on.
-keepnames class dev.obscura.crypto.** { *; }

# ── WorkManager ──────────────────────────────────────────────────────────────
# Workers are constructed reflectively from a class name persisted in WorkManager's database. A
# renamed class means every already-scheduled backup fails to instantiate after an app update —
# silently, in the background, which is the worst place for it.
-keep class * extends androidx.work.ListenableWorker { public <init>(...); }
-keep class dev.obscura.app.sync.BackupWorker { *; }

# ── Media3 ───────────────────────────────────────────────────────────────────
# DataSource.Factory implementations are instantiated by name in some ExoPlayer paths.
-keep class dev.obscura.app.media.EncryptedDataSource$Factory { *; }

# ── Kotlin ───────────────────────────────────────────────────────────────────
-keepattributes *Annotation*, Signature, InnerClasses, EnclosingMethod

# Line numbers in release crash reports, without leaking original file names.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
