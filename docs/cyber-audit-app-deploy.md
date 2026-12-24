# Cyber audit, mobile app: deploy

Branch `fix/cyber-audit-apps-v0.1` (this file is part of it). Merge it into master only after the device steps in
`docs/cyber-audit-app-test-cases.md` were run.

## Must know before release
1. **New store version, no OTA.** Native parts changed (permissions, iOS transport security, share intent) and
   `@react-native-firebase` went from 26.1.0 to 26.4.2. `version` is still 1.0.11, the same as the store builds, and
   `runtimeVersion` follows it: an `eas update` from this branch would reach those phones with JavaScript that does
   not match their native code. Raise `version` in `app.config.js` first.
2. **The shop goes first.** Log out on the server, the current-password check and the purchase refusal
   (`sandbox_not_allowed`) live on the shop branch `fix/cyber-audit-2-v0.1`. The app also works with the old shop.
3. **Apple review buys in Sandbox.** If `LIVIO_APPLE_SANDBOX_ACCOUNTS` is set on the shop, it must contain the review
   account, otherwise the reviewer's purchase is refused.

## What changed, per audit control
| Control | Change | Files |
|---|---|---|
| 06.02 no keys or personal data in the app or logs | Unused API token and LAN addresses out of the bundle; store builds print nothing; profile, tracking password, grants and purchase answer never logged | `src/constants/config.ts`, `buildEnv.ts`, `src/utils/silenceConsole.ts`, `index.ts`, `profileServices.ts`, `settingsService.ts`, `liveTrackingService.ts`, `appleverifyservice.ts` |
| 08.02 encryption in transit | Only https in store builds; a missing or unknown `EXPO_PUBLIC_ENV` counts as a store build | `app.config.js`, `src/constants/buildEnv.ts` |
| 06.04 outbound requests and links | Store, register, deletion and map links checked; shared files only from other apps; push `race_id` must be a number | `src/utils/safeUrl.ts`, `deepLink.ts`, `plugins/withGpxShareIntent.js`, `versionService.ts`, `HomeScreen.tsx` |
| 10.03 sessions | A 401 logs out once, says why, cancels the start reminders; a password change and an e-mail change ask the current one; drafts only for their own account | `sessionExpiry.ts`, `unauthorizedGuard.ts`, `AppNavigator.tsx`, `EditProfileScreen.tsx`, `Useeditprofile.ts`, `feedbackDraft.ts`, `personalEventGuards.ts` |
| 05.04 location | GPS is stopped when the engine runs without a session (phone killed Livio right at the finish); tracking-password grants, dropped when they expire, on unfollow, logout and account switch | `gpsService.ts`, `trackingGrantStore.ts`, `followService.ts` |
| 05.01, 05.03 purchases | A purchase the shop refuses is final and shown as such, not retried for ever | `iapPurchaseFlow.ts`, `useMembershipplans.ts`, `MembershipPlansScreen.tsx` |
| 08.03 permissions | Microphone and "draw over other apps" removed; purpose texts in English, Dutch, French | `app.config.js`, `locales/` |
| 08.03 data on the phone | The tracking log (positions) and the last position are deleted once the shop has the log, also one an older version left | `gpsService.ts`, `HomeScreen.tsx` |
| 11.02, 11.03 checks | Every pull request runs the type check, all suites, a scan for committed secrets and `npm audit` (a critical one fails it), and prints the SBOM | `.github/workflows/checks.yml`, `tests/security/secrets.test.js` |
| 11.02 dependencies | `npm audit fix` without major versions: 52 to 25 advisories, 0 critical | `package-lock.json` |

## State per audit control, app only (checked 2026-12-24)
| Control | State | Why |
|---|---|---|
| 06.04 | PASS in code | Every network call has a deadline, links checked |
| 08.02 (in transit) | PASS in code | https only in store builds |
| 05.03 | PASS in code | Purchase confirmed by the shop, refusal final, no double confirmation |
| 06.02 | PARTIAL | No keys or tokens in app or logs; token expiry is a server switch, still off |
| 05.04 | PARTIAL | Private tracking, stop and grants work, the live map asks the password again (`tracking_locked`); not tested on a phone, and the grant switch is off |
| 08.03 | PASS in code | Tracking log and last position deleted once the shop confirms the upload, or when Livio closes a session nobody stopped (24 h); a log that could not be sent stays until it is, or until the next Start |
| 08.04 | PARTIAL | Deletion runs on the website; the end of login and push on the phone was not tested |
| 10.03 | PARTIAL | App part done; the shop must enforce the e-mail check; no Log out button (your choice) |
| 11.02 | PARTIAL | Checks run on every pull request; they block a merge only after you make them required on GitHub; 13 high advisories left |
| 11.03 | PARTIAL | Lock file, actions pinned to a commit, SBOM in the run's log; updates over the air are not signed |
| 11.04 | PARTIAL | Test steps written, not run on a phone |
| 11.01, 11.05, 10.01, 10.02, 12.x | not in the code | GitHub settings, access, penetration test, AI policy: management evidence |

## Build steps (run by you)
0. Once, on GitHub: Settings, Branches, `master`: require a pull request and the status checks `tests` and
   `dependencies`. Without this a red run blocks nothing (controls 11.01, 11.02).
1. Merge, then raise `version` in `app.config.js`.
2. In the Expo dashboard, environment `production`: `EXPO_PUBLIC_ENV` = `production` and an https `EXPO_PUBLIC_API_URL`.
   `EXPO_PUBLIC_API_TOKEN` and `EXPO_PUBLIC_IMAGE_URL` are no longer read and can go. An http or missing API URL gives
   a store build that cannot reach the server.
3. `npm ci`, then `npm run test:all`.
4. Device test on a preview build: `eas build --profile preview --platform all`.
5. Store build: `eas build --profile production --platform all` (build numbers go up by themselves).
6. Submit by hand as usual.

Store notes: "Security and stability improvements." In the Play data-safety form nothing new is collected.

## Server switches (stay off until you decide)
- `LIVIO_TOKEN_EXPIRY`: the app handles an expired login.
- `LIVIO_TRACKING_GRANT`: **do not switch on yet.** A grant lasts 12 hours and the app asks the tracking password only
  when following, and again on the live map when the shop lists the runner in `tracking_locked`. The shop lists only
  runners whose old grant the phone still sends. **Not asked: fans who followed before the switch was on** (they never
  had a grant) **and people on an older app version**; they must unfollow and follow again. Decide the date with the
  client, or let the shop also list followed private runners without a grant.

## Checks after release
| Check | Exact answer |
|---|---|
| `npm run test:security-app` | `SECURITY APP TOTAL: 21 passed, 0 failed` |
| `npm run test:security-secrets` | `SECRETS TOTAL: 0 failed` |
| `npm run test:security-native` | `NATIVE CONFIG TOTAL: 8 tests, 0 failed` |
| `npm run test:security-bundle` | `BUNDLE TOTAL: 0 failed` |
| `adb logcat -s ReactNativeJS` while using the store app | no lines from Livio |
| Android, App info, Permissions | no Microphone |

## Still needed in the shop (not in this branch)
Handed to the shop agent on 2026-12-24, who builds it in the shop's phase 1 branch. Check that it is live, and its
switch, before calling control 10.03 done.

The app now asks and sends `current_password` when the e-mail address changes, but **only the shop can enforce it**.
Until then someone with an unlocked phone and an older app, or a stolen login, can change the e-mail, confirm it in
their own mailbox and use "Forgot password". In `api/edit_profile_api.php`:
1. New address: check `current_password` like for a new password (same `app_current` limit), and answer
   `current_password_incorrect` or `too_many_attempts` in `fields`. Stage nothing then.
2. Exception: the address that is already waiting for confirmation. "Verify now" sends only `email`, no password.
3. App versions up to 1.0.11 do not send the password with an e-mail change. Put the check behind a switch and turn it
   on when those versions are gone (raise `minimum_required_version`); the request carries no app version.
4. At once, without a switch: mail the OLD address when the e-mail changes. Today only the new one gets a mail.

Also in `api/save_tracking_log_api.php`: `display_errors` is on, so a database error goes out as HTTP 200 with an error
page. The app now keeps and resends the log then; switch `display_errors` off there (and check the other API files).

## Runs elsewhere before release
Shop API: its own suites, because of `logout_api`, `edit_profile_api`, `verify_tracking_password_api`,
`get_live_tracking_data_api`, `apple_verify_purchase_api`. livio_web: nothing in this branch changes what it receives.

## Known limits
Decided by you:
- No Log out button in the app, so the server logout is never called by it. A session ends by a password change, an
  account deletion or a 401.
- On Android phones with a broken Keystore the login token falls back to normal app storage.
- Both server switches stay off.

Open, for you to decide:
- No certificate pinning.
- Android backup stays on (existing choice): it holds queued positions and settings, not the login token.
- 25 advisories left; their fixes need major versions (Expo SDK, Firebase, svg, worklets, i18next, fast-xml-parser, sharp).
- Updates over the air are not signed (EAS code signing).
