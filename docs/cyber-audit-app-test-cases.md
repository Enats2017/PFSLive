# Cyber audit, mobile app: test cases

**NOT YET TESTED END TO END. Not ready to hand over.** After every step below was run, replace this block with:
`Tested by us end to end on <date>, fix/cyber-audit-apps-v0.1 <commit>`.

Done so far (2026-12-24):
- Command line, commit 0b147aa also in a clean copy installed from the lock file, and again after the last fix: type check and all 32 test
  suites pass, see `docs/cyber-audit-app-deploy.md`.
- iOS cloud simulator, commit d26ea22, existing development build 1.0.10 with this branch's JavaScript and a mock server: the app
  starts; Home and Login (logged out, English) show correctly.
- Second iOS simulator run, commit ac55832, same build and mock server, English: 5 wrong passwords, then the "too many
  wrong passwords, wait 15 minutes" message; login with the right one (after resetting the mock, the 15 minutes were
  not waited for); Account opens; saving without changes works; new e-mail without the current password: field under
  the e-mail, message visible without scrolling, nothing sent. Not reached: wrong current password, revoked login.

## Before you start
- Preview build of this branch on one iPhone and one Android phone, connected to a test shop that runs
  `fix/cyber-audit-2-v0.1` at bc66ac95e or later. Never the live shop.
- The test shop is `larssie_cyber2` on the development PC. A phone can not open `localhost`: build with
  `EXPO_PUBLIC_API_URL` = `http://192.168.1.209/larssie_cyber2/api` (no slash at the end), phone and PC on the same
  Wi-Fi. The router gives the PC that address: if it changes, the build no longer reaches the shop. Development and
  preview builds allow http, a store build does not.
- **Partner event 990957** (10 km; run the shop agent's `move_test_events_today.php` on every test day): private
  runner 990131 (bib 101), public runner 990132 (bib 102). Log in as 990131 on one phone (this is account A) and as
  990132 on the other (the fan). Custom event 100149 has private runner 990123 and public runner 990124.
- **Step 24b needs the partner event** (the app does not ask in a custom event, known limit) and starts with
  `LIVIO_TRACKING_GRANT` off, so do it before step 24.
- That shop sends no e-mail. For the steps with an e-mail code use a made-up address ending in `@example.invalid` and
  read the code on the PC with the shop agent's `show_email_code.php 990131`. The warning mail to the old address can
  not be seen there; the shop's own suites cover it.
- Step 19 can not be done there: the app opens only https pages. **Never send the deletion form of the live site.**
- A grant lives 2 minutes on that test shop (12 hours by default), so in steps 24 and 24b the sheet comes back about
  2 minutes after a right password. That is correct there.
- Step 19 needs an account that may be deleted, on a test shop with https. Do not use your own account.

| # | Do | Expect | Tested |
|---|---|---|---|
| 1 | Login: account A, wrong password, 5 times | "invalid" message each time | iOS simulator with mock server: as expected. Phone and test shop: not tested |
| 2 | Try a 6th time | Message that there were too many attempts | iOS simulator with mock server: as expected. Phone and test shop: not tested |
| 3 | After 15 minutes, log in with the right password | Home of account A | not tested |
| 4 | Profile, Edit profile: new password, wrong current password | Error under the current password; still logged in | not tested |
| 5 | Same with the right current password | Saved; still logged in | not tested |
| 5a | Same screen: type another e-mail address, leave the current password empty, Save | The current password field stands under the e-mail and shows an error, and a message appears without scrolling; no popup, no code sent | iOS simulator with mock server: as expected. Phone and test shop: not tested |
| 5c | iPhone with a saved Livio login: change the e-mail, let the phone fill in the current password | The new e-mail address stays as typed | not tested |
| 5b | Fill in the right current password, Save, confirm | Code screen; the address changes only after the code | not tested |
| 5d | With an address waiting for confirmation: type another first name and a new password, tap Cancel on the notice | Notice gone, "cancelled" message; the typed name is still in the form and not saved | not tested |
| 6 | Revoke the login of A on the test shop, then open Profile, Edit profile | One Login screen, message "Session expired" | not tested |
| 7 | Contact form as A: type a message, revoke the login, Send, log in as A, open the form | The message is still there | not tested |
| 8 | Same, but log in as B | Empty form | command line only: `npm run test:security-app`. A phone is tied to one account, so B cannot log in on A's phone |
| 9 | Personal event with a GPX as A: revoke the login, Save, log in as A | The form comes back with its file | not tested |
| 10 | Same, but log in as B | Home, no form of A | command line only: `npm run test:personal-events`, same reason |
| 11 | Follow and unfollow a runner; follow one with a tracking password, wrong then right | Wrong refused, right accepted; still logged in | not tested |
| 12 | Start tracking, screen off 5 minutes, Stop | Positions arrive; after Stop no location icon and no tracking notification | not tested |
| 13 | Revoke the login during tracking | Tracking goes on, Livio asks to log in; after that the waiting positions are sent | not tested |
| 14 | Android: finish a race with Livio swiped away, then open Livio | No tracking notification left | not tested |
| 15 | Send a push for a followed runner, tap it | Opens that runner's result | not tested |
| 16 | Share a .gpx from WhatsApp or Files to Livio (both phones) | Personal event form with the file | not tested |
| 17 | Take a profile photo with the camera | Photo is saved; no microphone question | not tested |
| 18 | Phone in Dutch, then French, fresh install: allow location | The question is in that language (iPhone) | not tested |
| 19 | Settings, delete account, with the throwaway account | Website opens; after deletion the next action in the app leads to Login; no push arrives any more (the shop's part, not checked in code by us) | not tested |
| 20 | Membership purchase with a sandbox account that is not allowed | "Could not verify" message, no membership, no endless retry | not tested, sandbox only |
| 21 | Test build: track 5 minutes, Stop with network, close and open Livio; on the shop look at the tracking log of that runner | The log is on the shop once, complete, with "Tracking stopped" at the end | not tested |
| 22 | Same, but Stop in flight mode; then network on and open Livio | The log arrives on the shop after opening Livio | not tested |
| 23 | Event with an external registration link that has several parameters: tap Register | The organiser's page opens with the right event, no `amp;` in the address | not tested |
| 24 | Test shop with `LIVIO_TRACKING_GRANT` on: follow a private runner who is tracking, open the map; let the runner change the tracking password; wait for the next refresh | A sheet names the runner and asks the password; wrong: message; right: the runner is on the map again; closed: not asked again until the map is reopened | not tested |
| 24b | Same switch: in a partner event, follow a private runner BEFORE it is turned on, turn it on, let the runner start, open the map | The sheet asks that runner's password; with the switch off no sheet ever appears | not tested |
| 25 | E-mail change whose code expired more than 24 hours ago (set the time back on the test shop with the shop agent's `age_email_change.php`): "Resend" on the code screen | "This code can no longer be used", with what to do; not "register again" | not tested |
| 26 | Same, `LIVIO_EMAIL_CHANGE_PASSWORD` on: "Verify now" on the Account page | The new address is in the form with the current-password field and a message | not tested |

There is no Log out step: the app has no Log out button.
