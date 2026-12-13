# EdgeChat Capacitor Android

The EdgeChat Android app bundles the Web UI and uses the application ID `com.aozorae.edgechat.web`.

Enter your EdgeChat HTTPS server URL on the first sign-in screen. Vue handles chat, WebRTC negotiation and camera switching. Kotlin handles runtime permissions, the system file picker, active calls and notifications. Updating the server leaves the bundled UI unchanged until you install a new APK.

Enable message and call notifications in Settings for a persistent connection to your EdgeChat server. For optional encrypted private message and call alerts after process eviction, configure Web Push on the server, install ntfy, enable UnifiedPush with its default server `ntfy.sh` and opt in from EdgeChat settings. Force stops and battery restrictions can prevent delivery.

## Build

Install JDK 21 and Android SDK 36 first.

```bash
npm ci
npm run build:capacitor
```

The Debug APK is written to `capacitor/android/app/build/outputs/apk/debug/app-debug.apk`.

## Release

Push an `android-v*` tag or run the GitHub `Android Release` workflow. It restores the signing keystore from the four `ANDROID_KEYSTORE_*` Repository Secrets, then publishes a signed APK, AAB, and `SHA256SUMS.txt`.
