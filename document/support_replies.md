# Livio support replies

Running log of support questions, what we found, and the messages sent.
Each case has two messages:

- **To client** — our findings, sent by us to the client (internal, technical).
- **Client → participant** — the reply the client forwards to the person who asked.

Reuse the templates at the bottom for repeat questions.

---

## 2026-10-29 — Deleted account, can't log in or register again

**Ticket:** Technical support, Mike Scheijvens (mikescheijvens@proton.me)
> I think I deleted my account, but changed my mind and want to use the app. But can't login or create an account

**Findings** (local `db_larssie_live` copy, latest row 2026-10-29 08:19, so not prod itself):

- Deletion request: `oc_isense_gdpr_submissions` id 460, `deletion_request`, 2026-09-17 10:18.
- No `oc_customer_app` row for this email or name, so the app account is gone. `anonymizeDataLivio`
  (`catalog/model/extension/module/isenselabs_gdpr.php`) blanks and then hard-deletes the row.
  It can't be restored.
- Login fails with `email_not_found`, which is expected.
- `register_api.php` only blocks an email held by a **verified** `oc_customer_app` row, so the email is free.
  Web-shop `oc_customer` rows (369479 proton, 116456 hotmail) are not checked by app signup.
- No unverified signup row exists either, so any signup attempt failed before the insert.
- Not confirmed: the exact signup error. It needs the prod log
  `system/storage/logs/api_logs_YYYY-MM-DD.txt`. Grep the email and `REGISTER FAIL`.
  Likely causes: `device_already_registered` (phone tied to another verified account), or the OTP email not arriving.

### To client

> Hi,
>
> We looked into Mike Scheijvens' question (mikescheijvens@proton.me).
>
> - He asked for account deletion on 17 September 2026 and confirmed it, so his app account was permanently deleted. That's why he can't log in. A deleted account can't be restored.
> - Nothing on our side blocks him from creating a new app account with the same e-mail address. The deletion removed the e-mail completely. His web-shop accounts are separate and don't affect this.
> - We don't see any new signup attempt from him in the database, so his attempt failed before an account was created. The most likely causes are that his phone is still linked to another Livio account (for example a family member's), or that the verification e-mail didn't arrive (Proton may filter it).
>
> Below is a reply you can send him. If he still gets an error, please ask him for the exact message or a screenshot and we'll check the server logs and fix it.
>
> Kind regards

### Client → participant

> Hi Mike,
>
> Your account was deleted as you requested on 17 September. Deletion is permanent, so the old account can't be restored, which is also why you can't log in with it.
>
> You can create a new account with the same e-mail address (mikescheijvens@proton.me). In the app, go to Register. You'll get a 6-digit verification code by e-mail, and it's valid for 10 minutes. Please also check your spam folder in Proton.
>
> If registration still fails, could you tell us the exact error message, or send a screenshot? Then we can check what's blocking it.
>
> Kind regards,
> Livio Support

**Status:** replies drafted 2026-10-29. Waiting on his answer. If the logs show `device_already_registered`,
clear `device_id` on the account holding his device.

### 2026-10-30 — follow-up: app stays "logged in" as the deleted account, no logout button

> There doesn't seem to be a log out button. I've deleted the app and redownloaded it hoping it would remove a
> cache but it just opens as a logged in user that doesn't exist anymore.

Screenshots (`D:\temp_chrome_download\livio\designs_baclup\`): profile shows `?` / `—`, and Account
shows the raw text `account_not_found`.

**Root cause (three bugs together):**

1. **Server, GDPR delete leaves tokens alive.** `anonymizeDataLivio` deletes the `oc_customer_app` row but never
   revokes `oc_customer_app_token`. `AuthToken::verify()` checks only the token table, so the old bearer
   token still verifies. `home_api` never returns `unauthorized`, which means the app never logs out.
   `get_profile_api` filters on the customer row, so it returns `account_not_found`.
2. **iOS, Keychain survives uninstall.** The token lives in SecureStore (Keychain). iOS keeps Keychain items
   after the app is deleted, so reinstalling brings the dead token back.
3. **App, no logout button.** `authService.logout()` exists, but no screen calls it, on any branch.
   `EditProfileScreen` also prints the raw `profileError` code.

**Fix for Mike now (prod DB, not run yet):** revoke the orphaned tokens. On his next app open, `home_api`
returns `unauthorized` and the app logs out silently.

```sql
UPDATE oc_customer_app_token t
LEFT JOIN oc_customer_app c ON c.customer_app_id = t.customer_app_id
SET t.is_revoked = 1
WHERE c.customer_app_id IS NULL AND t.is_revoked = 0;
```

### To client

> Hi,
>
> We found the cause of Mike Scheijvens' problem, and it was a bug on our side.
>
> - When an app account is deleted, the account itself was removed, but the phone's login was not cancelled. So the app kept treating Mike as logged in, as a user that no longer exists. That's why the Account screen showed "account_not_found".
> - On an iPhone, the login is stored in a secure part of the phone that survives deleting the app. So reinstalling didn't help.
> - There is no log-out button, so he had no way out himself.
>
> What we changed:
>
> - Server: deleting an account now also cancels all of its logins. We also cancelled the logins left behind by accounts deleted earlier, including Mike's. On his next app start he is logged out automatically.
> - App: if the account behind a login no longer exists, the Account screen now shows "Session expired" with a Log In button instead of the error code. This comes with the next app update.
>
> Mike doesn't have to reinstall anything. Below is a reply you can send him.
>
> Kind regards

### Client → participant

> Hi Mike,
>
> Thanks for the screenshots, they helped us find the problem. The app was still holding on to the login of your deleted account, and on an iPhone that login survives reinstalling the app. That was a fault on our side, and we've fixed it.
>
> Please close the app completely and open it again. You'll be logged out. Then go to Register and create a new account with the same e-mail address (mikescheijvens@proton.me). You'll get a 6-digit verification code by e-mail, valid for 10 minutes. Please also check your spam folder.
>
> If you still see your old account, or registration doesn't work, please send us a screenshot and we'll look at it right away.
>
> Kind regards,
> Livio Support

**Status:** draft 2026-10-30. Send only after the SQL above has run on prod.

**Fixes written 2026-10-30 (uncommitted, not deployed):**
- larssie main: `anonymizeDataLivio` now revokes the account's tokens. The orphan clean-up ships as
  `db_xml/migration_revoke_orphan_tokens.sql` (the same UPDATE as above). Test:
  `php tests/gdpr/gdpr_delete_token_revoke_test.php` passes 13/13; on the old model 4 fail.
- PFSLive master: `fetchProfileApi` maps `account_not_found` to `session_expired`. EditProfileScreen now
  shows ErrorScreen with a Log In button (`useSessionExpired`), not the raw code. Test:
  `npm run test:profile-load-error` passes 13/13; on the old code 5 fail. `tsc --noEmit` is clean.

---

## 2026-11-07 — Past race missing from "my participations" (Bear Trail 31 km)

**Ticket:** Dominique Schrijvers (domischrijvers@hotmail.com), in Dutch
> In het overzicht van deelnames in het verleden zie ik wel mijn deelname aan de Trail Du Festival du Barrage
> staan 21km, maar de Bear Trail van 31 km staat niet in het overzicht. Is mijn startnummer niet gekoppeld
> geweest aan mijn account? Ik dacht dat dat automatisch ging.

**Findings** (prod backup 2026-11-07 10:20 in `db_larssie_live_1024`; the user checked the PFS registrations):

- App account `oc_customer_app` 2547, created 2026-09-17. Has Livio Unlimited (`oc_participant_app` 3747,
  race 102, valid 2026-10-05 → 2026-12-31).
- Livio participations: only Trail Festival du Barrage 21 km (race 13, bib 878, added 2026-09-17).
  None for Bear Trail – Grizzly100 (race 20, 31 km = pov 81, 2026-10-24).
- PFS has a registration for both events. The link isn't automatic: a race appears in Livio only when the
  runner adds it in the app (`insert_participant_app_api`, matched against RaceResult). It wasn't added for
  the Bear Trail.
- Can't be added now from the app: after the event's end time the API answers `event_finished`
  (`insert_participant_app_api.php:243`). It would have to be added on our side.
- Not verified: that a row added afterwards shows the result correctly in the profile's past list.

### To client

> Hi,
>
> We checked Dominique Schrijvers' question (domischrijvers@hotmail.com).
>
> - The PFS registrations for both events are there. In Livio, however, only the Trail Festival du Barrage 21 km was added to the account, on 17 September. The Bear Trail – Grizzly100 31 km (24 October) was never added.
> - Linking isn't automatic. A race appears in Livio only when the runner adds it in the app, before or during the event. That step was done for the Barrage but not for the Bear Trail.
> - The app no longer lets anyone add an event once it's over, so Dominique can't fix this from the app.
> - We can add the Bear Trail 31 km to the account on our side so it appears under past participations. Let us know if you'd like us to do that. The result itself was never affected and is still visible under Results.
>
> Below is a reply you can send. It assumes you want us to add it; if not, leave out the second paragraph.
>
> Kind regards

### Client → participant

> Hi Dominique,
>
> Thank you for your message. Your registration for both events is fine. In Livio, though, a race only appears under your participations once you add it in the app yourself, before or during the event. That was done for the Trail Festival du Barrage, but not for the Bear Trail 31 km. Linking isn't automatic, which is why it's missing from the overview.
>
> We've asked the Livio team to add the Bear Trail to your account, so it will appear under your past participations shortly. Your result was never affected and you can still find it under Results.
>
> Tip for future races: open the event in the Livio app and add yourself with your bib number before the start. The race will then appear in your overview automatically, and you can also be tracked live.
>
> Kind regards,
> Livio Support

**Status:** drafted 2026-11-07. Waiting on the client: add the race-20 row on our side or not.

---

## 2026-11-25 — Can't log in to Livio with PFS login; separate account? (Terhills Trail 58 km)

**Ticket:** Alex Jakobs (alexjakobs@hotmail.com), in Dutch, 2026-11-24 13:07
> Voor een aanstaand event moet ik de livio app gebruiken voor tracken. Echter kan ik niet op deze app inloggen
> met dezelfde gegevens. Moet ik een apart account aanmaken op die app en is dat dan automatisch gelinkt aan
> mijn inschrijvingen in passionforsports?

**Findings** (prod backup `cceubvdzfw_2026_11_25.sql.gz`, grepped from the dump without importing it):

- PFS website account `oc_customer` 329819, created 2026-01-14. Registration: order 696822 (2026-08-22),
  Terhills Trail (web product 4791), **58 km**, 5 Dec 2026. This is Livio event 25, distance pov 111.
  The other order is 611055 (Drielandenpunt Trail Winter, Jan 2026).
- **No Livio app account.** There's no `oc_customer_app` row for this email, or for the name Jakobs at all,
  so registration in the app was never started.
- After mailing, they reset their **website** password (24-11 13:47–13:48, `oc_customer_activity`
  forgotten/reset). It won't help: app login only checks `oc_customer_app` (`login_api.php:159`), and that
  table is separate from the website accounts.
- Linking: there's no automatic link to the registration. The runner adds the race in the app. One part of
  linking is done by e-mail, though: free tracking is matched on `oc_customer_app.email = oc_customer.email`
  (`membership_validator.php` `entitledFreeDistanceIds`). So they should register with the same address.
- **Has Livio+ (club group 24): "Livio 70"**, `oc_customer_membership` 16810, order 611055, status 1, type 1,
  2026-01-14 → **2027-01-14**. Auto-renew was cancelled 2026-11-18 (`cancel_status = 1`), but the membership
  still counts: `TrcLivioGrant::findClubMembership` deliberately accepts cancelled rows while `end_date` is ahead.
- So once they register in the app with the **same e-mail**, `verify_otp_api.php:363` calls
  `TrcLivioGrant::grantOrExtend()`. That writes a free Livio Unlimited row (membership 102, source `trc_comp`)
  running to 2027-01-14, and `login_api.php:286` re-runs it on every login. Matching is by e-mail only, so a
  different address gets nothing. The age gate (13+) is fine: born 1999.
- No app account was ever provisioned. `AppAccountProvisioner` only creates one at a web membership purchase,
  and the website password reset (`reset.php` `completePasswordlessAppAccount`) only completes an app row that
  already exists. There was none, so the 24-11 reset did nothing on the app side.
- Terhills 58 km itself has `free_tracking_included = 0`. That doesn't matter here: the Unlimited grant covers it.
- Event 25 has no RaceResult URL and no contest_ids yet (`race_result_api_url = ''`, `participant_fetch = 0`).
  For now the app adds a runner without checking the bib number against RR.

### To client

Hi,

We checked Alex Jakobs' question (alexjakobs@hotmail.com).

- Alex is registered for Terhills Trail 58 km (5 December) and has a Livio+ membership (Livio 70) valid until 14 January 2027.
- Alex doesn't have a Livio app account yet. The app uses its own login, separate from the website, so the website details don't work there.
- Once Alex registers in the app with the same e-mail address, Livio Unlimited is activated automatically and for free, through the Livio+ membership. After that they add the race in the app with their bib number.
- Also, Terhills Trail has no RaceResult link set up in Livio yet. It's needed before 5 December.

Below is a reply for Alex.

Kind regards

### Client → participant

Hi Alex,

The Livio app has its own account, separate from your passionforsports.eu login.

1. In the app, tap Register and sign up with alexjakobs@hotmail.com. It must be this address. You'll get a 6-digit code by e-mail; if you don't see it, check your spam folder.
2. Because you have a Livio+ membership, Livio Unlimited is activated for free as soon as your account is confirmed.
3. Open Terhills Trail, choose 58 km and add yourself with your bib number before the start.

Kind regards,
Livio Support

**Status:** drafted 2026-11-25, corrected the same day: Livio+ member, so the Unlimited grant applies. Still open: RR setup for event 25.

---

## 2026-11-26 — Feedback #54: "Can't create an account with my birth date 03-06-1962, discriminating?"

**Ticket:** in-app feedback #54, Patrick Smets (smets-pat@skynet.be), Android 16 (API 36), app 1.0.9, in Dutch, 2026-11-25 19:23
> Ik kan geen account maken met mijn geboortedatum (03_06_1962), nogal discriminerend??

**Findings** (prod backup `cceubvdzfw_2026_11_26.sql.gz`, `oc_customer_app` + `oc_address_app` imported into `db_larssie_live_1024`; `api_logs_2026-11-25.txt`):

- He did get an account: `oc_customer_app` **8524**, registered 19:16:45, OTP verified 19:20:39, status 1. There's no
  `REGISTER FAIL` for him in the log. The server never refused anything.
- But the account has **dob = 1970-01-01**, and his address row says 1/1/1970. He couldn't enter 1962, so he gave up with
  whatever the picker allowed, then sent the feedback 3 minutes later.
- **Cause: an app bug, not an age rule.** `@react-native-community/datetimepicker` 8.4.4 on Android 8+ clamps the
  date while you scroll whenever `maximumDate` is set. With no `minimumDate`, its lower bound is `0`, the Unix epoch
  (`Common.minDateWithTimeZone`). Commit `ced2613` (2026-10-01, "block a future date of birth") added
  `maximumDate={new Date()}` to Register and Edit profile. Since then, **any birth date before 1970 snaps to 01-01-1970 on
  Android**, and Edit profile can't correct it either. iOS isn't affected.
- Prod confirms it. **24 Android accounts have dob exactly 1970-01-01**, all created from 2026-10-17 onward (when the
  change reached users); there were none before. Android pre-1970 birth dates dropped from 49 (Sep 1–Oct 16) to 6 (since Oct 17),
  while iOS stayed normal (62 → 69). The backend accepts 1962-06-03 fine (proven over HTTP in the new test).
- Second bug, also found: `register_api.php` wrote **1/1/1970** into `oc_address_app` for every sign-up that left the
  (optional) date blank, because `date('j', strtotime(''))` gives the epoch. That's **1,186 rows**.
- **Fixes** (committed, not pushed or deployed): PFSLive master `be6e833` (the picker gets a 1900-01-01 floor;
  `npm run test:picker-date-bounds`, 14/14). Larssie main `ddc4162b2` (`api/DobParts.php`, blank → 0/0/0;
  `tests/snippets/test_register_dob.php` 23/23; `test_parent_consent.php` still 74/74). Data repair:
  `service/snippets/dob_1970_repair_feedback54.sql`. Section 1 (1,186 address rows) is safe. Section 2 (the 24
  clamped accounts, incl. 8524) is commented out and needs the client's decision. DOB stays **optional** (Apple).

### To client

Hi,

Thanks for passing on Patrick Smets' feedback (#54). Good news: it's sorted.

- The cause was a small bug in the Android app's date picker. Since mid-October it changed birth dates before 1970 into 1 January 1970. It had nothing to do with age; Livio has no upper age limit, and iPhone was never affected.
- The fix is live in the app now, so anyone can pick any birth date again.
- Patrick's account was already working. We've also set his correct birth date (3 June 1962), so he doesn't need to do anything.
- While checking, we found 23 other Android users with the same 01-01-1970 date. For 9 of them we restored the right date from their passionforsports account. The other 14 can simply enter it in Edit profile.
- One small question: for those 14, would you like us to clear the 01-01-1970 (birth date is optional, so it would just show as empty), or leave it for them to update?

Below is a reply for Patrick.

Kind regards

### Client → participant

Hallo Patrick,

Bedankt voor je melding, daar hebben we echt iets aan gehad!

Het lag niet aan je leeftijd: er zat een klein foutje in de datumkiezer van de Android-app, waardoor geboortedatums vóór 1970 niet goed konden worden gekozen. Dankzij jouw bericht hebben we dat snel kunnen oplossen, en de verbeterde versie staat inmiddels in de app.

Je account werkt gewoon, en we hebben je geboortedatum (03-06-1962) al voor je goed gezet. Je hoeft dus niets meer te doen.

Veel plezier met Livio en succes bij je volgende wedstrijd!

Met vriendelijke groeten,
Livio Support

**Status:** DEPLOYED 2026-11-26 (API files uploaded, repair SQL sections 1 + 2a run on prod, eas update production) per user. Open: client's decision on section 2b (the 14).

---

## 2026-11-26 — Paid EUR 5.95 activation in the app, still "Abonnement requis" (Trail de la Soupe 26 km)

**Ticket:** e-mail reply to the welcome mail, Sabrina Lhoir (sabmat59226@gmail.com), iPhone, in French, 2026-11-26 09:31.
Bib 2173, 26 km, event 24 (pov 99). Screenshots: Apple receipt (order MMWJHYW4SW, "Livio Live – Single activation",
EUR 5.95, 25 Nov 2026), and the app's "Abonnement requis" popup on the 26KM distance.

**Findings** (`db_larssie_live` = today's prod import; live `api_logs_2026-11-25/26.txt` + `apple_iap_notifications.txt`):

- Account `oc_customer_app` **8507**, iOS, registered 2026-11-25 12:33:19, email verified. No row for her in
  `oc_customer_membership_txn_app`, `oc_order_app` or `oc_customer_membership_app`.
- **Apple charged her, but the app never sent the purchase to our verify API.** There's no `APPLE_VERIFY` line for 8507
  (not even a failure) on the 25th or 26th, although she opened the plans screen 9 times (`APPLE_PLANS state: NONE`).
- Her transaction is **220003729062372**. It's the only `ONE_TIME_CHARGE` from 25–26 Nov that no account has claimed
  (`ALERT NO_CUSTOMER_RETRY` at 12:35:02, 13:35:04, 01:35:07; Apple keeps retrying). The 5 other activations that day all
  pair up one-to-one with an `APPLE_VERIFY OK`. She loaded the plans screen at 12:34:33 (`APPLE_PLANS`). At 12:35:01 there's
  an `EVENT_DETAIL` refetch from `DistanceTab`'s `useFocusEffect`, so the event screen had focus again, meaning she went
  back from the plans screen. A successful verify does `navigation.replace('OwnProfile')`, which never happened.
  The link between this transaction and her account is strong circumstantial evidence (only orphan, timing). Apple doesn't confirm the Apple ID.
- **Checked on the server: no verify request from her ever reached PHP.** Every outcome of `apple_verify_purchase_api.php` writes a line,
  except 401, 405 and an empty `transaction_id`. Her only token (7181, created 12:33:52) was never revoked and worked for
  `apple_get_plans_api` at 12:34:33. The app never sends an empty id (`useMembershipplans.ts` guards it). The only `RATE_LIMIT` that day was at 03:27, unrelated.
- **Not determinable from logs: why the first verify didn't happen.** Either the request failed in transit (the app would have shown
  an error), or the listener never ran it. The code doesn't let us tell which.
- **Confirmed in code: why it was never retried.**
  1. openiap-apple 2.2.1 (expo-iap 4.3.4, `openiap-versions.json`): `initConnection` runs `processUnfinishedTransactions`,
     which only **stores** unfinished transactions (`state.storePending`). It never emits them to `purchaseUpdatedListener`.
     So each later visit to the plans screen saw nothing.
  2. "Restore purchases" called useIAP's `getAvailablePurchases()`, which defaults to `onlyIncludeActiveItemsIOS: true`
     (`Transaction.currentEntitlements`, which never holds a consumable) and `alsoPublishToEventListenerIOS: false`. Our hook
     ignored the returned list, so Restore verified nothing, for activations or subscriptions.
  3. `useIAP` calls `endConnection()` on unmount, so nothing listens outside the plans screen.
  4. The app sends no `appAccountToken`, so `apple_notifications.php` can't link an unclaimed charge to a customer (`NO_CUSTOMER_RETRY`).
- **The other 24 unclaimed charges are DOUBLE PURCHASES, not missed ones** (checked 2026-11-26 against the live api_logs of each
  day + live `oc_customer_membership_txn_app.csv`). Each one comes 6-23 s after an `APPLE_VERIFY OK` by the same customer,
  with an almost adjacent Apple transaction id. A second tap (double tap on the activation Buy button, or Continue then Buy)
  opened a second Apple sheet while the first purchase was still starting. The app verified the first purchase, did
  `navigation.replace('OwnProfile')`, and the second confirmation was lost. Root cause: the activation button was only
  disabled by `purchaseLoading` (on only AFTER Apple confirmed), and `requestPurchase` had no in-progress guard.
  Fixed in PFSLive master `c8b1901` (`tryBeginPurchase` gate + button disabled on `purchaseButtonLoading`; 27 tests), DEPLOYED via eas update 2026-11-26.
  **Credit batch kept, NOT run** (user decision 2026-11-26: only when a customer or the client asks): larssie
  `service/snippets/apple_double_charge_credit_2026-11-26/` (main `eea38194d`). For one customer: `bash credit.sh prepare <dir outside repo> <cust>`,
  insert SQL, `bash credit.sh run <dir>`, `3_delete_tokens.sql`, `4_check.sql`. First check they have not asked Apple for a refund.
  Customers charged twice, credited once (cust: lost 2nd txn / verified 1st txn, date):
  4382: 520003067676890 / ...676687 (10-15) · 4771: 730002764647984 / ...647379 (10-17) · 4829: 490003126901738 / ...901556 (10-18)
  · 4406: 400002336239038 / ...238799 (10-18) · 5355: 350003654738906 / ...738466 (10-21) · 5437: 70003874167851 / ...167760 (10-23)
  · 6350: 600002885761967 / ...761716 (11-02) · 6340: 580002363358578 / ...358438 (11-03) · 6896: 730002794125766 / ...125422 (11-05)
  · 6914: 160003765830211 / ...830026 (11-05) · 6289: 420003448300065 / ...299690 (11-06) · 7024: 420003448317900 / ...317749 (11-06)
  · 7036: 290003384477478 / ...477036 (11-06) · 7117: 280003546425056 / ...424627 (11-07) · 7089: 180003839808730 / ...808324 (11-07)
  · 6663: 120004121368299 / ...367998 (11-07) · 6303: 540002839236063 / ...236009 (11-07) · 7311: 170003972847784 / ...847466 (11-07)
  · 7211: 310003295132208 / ...132118 (11-07) · 6902: 170003973103334 / ...103062 (11-07) · 6258: 450003242172453 / ...172469 (11-08)
  · 7687: 180003848431616 / ...431498 (11-11).
  - 6276: second charge 60003490611122 (11-07) was REFUNDED by Apple. Nothing to do.
  - 4424: activation 350003645970066 verified 2026-10-17 09:27:37, plus a SUBSCRIPTION 350003645970472 (SUBSCRIBED/INITIAL_BUY) 13 s later,
    never linked. Auto-renew turned off on 10-20, so they noticed.
  - None of the 23 has been linked as of the 15:41 CSV. The recovery pass in `0c7bf75` (live via eas update) credits a lost
    activation when that customer opens the plans screen. The subscription needs Restore, or a manual verify.
  - Script: scratchpad `match_orphans.py` (read-only, matches `APPLE_PLANS` / `APPLE_VERIFY` per day).
- Side note: the `UNKNOWN_PRODUCT | com.livio.activation.single` lines come from `recordTxn` after `NO_ACTION` on purchases
  that were already verified. That's only log noise.
- **App fix** (PFSLive, `src/hooks/useMembershipplans.ts`, not committed): one shared `handlePurchase` verify path. On connect
  (iOS), it reads `Transaction.all` and verifies every consumable still in it. A consumable is only there while unfinished, and we
  finish only after the backend verified it. Restore now verifies the unfinished consumables and the running subscription periods
  itself. Verify failures stay unfinished and are retried on the next visit.

**Fix:** run the normal verify path for her transaction, as her, with a one-off bearer token (insert, curl, delete).
Steps are in the session scratchpad file `sabrina_8507_credit.md`: the token SQL, the curl command, and the check queries.

### To client

Hello Sir,

Sabrina Lhoir (Trail de la Soupe, 26 km, bib 2173) wrote that she paid the EUR 5.95 activation but tracking doesn't work.

- Her payment went through at Apple on 25 November around 12:35, but the app didn't pass it on to our server. So her account never got the activation, and the app kept asking for one.
- We've now linked her Apple payment to her account, so the activation is active. She doesn't need to pay again.
- Why it happened: after Apple confirms a payment, the app has to send that confirmation to our server, and only then is the activation added. The app only did this while the plans screen was open. Our logs show Sabrina left that screen within a second of paying. Most likely the app was closing that screen just as Apple's confirmation came in, so the confirmation never reached us.
- Why it wasn't picked up later: Apple keeps an unconfirmed payment on the phone, but the app never went back to check for it. She opened the plans screen nine more times, and each time the app didn't see it. "Restore purchases" didn't help either, because it only looked at subscriptions, not one-off activations.
- How we fixed it: every time the plans screen opens, the app now asks Apple for any payment that hasn't been confirmed to us yet and sends it to our server. "Restore purchases" now also covers one-off activations. A payment is only marked as done after our server has confirmed it. If sending fails (for example, no signal), it's tried again the next time. We've tested this, and the update is already live in the app; nobody needs to download anything from the App Store.

Below is a reply for Sabrina.

---

### Client → participant

Bonjour Sabrina,

Merci pour votre message et désolés pour ce désagrément.

Votre paiement de 5,95 € a bien été reçu, mais il n'avait pas été correctement relié à votre compte Livio. C'est maintenant corrigé : votre activation est active, vous n'avez rien à payer de plus.

Pour être prête dimanche :
1. Fermez complètement l'application Livio, puis rouvrez-la.
2. Ouvrez le Trail de la Soupe et appuyez sur la distance 26 km : le message « Abonnement requis » ne devrait plus apparaître, et vous pourrez vous connecter au suivi.
3. Le jour de la course, activez le suivi en direct quelques minutes avant le départ et ne fermez pas l'application (l'arrière-plan convient).

Si quelque chose ne fonctionne toujours pas, répondez simplement à ce message.

Très bonne course dimanche !

Sportivement,
Team Livio

---

Thank you,
Aaron Fargose.

**Status:** CREDITED on live 2026-11-26. A temporary bearer token was inserted, then POST
`https://my.liviolive.com/api/apple_verify_purchase_api.php` with txn 220003729062372, then the token was deleted. The
callback cron (`service/snippets/mollie_callback_process_app.php`, runs every minute) created her
`oc_customer_membership_app` row (user confirmed). Reply to Sabrina is ready to send. App fix in
`useMembershipplans.ts` + `iapPurchaseFlow.ts` (tests: `npm run test:iap-purchase-flow`, 20/20) pushed on master `0c7bf75`; eas update production DONE 2026-11-26 (user).

---

## 2026-12-03 — "My phone is already linked to another Livio account" (paid account can't log in)

**Ticket:** Nick Michiels (michielsnick@hotmail.com), SurveyHero "Livio contact", in Dutch, 2026-12-03 12:22
> Wanneer ik probeer in te loggen met het e-mailadres michielsnick@hotmail.com op de Livio app krijg ik de
> melding dat mijn telefoon reeds gekoppeld is aan een andere livio-account. Kan dit worden opgelost?

**Findings** (prod backup `cceubvdzfw_2026_12_03_12_20_01.sql.gz`, only the account-linked tables imported into
`db_larssie_live_1024`; `oc_tracking_logs_app` skipped):

- **Two app accounts.**
  - `oc_customer_app` **7888**, `michielsnick+livio@hotmail.com`, created 2026-11-15 in the app (Android), free.
    `device_id = 6b294403fbb1fc49` (his phone). One active token, last used 2026-12-03 12:14.
  - `oc_customer_app` **9991**, `michielsnick@hotmail.com`, created 2026-12-03 12:10:01, `device_id` NULL, never
    logged in on the app. It was most likely created by the website membership flow
    (`catalog/controller/account/order.php` → `AppAccountProvisioner::provisionFromCustomerRow`), from website
    account `oc_customer` 366347 (same plain e-mail, since 2026-08-10). No app account had that address, because
    the app one uses the `+livio` alias.
- 9991 has **Livio Unlimited** (membership 102, source `trc_comp`, "included with club membership"):
  `oc_customer_membership_app` 5176, 2026-12-03 → **2027-12-03**, order_app 5200, participant_app 9691.
- 7888 has **2 followers** (`oc_follower_customer_app` rows: follower 17332 and 17667, from 23 and 24 Nov). It also has
  one unpaid activation attempt for event 24 (Trail de la Soupe, pov 99), and no participant or tracking rows.
- Cause: logging in to 9991 tries to claim the phone, but `uk_device_id` is held by 7888, so `login_api.php:233-241`
  returns `device_already_registered`. The device-change flow can't help, because it only moves one account
  between phones.

**Proposed fix (keep 9991, the paid one). NOT run on prod, waiting for go-ahead:**

```sql
-- move his 2 followers over, free the phone, log out 7888
UPDATE oc_follower_customer_app SET customer_app_id = 9991 WHERE customer_app_id = 7888;
UPDATE oc_customer_app SET device_id = NULL
 WHERE customer_app_id = 7888 AND device_id = '6b294403fbb1fc49';
UPDATE oc_customer_app_token SET is_revoked = 1 WHERE customer_app_id = 7888 AND is_revoked = 0;
```

Then he logs out in the app and logs in with michielsnick@hotmail.com and his **website password**. That was
verified: 9991's `password` + `salt` are byte-identical to `oc_customer` 366347 (the provisioner copies them,
`AppAccountProvisioner.php:587-620`, status 1 / email_verified 1), and app login uses the same hash. His password was
also already accepted: `login_api.php` checks the password (step 5) before the device (step 6), so he only got
`device_already_registered` because the password passed. 7888 stays as an unused account; delete it only if he asks.

### To client

Hello Sir,

We checked Nick Michiels' question (michielsnick@hotmail.com).

- Nick has two Livio accounts. In November he made one in the app with michielsnick+livio@hotmail.com, and his
  phone is linked to that one. Today a second account was created with michielsnick@hotmail.com, through his club
  membership, and Livio Unlimited (valid until 3 December 2027) is on that second account.
- One phone can only be linked to one account. That's why the app refuses the login.
- Fix: we unlink the phone from the old account and move his 2 followers to the new account. He can then log in
  with michielsnick@hotmail.com.

Below is a reply for Nick.

---

Hallo Nick,

Je had twee Livio-accounts: een die je in november in de app aanmaakte met michielsnick+livio@hotmail.com, en een
nieuwe met michielsnick@hotmail.com waarop je Livio Unlimited staat (geldig tot 3 december 2027). Een telefoon kan
maar aan één account gekoppeld zijn, vandaar de melding.

We hebben je telefoon losgekoppeld van het oude account en je volgers overgezet. Je kan nu:

1. In de app uitloggen.
2. Inloggen met michielsnick@hotmail.com en hetzelfde wachtwoord als op passionforsports.eu.

Sportieve groeten,
Team Livio

---

Thank you,
Aaron Fargose.

**Status:** analysed 2026-12-03. Fix SQL drafted, NOT run on prod. The reply says the fix is already done, so send it
only after the SQL has run.

---

## 2026-12-10 — SurveyHero #160947843: "Why my Livio live account banned?" (Meki Melese, mikolv2018@gmail.com)

**Findings** (prod backup `cceubvdzfw_2026_12_10.sql.gz`, account tables imported into `db_larssie_live_1024`;
whole dump also scanned for `mikolv` / `melese`):

- **No account exists.** `mikolv2018@gmail.com` and the name Melese appear in **no table** of the 10 Dec backup:
  not in `oc_customer_app` (10,087 rows, newest 2026-12-10 01:34), `oc_customer`, the GDPR tables, participants or
  followers. So nothing was deleted or disabled. There was never an account with this address.
- Livio has **no ban feature**. The only blocking states are `status != 1` ("Account disabled"), the device lock
  (`device_not_allowed` / `device_already_registered`: "phone already linked to another account"), "Code blocked" /
  "Too many attempts" on the OTP screen, and the API's IP rate limit. The participant most likely saw one of these.
  The likeliest are the device lock (registered under another e-mail on this phone) or an OTP block (registration
  never finished, so no row was created).
- Re-checked on the 10:20 backup `cceubvdzfw_2026_12_10_10_20_01.sql.gz` (`oc_customer_app` 10,095 rows, newest
  10:19:02, so it includes the 08:30 survey time). Still no `mikolv` / `melese` in any table, and no near-match in
  `oc_customer_app` or `oc_customer`.
- `register_api.php` inserts the row (unverified, `status 0`) **before** the e-mail code step, and no API code
  deletes unverified rows (203 such rows are on prod). So he never got as far as an insert with this e-mail. The
  only register failure before the insert that fits is `REGISTER FAIL device_already_registered`
  (`register_api.php:372`): **his phone is already linked to another Livio account** under a different e-mail.
- NOT checked: prod `api_logs_2026-12-*.txt` (not available locally). Grepping them for `mikolv2018` would show the
  exact error.

### To client

Hello Sir,

- I checked the live database (backups of 10 Dec 01:34 and 10:20, so after his message at 08:30) for
  mikolv2018@gmail.com and the name Meki Melese.
- There is no Livio account with this e-mail or name, not even an unfinished registration. So his account was not
  banned, deleted or blocked. Livio has no "ban" feature.
- In the app, a registration is saved as soon as he presses Register, before the e-mail code. Since nothing was
  saved, the app refused his registration at the first step. The only reason that fits is "this phone is already
  linked to another Livio account": he has most likely registered before on this phone with a different e-mail
  address.
- Once he tells us that other e-mail address (or sends a screenshot of the message), we can find that account and
  either let him log in with it or release his phone so he can register with mikolv2018@gmail.com.

Below is a reply for Meki Melese.

---

Hello Meki,

Thank you for your message. Your account is not banned. Livio does not ban accounts.

We checked, and there is no Livio account with the e-mail address mikolv2018@gmail.com. Most likely your phone is
already linked to another Livio account, which you created earlier with a different e-mail address. Each phone can
be linked to one Livio account only, so the app does not allow a new registration on it.

Could you please reply with:

1. Any other e-mail address you may have used for Livio, and
2. A screenshot of the message you see in the app.

You can also try to log in with that other e-mail address. If you do not remember the password, use "Forgot
password" on the login screen.

Sportively,
Team Livio
---

Thank you,
Aaron Fargose.

---

## 2026-12-11 — SurveyHero #161007121: "Phone already linked to another Livio account" (Peter Willems, willemspeter78@yahoo.com)

**Ticket:** Dutch, 2026-12-11 08:55, paying account, technical support.
> Als ik in de app wil inloggen geeft die mij de melding "Deze telefoon is al gekoppeld aan een ander Livio-account.
> Neem contact op met support". Volgens mij heb ik geen ander account. Via de site lukt het wel gewoon.

**Findings** (prod backup `cceubvdzfw_2026_12_11_09_20_01.sql.gz`, `oc_customer_app` 10,135 rows, parsed in place):

- **Two app accounts.**
  - `oc_customer_app` **8657**, `willemspeter78@yahoo.com`, created 2026-11-27 08:15, `status 1`, `email_verified 1`,
    `is_membership 1`, `device_id` empty (never logged in on a phone). Same e-mail as website account `oc_customer`
    1193 (since 2019), so most likely provisioned from the website. Password changed 2026-12-11 08:49.
  - `oc_customer_app` **10150**, `willemspeter78@yahoo.comw` (typo), created in the app (Android) 2026-12-04 21:13,
    `status 0`, `email_verified 0`: the code e-mail went to a non-existent address, so registration never finished.
    It holds his phone: `device_id = 703045277547a160`. No tokens.
- Cause: logging in to 8657 (blank device) tries to claim the phone, `login_api.php:233-241` finds it held by 10150 and
  returns `device_already_registered`. The password was accepted (step 5 runs before step 6).
- Code gap: `register_api.php:356-438` already frees the device on a **never-verified** holder, but `login_api.php`
  does not, so an abandoned typo registration locks the phone out of the real account. Same family as 2026-12-03
  (Nick Michiels), but there the holder was verified.

**Fix (data only, NOT run on prod, waiting for go-ahead):**

```sql
UPDATE oc_customer_app SET device_id = NULL
 WHERE customer_app_id = 10150 AND email_verified = 0 AND device_id = '703045277547a160';
```

Then he logs in with willemspeter78@yahoo.com and his current password; 8657 claims the phone. 10150 stays as an
unused unverified row.

### To client

Hello Sir,

We checked Peter Willems' question (willemspeter78@yahoo.com).

- His real account (willemspeter78@yahoo.com, with his membership) is fine, and his password works.
- On 4 December he also started a registration in the app with a typo in the e-mail (willemspeter78@yahoo.comw).
  That registration was never confirmed, because the code went to the wrong address, but it did link his phone.
  That's why the app says the phone is linked to another account.
- We fixed this in the app server, so it works for everyone, not only Peter. A registration that was never confirmed
  no longer blocks a phone. When the real account logs in on that phone (or moves to it), the phone simply goes to
  the real account. A phone that belongs to a confirmed account is still protected as before.
- Peter can log in normally now with willemspeter78@yahoo.com and his usual password. No data is lost, and he does
  not need to do anything else.
- The unfinished registration with the typo is left as it is and can't be used any more. If he ever wants that
  address (with the typo) he would simply register again, but he doesn't need it.

Below is a reply for Peter.

---

Hallo Peter,

Bedankt voor je bericht. Je account is in orde. Op 4 december werd in de app een registratie gestart met een tikfout
in het e-mailadres (willemspeter78@yahoo.comw). Die registratie werd nooit bevestigd, maar je telefoon werd er wel
aan gekoppeld, vandaar de melding.

Dit is nu opgelost. Je kan in de app gewoon inloggen met willemspeter78@yahoo.com en je gewone wachtwoord. Je hoeft
verder niets te doen.

Sportieve groeten,
Team Livio

---

Thank you,
Aaron Fargose.

**Status:** analysed 2026-12-11. SQL drafted, NOT run on prod. The reply (updated 2026-12-11) says it is fixed, so
send it only after the 4 api files are uploaded (or the optional SQL has run). Code fix: login frees never-verified holders, like register.
Extended the same day to device change, and a freed sign-up's open code is cancelled. Pushed 2026-12-11 on larssie
main `9d988f33f` and PFSLive master `becc45b` (app fix needs `eas update`). Upload folder
`D:\deploy_2026-12-11_login_unverified_device` (4 api files). DEPLOYED 2026-12-11: api files uploaded and eas
update done, so the reply can be sent.

## 2026-12-19 — Feedback #67: paid "eenmalige deelname" in the app, can't link bib (Meerdaalwoud Trail 13 km)

**Ticket:** in-app feedback #67, An Schaerlaekens (an.schaerlaekens@gmail.com), iOS 27.2.1, app reported "1.0.2", in Dutch,
2026-12-18 22:49. "Wanted to register for tomorrow's 13km, it didn't work, so I paid for a single participation, but I
still can't link my bib number, I can't find that function."

**Findings** (live dump `cceubvdzfw_2026_12_19_09_20_01` + live `api_logs_2026-12-18/19.txt` and
`apple_iap_notifications_2026-12-18/19.txt`):

- Web registration fine: `oc_customer` 388948, order 737946 (24 Oct, EUR 28.43, Mollie paid), `oc_participant` 1962411,
  13km, bib **780**, event 4804 = app event 27, app distance 122 (web pov 23841). Race day 19 Dec, 13km 09:00-12:00.
- App account `oc_customer_app` **11405**, created 2026-12-18 22:12, same e-mail, iOS.
- **The plan prompt was correct.** Web pov 23841 has `free_tracking_included = 0`, and the free first session is off
  since 2026-09-18 (`FREE_TRACKING_SESSIONS = 0`). 22:15-22:22: eight `membership_required` answers, attempt row 8332.
  The membership check (step 4 of `insert_participant_app_api.php`) runs before the Race Result / bib step (step 5),
  so she never reached the bib screen: that is the "can't find the bib link".
- **Apple charged her, the app never verified.** `APPLE_PLANS | customer: 11405` at 22:22:57. At **22:24:49**
  `ALERT NO_CUSTOMER_RETRY | type:ONE_TIME_CHARGE | txn:180003927135108`, retried 23:24:55. No `APPLE_VERIFY` line for
  11405 ever. It is the only unclaimed charge on 18-19 Dec (the other 6 each pair with an `APPLE_VERIFY OK`), she was the
  only customer on the plans screen 22:15-22:28, and it is the only charge without an `appAccountToken`. She reopened the
  plans screen at 22:26, 22:28, 22:29 (`state: NONE` each time): no recovery. Apple doesn't confirm the Apple ID, so the link
  is strong circumstantial evidence, as for Sabrina.
- **Why the old purchase code ran: the App Store build embeds October JS.** The feedback's "1.0.2" is `APP_CONFIG.VERSION`,
  hard-coded "1.0.2" until `52642e1` (2026-10-07). The 1.0.9 store build was cut from `64e687d` (2026-10-04), so its
  embedded bundle predates that, and predates all 2026-11-26 payment fixes (`c8b1901` one-purchase gate, `0c7bf75`
  recovery pass, `177b9be` appAccountToken). A fresh install runs that embedded bundle until an `eas update` is applied on a
  later launch. The update check uses `nativeApplicationVersion` (1.0.9 = minimum in `check_update_api.php`), so no forced
  update popup. Live dump: 267 iOS + 163 Android follower devices first seen Nov-Dec still report "1.0.2" = new installs on
  the embedded bundle.
- `apple_notifications.php` cannot backstop this: a `ONE_TIME_CHARGE` without token is `NO_CUSTOMER_RETRY` (503, row
  released), and with token only SUBSCRIBED/DID_RENEW are credited. Nothing of the charge stays in the DB; only the logs show it.
- Correction of a first read: the unmatched-looking 21:52:39 `ONE_TIME_CHARGE` row is Apple's 1-hour retry for customer
  11390 (order 6172, verified 20:52:38), not a lost charge.
- She ran: 13km ranking search "schaerlaekens" returned 1 at 10:01 on the 19th. No tracking.

**Fix:** credited via the normal verify path with a one-off bearer token (insert token, curl
`apple_verify_purchase_api.php` with txn 180003927135108, delete token, check queries). Steps in session scratchpad
`an_11405_credit.md`. Result: single activation (plan 103), 1 session, 1 year, any event (`from_product_id` 0).
Apple IAP refunds are Apple-only (reportaproblem.apple.com), not ours.

**Open (client decision):** a new store build from current master (iOS has no 1.0.10 yet; Android 1.0.10 on 131 devices),
so new installs start with the November payment fixes; then raise the minimum per platform (`$platform_versions`).

### To client

Hello Sir,

I've looked into it and found the cause.

An Schaerlaekens (Meerdaalwoud Trail 13km, bib 780) is correctly registered for the race. The 13km does not include Livio tracking, so the app asked her to buy an activation first. Linking the bib number only comes after that step, which is why she could not find it.

She did buy the activation. Apple charged her EUR 5.95 at 22:24 on 18 December, but the app never sent that payment to our server. So her account never got the activation, and the app kept asking her to pay. Our logs show she reopened the plans screen three more times, and each time it still said she had no plan.

Why it happened: she installed the app that same evening. On the first launches, the app runs the version from the App Store download, which is from October. Our newer fixes arrive in the background and only apply when the app is opened again. The October version had a known problem where an Apple payment sometimes did not reach our server, and it did not pick up such a payment afterwards. We fixed this on 26 November, but a new user only gets the fix after reopening the app.

What we've fixed:
- Her Apple payment is now linked to her account: she has one Livio activation, valid for one year, for any race.
- She has received the normal purchase confirmation e-mail.

She ran the 13km and is in the results, but without live tracking, because the activation was not active in time. She can use the activation for her next race. Apple purchases can only be refunded by Apple. If she prefers her money back, she can request it at reportaproblem.apple.com. To stop this happening to other new users, I suggest we publish a new App Store version that already includes the November fixes. I'll send a plan for that separately.

Below is a reply for An.

---

### Client → participant

Dag An,

Bedankt voor je bericht, en sorry dat het gisteravond niet lukte.

Je inschrijving voor de Meerdaalwoud Trail 13km was in orde (startnummer 780). Live tracking zit bij deze wedstrijd niet in de inschrijving inbegrepen, daarom vroeg de app je eerst een activatie te kopen. Het koppelen van je startnummer komt pas na die stap.

Je betaling van 5,95 euro via Apple is goed aangekomen, maar door een fout in de app werd ze niet aan je Livio-account gekoppeld. Daardoor bleef de app vragen om te betalen. Dat is nu rechtgezet: je activatie staat op je account en is een jaar geldig voor een wedstrijd naar keuze. Je hoeft niets opnieuw te betalen.

Wil je toch liever je geld terug? Aankopen via Apple kan alleen Apple terugbetalen. Dat vraag je aan via reportaproblem.apple.com.

Tip: werk de Livio-app bij via de App Store, sluit de app volledig af en open ze opnieuw. Bij je volgende wedstrijd kies je de afstand in de app; je startnummer wordt dan gekoppeld en je kunt de live tracking starten.

Sportieve groeten,
Team Livio

---

Thank you,
Aaron Fargose.

**Status:** credited on live 2026-12-19 (user ran the verify call and checks). Mails ready to send.

## 2026-12-28 — SurveyHero #161819225: withdrawal (herroeping) of Livio+ EUR 1 Christmas offer (Matthias Sandra, wearetherun@gmail.com)

**Ticket:** contact form, 2026-12-28 14:53, in Dutch. Withdraws from Livio 20 + Livio Unlimited (order 776250, bought 23 Dec,
EUR 2.33) within the 14 days, including the 24-month commitment and the year-2 payment. Asks: confirm receipt with date,
stop both memberships and the renewal, refund within 14 days.

**Findings** (dump `cceubvdzfw_2026_12_28_15_20_02`):

- Web customer 403592, order **776250**, 2026-12-23 22:00, plan 43 (Livio 20) + bundled Livio Unlimited, coupon LIVIO20SANTA
  (EUR 16.50 off). Mollie `tr_oWbSEyCmJw7E4nunNaLbJ`, status paid. EUR 2.33 = 1.00 + 1.33 handling fee (customer's amount;
  fits the coupon, our own total row is gone).
- **The order is already deleted from our database.** No row in `oc_order`, `oc_order_product`, `oc_order_product_transaction`,
  `oc_order_total`, `oc_order_history`, `oc_mollie_callback`, `oc_participant` or `oc_customer_membership` (id 24898 is missing between
  24897 and 24899). Orders 776235-776265 are all there except this one. Left over: `oc_mollie_payments`, `oc_log`.
  Deleted and refunded by the user (Aaron), confirmed 2026-12-28.
- Renewal: the recurring script reads `oc_customer_membership`, so with the row gone nothing is charged in year 2. The Mollie
  customer `cst_hDZ3sNdu4p` is still on the account.
- **Livio Unlimited is still active:** app account 11791, `oc_customer_membership_app` 6382 (`trc_comp`, free, app order 6416), valid to
  2027-12-23, auto_renewal 0. The nightly sync only ends it when its own end date has passed.
- Refund: EUR 2.33, Mollie, 2026-12-27 11:12, status Refunded, "Customer Cancel", ARN 74871156361294505968753 (user's Mollie screenshot).
  That is one day BEFORE this contact form.
- 24-month lock (`noStopFirstYear`) blocks the member's own stop button only; it does not decide on a legal withdrawal.
- Billing details have a company and VAT number (We Are The Run, BE1016140920). The withdrawal right is for consumers only; client decides.
- Dates: received 28 Dec, day 5 of 14. Refund due by 11 Jan 2027.

### To client

Hello Sir,

The request from Matthias Sandra (order 776250) is handled.

- Matthias bought Livio 20 with the code LIVIO20SANTA on 23 December and withdrew on 28 December, so within the 14 days.
- The registration and the Livio+ membership are deleted, and the EUR 2.33 was refunded in Mollie on 27 December (ARN 74871156361294505968753).
- The free Livio Unlimited in the app is also removed.
- The second year will not be charged.

Below is a reply for Matthias.

---

### Client → participant

Beste Matthias,

Wij bevestigen dat wij uw herroeping op 28 december 2026 goed ontvangen hebben, binnen de termijn van 14 dagen.

- Uw Livio+ lidmaatschap (Livio 20, inschrijvingsnummer 776250) en Livio Unlimited zijn stopgezet.
- De verbintenis van 24 maanden en de automatische verlenging vervallen. Er worden geen verdere betalingen aangerekend, ook niet voor het tweede jaar.
- Het volledige bedrag van € 2,33 is op 27 december 2026 al teruggestort via het betaalmiddel waarmee u betaald hebt.

Gegevens van de terugbetaling:
- Bedrag: € 2,33
- Datum: 27 december 2026
- Status: terugbetaald
- Referentienummer (ARN): 74871156361294505968753

In bijlage vindt u het bewijs van de terugbetaling. Het kan enkele werkdagen duren voor u het bedrag op uw rekening ziet. Ziet u het dan nog niet, dan kan uw bank de terugbetaling opzoeken met het ARN-nummer.

Sportieve groeten,
Team Livio

---

Thank you,
Aaron Fargose.

**Status:** order deleted + refunded by the user; user removes Livio Unlimited (app membership 6382) by hand 2026-12-28, then the mail can go out.

---

## Templates

### Deleted account, wants back in (participant)

> Hi {name},
>
> Your account was deleted as you requested on {date}. Deletion is permanent, so the old account can't be restored, which is also why you can't log in with it.
>
> You can create a new account with the same e-mail address ({email}). In the app, go to Register. You'll get a 6-digit verification code by e-mail, and it's valid for 10 minutes. Please also check your spam folder.
>
> If registration still fails, could you tell us the exact error message, or send a screenshot? Then we can check what's blocking it.
>
> Kind regards,
> Livio Support

### Checklist for login/register questions

1. `oc_customer_app` by email: does a row exist? Check `status`, `email_verified`, `device_id`.
2. `oc_isense_gdpr_submissions` / `oc_isense_gdpr_deletions` for a deletion request.
3. Prod `api_logs_YYYY-MM-DD.txt`: grep the email, `REGISTER FAIL`, `LOGIN FAIL`
   (`email_exists`, `device_already_registered`, `email_not_verified`, `account_disabled`, `device_mismatch`).
4. "Can't enter my birth date": check `oc_customer_app.dob`. A dob of exactly `1970-01-01` on Android between 2026-10-17
   and the `be6e833` update is the picker clamp (feedback #54), not a real date.
