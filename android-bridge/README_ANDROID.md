# Intégration YouTube & FFmpeg sur Android (`youtubedl-android`)

Le moteur Rust `opendm-core` (`crates/opendm-core/src/streaming.rs`) délègue automatiquement les appels `probe_stream` et `download_stream` vers `http://127.0.0.1:45679` lorsque l'application tourne sur Android (`target_os = "android"`).

## Étapes après `npx tauri android init`

1. Copier `android-bridge/OpenDmMediaBridge.kt` et `android-bridge/OpenDmBrowserActivity.kt` dans :
   `src-tauri/gen/android/app/src/main/java/org/opendm/app/`

2. Déclarer `OpenDmBrowserActivity` dans `src-tauri/gen/android/app/src/main/AndroidManifest.xml` :
   ```xml
   <activity android:name=".OpenDmBrowserActivity" android:exported="false" />
   ```

3. Ajouter JitPack dans `src-tauri/gen/android/settings.gradle.kts` (ou `build.gradle.kts`) :
   ```kotlin
   maven { url = uri("https://jitpack.io") }
   ```

3. Ajouter les dépendances dans `src-tauri/gen/android/app/build.gradle.kts` :
   ```kotlin
   dependencies {
       implementation("io.github.junkfood02.youtubedl-android:library:0.17.2")
       implementation("io.github.junkfood02.youtubedl-android:ffmpeg:0.17.2")
   }
   ```

4. Dans `MainActivity.kt` (`onCreate`), démarrer le pont local :
   ```kotlin
   OpenDmMediaBridge.start(this)
   ```

5. Compiler l'APK :
   ```bash
   npx tauri android build --apk
   ```
