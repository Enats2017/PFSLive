# Cyber audit, mobile app: deploy

Branch `fix/cyber-audit-apps-v0.1` (this file is part of it). Merge it into master only after the device steps in
`docs/cyber-audit-app-test-cases.md` were run.

## Must know before release
1. **New store version, no OTA.** Native parts changed (permissions, iOS transport security, share intent) and
   `@react-native-firebase` went from 26.1.0 to 26.4.2. `version` is still 1.0.11, the same as the store builds, and
   `runtimeVersion` follows it: an `eas update` from this branch would reach those phones with JavaScript that does
   not match their native code. Raise `version` in `app.config.js` first.
2. **The shop goes first**, with its three switches off. Everything the app needs is on the shop branch
   `fix/cyber-audit-2-v0.1` from commit bc66ac95e (both shop audit branches merged; pushed on
   2026-12-24). The app also works with the old shop.
3. **Apple review buys in Sandbox.** If `LIVIO_APPLE_SANDBOX_ACCOUNTS` is set on the shop, it must contain the review
   account, otherwise the reviewer's purchase is refused.

## What changed, per audit control
| Control | Change | Files |
|---|---|---|
| 06.02 no keys or personal data in the app or logs | Unused API token and LAN addresses out of the bundle; store builds print nothing; profile, tracking password, grants and purchase answer never logged | `src/constants/config.ts`, `buildEnv.ts`, `src/utils/silenceConsole.ts`, `index.ts`, `profileServices.ts`, `settingsService.ts`, `liveTrackingService.ts`, `appleverifyservice.ts` |
| 08.02 encryption in transit | Only https in store builds; a missing or unknown `EXPO_PUBLIC_ENV` counts as a store build | `app.config.js`, `src/constants/buildEnv.ts` |
| 06.04 outbound requests and links | Store, register, deletion and map links checked; shared files only from other apps; push `race_id` must be a number | `src/utils/safeUrl.ts`, `deepLink.ts`, `plugins/withGpxShareIntent.js`, `versionService.ts`, `HomeScreen.tsx` |
| 10.03 sessions | A 401 logs out once, says why, cancels the start reminders; a password change and an e-mail change ask the current one; drafts only for their own account | `sessionExpiry.ts`, `unauthorizedGuard.ts`, `AppNavigator.tsx`, `EditProfileScreen.tsx`, `Useeditprofile.ts`, `feedbackDraft.ts`, `personalEventGuards.ts` |
| 05.04 location | GPS is stopped when the engine runs without a session (phone killed Livio right at the finish); tracking-password grants: an expired one opens nothing and is deleted 30 days after its end (the shop needs it to say "ask again"); dropped at once on unfollow, logout and account switch | `gpsService.ts`, `trackingGrantStore.ts`, `followService.ts` |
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
| 11.02 | PARTIAL | Checks run on every pull request; they block a merge only after you make them required on GitHub; 13 high advisories left, none of that code is in the app (see Package warnings) |
| 11.03 | PARTIAL | Lock file, actions pinned to a commit, SBOM in the run's log; signed updates are prepared, off until you add the certificate (see Signed updates) |
| 11.04 | PARTIAL | Test steps written, not run on a phone |
| 11.01, 11.05, 10.01, 10.02, 12.x | not in the code | GitHub settings, access, penetration test, AI policy: management evidence |

## Build steps (run by you)
0. On the branch: raise `version` in `app.config.js`. Want signed updates in this release? Do "Signed updates" below
   first, on the branch too: adding them later needs another version and store build.
1. Open the pull request, let its checks run, then make them required (see "Required checks on GitHub"; without this a
   red run blocks nothing, controls 11.01 and 11.02). Merge after the device test of step 4.
2. In the Expo dashboard, environment `production`: `EXPO_PUBLIC_ENV` = `production` and an https `EXPO_PUBLIC_API_URL`.
   This version no longer reads `EXPO_PUBLIC_API_TOKEN` and `EXPO_PUBLIC_IMAGE_URL`; the code of 1.0.11 and older still
   does, so remove them only when those versions need no more updates over the air. An http or missing API URL gives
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
  runners whose old grant the phone still sends. A fan who followed before the switch was on is asked too: the app
  reads `password_protected` from the event's follow list (one call per 5 minutes, only with the switch on).
  **Not asked:** such a fan in a custom event (that list covers partner events only) and people on an older app
  version; they must unfollow and follow again. Decide the date with the client.
  Never replace the shop's `LIVIO_TRACKING_GRANT_SECRET` unless a leak forces it (the shop does not accept the old one,
  on purpose): the app is not told, so fans then see no position and are not asked, for up to 30 days, unless they
  unfollow and follow the runner again.

## Checks after release
| Check | Exact answer |
|---|---|
| `npm run test:security-app` | `SECURITY APP TOTAL: 24 passed, 0 failed` |
| `npm run test:security-secrets` | `SECRETS TOTAL: 0 failed` |
| `npm run test:security-native` | `NATIVE CONFIG TOTAL: 12 tests, 0 failed` |
| `npm run test:security-bundle` | `BUNDLE TOTAL: 0 failed` |
| `adb logcat -s ReactNativeJS` while using the store app | no lines from Livio |
| Android, App info, Permissions | no Microphone |

## Shop part of the e-mail change (10.03)
Built by the shop agent on `fix/cyber-audit-2-v0.1` (bc66ac95e), not live yet: `edit_profile_api.php` checks
`current_password` for a new address, and the old address gets a warning mail. Only "Verify now" needs none: it sends
back exactly the waiting address, until 24 hours after its code expired. A password that is sent is always checked.
Until it is live **and** `LIVIO_EMAIL_CHANGE_PASSWORD` is on, a stolen login or an older app can still change the
address without the password. App versions up to 1.0.11 never send it: turn the switch on when those are gone (raise
`minimum_required_version`). Only then is control 10.03 done.

## Runs elsewhere before release
Shop API: its own suites, because of `logout_api`, `edit_profile_api`, `verify_tracking_password_api`,
`get_live_tracking_data_api`, `apple_verify_purchase_api`. livio_web: nothing in this branch changes what it receives.

## Package warnings (11.02)
Checked on 2026-12-24: the 13 high advisories compared with the modules inside the Android and iOS production bundles.
**None of the vulnerable code is in the app.**

| Package | Where it is | In the app |
|---|---|---|
| `sharp`, `tar`, `postcss`, `image-size`, `ws` | tools on the build computer (icons, Expo CLI, Metro, devtools) | no |
| `firebase`, `@firebase/firestore`, `@firebase/firestore-compat`, `@grpc/grpc-js` | installed with React Native Firebase, never imported | no |
| `@react-native-firebase/app`, `/analytics` | in the app; listed only because they install `firebase` | not the vulnerable part |
| `css-select`, `domutils` | installed with `react-native-svg`, for a part the app does not use | no |

Of the 12 moderate ones, two have the vulnerable package itself in the app, in a part it does not use: `fast-xml-parser`
(the app never calls its validator and sets no stop nodes) and `i18next` (the app only loads its own built-in texts).
npm offers no safe fix for most of these: it proposes going BACK to Expo 52, Firebase 20 or svg 10. Do not run
`npm audit fix --force`. They go away with the next Expo SDK upgrade, a separate project with its own phone tests.

## Signed updates (11.03, steps for you)
The code is ready and does nothing until `certs/certificate.pem` exists. Expo offers this only on its **Production and
Enterprise plans**: check yours first at expo.dev, Billing. Without such a plan do not add the certificate.
1. In the project folder, with a key folder OUTSIDE the project:
   `npx expo-updates codesigning:generate --key-output-directory D:/livio-update-keys --certificate-output-directory certs --certificate-validity-duration-years 10 --certificate-common-name "Livio"`
   Check that `private-key.pem` is in `D:/livio-update-keys` and not somewhere in the project.
2. Put `private-key.pem` in a password manager and one offline backup. Never in git, chat, e-mail or the Expo dashboard.
   If it is lost, phones with this build accept no more updates; only a new store version helps.
3. Commit only `certs/certificate.pem` (public). `npm run test:security-secrets` fails if anything else is in it.
4. Raise `version` in `app.config.js`. In the Expo dashboard `EXPO_PUBLIC_ENV` must be `preview` in environment
   `preview` and `production` in environment `production`: `eas update` reads it there, not from `eas.json`.
5. **Try it before any store build**, on the preview channel only. Make a preview build, then:
   a. `eas update --channel preview --environment preview` WITHOUT the key must stop with an error about the private
      key. If it publishes, signing is not on: stop here and ask.
   b. The same with `--private-key-path D:/livio-update-keys/private-key.pem` must publish and arrive on
      an iPhone and an Android phone.
   If a or b goes differently, remove the certificate again and stop: a store version with a certificate that does not
   work can never be fixed over the air.
6. Only then make the store build. From then on every update to that version needs
   `--channel production --environment production` and the same `--private-key-path`. Check each time that it arrives
   on a phone: an unsigned update is refused without any message. For a fix to an OLDER, unsigned
   store version, publish from that version's own code, without the certificate.

Development builds stay unsigned, so `npm start` never needs the key.

## Required checks on GitHub (11.01, 11.02, steps for you)
1. Open a pull request from `fix/cyber-audit-apps-v0.1` to `master` and wait until `tests` and `dependencies` are done.
2. Settings, Branches, Add branch protection rule, name `master`.
3. Turn on "Require a pull request before merging" and "Require status checks to pass before merging"; search and add
   `tests` and `dependencies` (they can be found only after their first run). **Require approvals: off**, unless a
   second person with write access reviews: nobody can approve their own pull request, so you could not merge any more.
   Turn on "Do not allow bypassing". Pushing straight to `master` then no longer works, also not for you.
4. Leave force pushes and deletions off, and save. On a private repository GitHub may ask for a paid plan.

## Known limits
Decided by you:
- No Log out button in the app, so the server logout is never called by it. A session ends by a password change, an
  account deletion or a 401.
- On Android phones with a broken Keystore the login token falls back to normal app storage.
- Both server switches stay off.

Open, for you to decide:
- No certificate pinning.
- Android backup stays on (existing choice): it holds queued positions and settings, not the login token.
- 25 package advisories (see Package warnings).
- Signed updates: needs an Expo Production or Enterprise plan and your key (see Signed updates).
