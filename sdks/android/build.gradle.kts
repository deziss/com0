// Com0 Android SDK — top-level Gradle build.
//
// Two artifacts:
//   • com0-core      — pure Kotlin, no Android deps. JVM tests run here.
//   • com0-android   — Android Library (AAR) with FCM helper + lifecycle binding.
//
// Why split: backends consuming the same wire shape (an Android app's
// server companion, a Kotlin script that fires test sends in CI) can
// pull `com0-core` without dragging in the Android Gradle Plugin.

plugins {
    id("com.android.library") version "8.6.0" apply false
    id("org.jetbrains.kotlin.android") version "2.1.0" apply false
    id("org.jetbrains.kotlin.jvm") version "2.1.0" apply false
    id("org.jetbrains.kotlin.plugin.serialization") version "2.1.0" apply false
}

allprojects {
    group = "com.com0"
    version = "0.1.0"
}
