# Livio app: Expo SDK upgrade plan (Xcode 27 / iOS 27 SDK)

Written 2026-12-17 after Apple's ITMS-90725 warning on 1.0.10 build 40.

## Why

- Apple: from **April 2027** iOS uploads must be built with the **iOS 27 SDK (Xcode 27)**. Build 40 used Xcode 26.0 (EAS image `sdk-54`). Until April, uploads and reviews work as normal.
- We are on **Expo SDK 54 / React Native 0.81.5**. Expo lists SDK 54 as deprecated.
- Building SDK 54 on an Xcode 27 image is not an option. Expo's docs say an app built on Xcode 27 starts on iOS 27 only with the UIKit scene life cycle. That arrives with SDK 57 (`ios.enableSceneSupport` in expo-build-properties). The SDK 58 image (`sdk-58`) is Xcode 27.1.
- Target: **SDK 58**. Check the SDK 57 and 58 release notes for whether scene support is on by default in 58 or still needs `enableSceneSupport`. Not verified yet.

## Timing

- **Work:** January to February 2027, outside race weekends. Store release **early March 2027**, leaving about a month before Apple's deadline.
- **No freeze needed:** the upgrade happens on a branch. 1.0.x keeps getting fixes through `eas update` until the new build is live.

## Steps

Expo recommends upgrading **one SDK at a time**: 54 → 55 → 56 → 57 → 58. At each step:

1. `npx expo install expo@^5X.0.0`, then `npx expo install --fix`, then `npx expo-doctor`.
2. `npx tsc --noEmit` (the only automated check in this repo).
3. Read that SDK's release notes ("Upgrading your app" section) and apply the breaking changes.
4. `ios/` and `android/` are generated (CNG), so nothing to migrate there. Rebuild with `npm run prebuild` or an EAS dev build.

After 58:

- Set `ios.enableSceneSupport` in expo-build-properties if the 58 notes still require it.
- Build a development client on EAS (iOS + Android) and test it (see the test list).
- Bump the version to **1.1.0**. `runtimeVersion` policy `appVersion` gives a new runtime, so OTA updates after the release must target 1.1.0. 1.0.10 phones only get updates published at 1.0.10.

## Native libraries to check at every step (highest risk first)

| Library | Now | Why it matters | What to check |
|---|---|---|---|
| react-native-background-geolocation (Transistor) | ^5.1.1 | All GPS tracking ("Option B" in gpsService.ts) | Supported RN / New Architecture version for SDK 58; license keys unchanged; background + headless still fire |
| @rnmapbox/maps | ^10.3.1 | Live map | Version for the new RN; `RNMAPBOX_MAPS_DOWNLOAD_TOKEN` build still works |
| @react-native-firebase/app + analytics | ^26.1.0 | Analytics; iOS static frameworks + `plugins/withFirebaseDisableSPM.js` | Podfile patch still applies on the new template; `useFrameworks: "static"` still needed |
| expo-iap | ^4.3.4 | Single activation purchase, restore | Purchase + restore on a sandbox account, `apple_get_plans_api` flow |
| plugins/withGpxShareIntent.js | own | Patches MainActivity.kt / MainApplication.kt / AndroidManifest | New Android template may change those files; GPX open/share from Files + WhatsApp |
| expo-notifications | ~0.32 | Race reminders, wake push | Token registration (oc_follower_app), receive in background |
| expo-updates | ~29 | OTA updates | New runtime 1.1.0 receives a test update on the preview channel |
| react-native-reanimated / worklets, screens, gesture-handler | 4.1 / 0.5 | UI | Follow `npx expo install --fix` versions |
| expo-location, expo-task-manager, expo-background-task | 19 / 14 / 1 | Permissions; orphaned-task cleanup in gpsService | Permission prompts (When in use → Always) on iOS 26/27 + Android 15/16 |

## Test list before release (real phones, not only simulator)

1. Participant: register for a test event, start tracking, phone locked 30+ min, positions arrive (preview server), finish detection, auto-stop.
2. Offline: airplane mode during tracking, queue fills, drains when back online.
3. iOS force-quit during tracking: relaunch restores state (known iOS limit, must behave as today).
4. Follower: live map, results, runner page, checkpoints, favourites, push on checkpoint.
5. GPX: open a .gpx from Files / share from WhatsApp, create personal event.
6. Login, device move with OTP, logout, account delete link.
7. Plans: single activation purchase (sandbox), restore purchases.
8. Language switch EN/NL/FR, all screens.
9. iOS 27 device: app starts (scene life cycle), status bar, safe areas, keyboard.
10. OTA: publish a test update to the preview channel for runtime 1.1.0, confirm it applies.

## Release

- `eas build --profile production --platform all`. iOS auto-submit. Android AAB uploaded by hand (no service-account key locally).
- Keep 1.0.10 OTA fixes possible until most users have updated (check EAS Update insights for embedded vs OTA users per runtime).
- Store screenshots stay valid if the UI does not change.

## Effort estimate

- Upgrade + fixes: about 3 to 5 working days (mostly native-library compatibility).
- Testing on real phones + one test race: about 3 to 4 days.
- Store review buffer: 1 week.
