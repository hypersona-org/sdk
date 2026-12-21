plugins {
    alias(libs.plugins.android.application)
}

/** A small to-do app that shows the client library at work. It is not published. */
android {
    namespace = "org.hypersona.sample"
    compileSdk = 37

    defaultConfig {
        applicationId = "org.hypersona.sample"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "1.0"
        // The app's own scheme, which the server gives an app it hosts: org.hypersona.app.{namespace}.{app}.
        manifestPlaceholders["redirectScheme"] = "org.hypersona.app.example.todos"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }
}

dependencies {
    implementation(project(":client"))
    implementation(libs.coroutines.android)
}
