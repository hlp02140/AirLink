plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.airlink.transfer"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.airlink.transfer"
        minSdk = 26
        targetSdk = 34
        versionCode = 8
        versionName = "1.7.0"
    }

    signingConfigs {
        create("release") {
            val ksFile = file("airlink-release.jks")
            if (ksFile.exists()) {
                storeFile = ksFile
                storePassword = System.getenv("AIRLINK_KS_PASS") ?: "airlink2026"
                keyAlias = "airlink"
                keyPassword = System.getenv("AIRLINK_KS_PASS") ?: "airlink2026"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            val ksFile = file("airlink-release.jks")
            if (ksFile.exists()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.1")
}
