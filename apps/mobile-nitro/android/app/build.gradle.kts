plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

// CI writes the Firebase config for published builds; without it, push stays off.
if (file("google-services.json").exists()) {
  apply(plugin = "com.google.gms.google-services")
}

android {
  // Keep Kotlin package namespace stable for upstream merges; isolate installed package via applicationId.
  namespace = "com.t3tools.nitrotrial"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "com.oldpan.pavranext.nitro"
    minSdk = 26
    targetSdk = 36
    versionCode = providers.gradleProperty("nitroVersionCode").orNull?.toInt() ?: 1
    versionName = providers.gradleProperty("nitroVersionName").orNull ?: "1.0"
  }
  sourceSets["main"].jniLibs.srcDir("../../../mobile/modules/t3-terminal/android/src/main/jniLibs")
  val releaseKeystoreFile = System.getenv("PAVRA_ANDROID_KEYSTORE_FILE")?.takeIf { it.isNotBlank() }
  val releaseKeystorePassword = System.getenv("PAVRA_ANDROID_KEYSTORE_PASSWORD").orEmpty()
  val releaseKeyAlias = System.getenv("PAVRA_ANDROID_KEY_ALIAS").orEmpty()
  val releaseKeyPassword = System.getenv("PAVRA_ANDROID_KEY_PASSWORD").orEmpty()
  signingConfigs {
    getByName("debug") {
      storeFile = file("debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
    }
    if (releaseKeystoreFile != null) {
      create("release") {
        storeFile = file(releaseKeystoreFile)
        storePassword = releaseKeystorePassword
        keyAlias = releaseKeyAlias
        keyPassword = releaseKeyPassword
      }
    }
  }
  buildTypes {
    getByName("debug") {
      applicationIdSuffix = ".dev"
      manifestPlaceholders["appUrlScheme"] = "pavra-next-nitro-dev"
      signingConfig = signingConfigs.getByName("debug")
    }
    getByName("release") {
      manifestPlaceholders["appUrlScheme"] = "pavra-next-nitro"
      signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}
