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

## Huawei Push Kit

When a registered installation handles a group message, private message or invitation on its native WebSocket it acknowledges that specific event. The Worker waits up to 1.4 seconds for this receipt if the inbox still has a native connection. It sends via Push Kit if there is no receipt or the connection has disappeared. Other devices still get their own notifications. Late receipts may cause a duplicate. Huawei can limit delivery until it approves the relevant message category.

This fork also builds a signed `edgechat-huawei` artifact on trusted pushes to master. Unzip it and install `edgechat-huawei.apk` on a phone that supports Android APKs and HMS Core. The Huawei package `com.fenghengzhi.edgechat` is independent of the standard APK. Sign in again, allow notifications, then enable Huawei Push under message and call settings. No ntfy installation is needed. Switching providers replaces the previous offline subscription for that login.

The Worker uses Huawei notification messages so the system can show an alert when the app process is gone. Huawei receives the device push token, the notification type, routing identifiers and a flag for mentions or replies. Previews are off by default. Private previews share the sender's name and a short preview with Huawei. Group previews have their own switch and also share the group name. Enabling private previews does not enable group previews. Tapping a message opens its conversation. Tapping a call opens the app for verification and manual pickup. Force stops, disabled notifications and vendor limits can prevent delivery.

### Group notifications

Install the updated Huawei APK and open it while connected so it can sync preferences. Earlier APKs continue to receive private messages and calls only through Push Kit. Use the bell, @ or muted bell in each group header to choose a mode for this account on this device.

| Mode | Alerts |
| --- | --- |
| All messages (default) | New messages from other members and connected bridges |
| Mentions and replies only | A verified mention of you or a direct reply to your message, including both together as one alert |
| Mute | No alerts, including mentions and replies |

Groups muted in earlier versions keep the mentions and replies setting. Unread counts still update in every mode. The Worker checks group membership and the encrypted device preferences before sending. If sync fails, the previous server preferences may still apply until reconnection or a successful retry in notification settings. More than 1,024 non-default group settings disables offline group delivery for that installation to avoid dropping mute rules. Web Push and ntfy continue to deliver offline private messages and calls only.

For another deployment, register your own package and SHA-256 **signing certificate** fingerprint in the Huawei Android console and enable Push Kit. Use your own package ID, public APP ID and certificate digest in Gradle and the Android workflow. Set `HUAWEI_APP_ID` to the public numeric identifier for the build. Without it the standard build excludes Huawei SDK dependencies. Keep the two signing secrets `HUAWEI_KEYSTORE_BASE64` and `HUAWEI_KEYSTORE_PASSWORD` in GitHub Actions. The workflow signs with a PKCS#12 key named `edgechat` after Gradle has finished.

On the Worker configure `HUAWEI_APP_ID` and the encrypted secret `HUAWEI_CLIENT_SECRET`. Set `HUAWEI_CLIENT_ID` only if the OAuth client ID differs from the APP ID. Never bundle the OAuth secret with the APK. Only list approved communication categories in `HUAWEI_PUSH_CATEGORIES` (for example `IM,VOIP`). Without approval, leave this unset. For delivery tests send a private message and place audio and video calls from another account while the device is connected and Android has reclaimed the app process. Check that tapping an expired or cancelled invitation cannot start a call.

## Release

Push an `android-v*` tag or run the GitHub `Android Release` workflow. It restores the signing keystore from the four `ANDROID_KEYSTORE_*` Repository Secrets, then publishes a signed APK, AAB, and `SHA256SUMS.txt`.
