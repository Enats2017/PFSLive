# Domain notes (tracking, finish detection, IAP, data quirks)

Facts learned from live races and support cases (Sept to Dec 2026). The code and its `// ✅` comments hold the
details; check the code before relying on a line here. Server-side items live in larssie `api/`.

## Tracking and finish
- Finishes come from RaceResult almost always (events 21, 25, 26: 0 GPS-distance finishes). Which GPS guards apply
  depends on `finish_source` ('rr' | 'distance').
- RR fills Race Time for checkpoints NOT reached yet with a predicted time (blank Rank and blank Speed): a race time
  alone is not "crossed". Unranked walks have blank Rank on real splits too. The result-list feed and the participant
  feed have different columns for the same event: check the right one (cache: larssie `ticketpress_storage/rr_cache`).
- Gap to the leader is measured at the same checkpoint, not against the smallest time in the list.
- Course passing its own finish mid-race (aid station near the line): server dwell guard `FINISH_GEO_DWELL`, non-RR
  runners only. Out-and-back / looping courses: server far-twin guard prefers the earlier pass of the route.
- A phone off by more than 15 km of route is not caught up by GPS (`SNAP_REJOIN_SKIP` cap); RR mats fix it.
- Stale session = gun + 24 h (`STALE_SESSION_MS`, `src/services/trackingSessionRules.ts`). An unclosed Saturday session
  of a two-day Challenge can resume on Sunday: runners should press Stop after day 1.
- The app never restarts tracking by itself (every start is a user tap), and home_api hides Start once a stop log is
  newer than the last start: a false finish cannot be undone remotely.
- Phones without an Expo push token (about 15% of devices at Dinant) cannot be woken by the silent push; Android OEMs
  also freeze the app for minutes.
- Unit tests passed while the real iOS sequence Start → pocket failed (3 s foreground wait). Trace every tracking fix
  through pocketed, suspended, killed, offline and slow-network states.
- Times: DB `recorded_at` / `device_timestamp` and API log times are Brussels local; `oc_notification_sent_app.sent_at`
  is UTC. Partner gun = event zone else Brussels (never the participant's); custom-event gun = event zone else
  participant zone else Brussels.
- Pushes run until the distance end_time + 3 h.
- Runners followed by bib are sent as `bibs` to get_live_tracking_data_api: deploy the server first (old servers ignore
  the field, old apps never send it).

## Auth and IAP
- Auth tokens never expire (`9999-12-31`, deployed). Controls: revoke (GDPR delete revokes) + per-account device_id lock.
- A phone held by a never-verified sign-up (`email_verified = 0`) is freed on login, register or device change; a
  verified holder still refuses. A device move is allowed once per 30 days and emails a code.
- expo-iap / openiap-apple never re-emit unfinished transactions and restore never includes consumables: recovery is
  in `src/hooks/iapPurchaseFlow.ts`. The app sends no appAccountToken, so the Apple webhook cannot match a customer.
- Every purchase button needs an in-progress guard (a double tap charged 23 customers twice in Oct to Nov 2026).
- Commits and test fixtures never contain customer names or ids.

## Data quirks and business rules
- Date of birth is optional (Apple): never make it required. Android datetimepicker clamps to 1970-01-01 when
  `maximumDate` is set without `minimumDate`; Android DOBs of exactly 1970-01-01 from 2026-10-17 to 11-26 are not real.
- Shared contest: Challenge / BC distances get the contest_id of the main distance; everything maps a shared contest to
  the lowest sort_order; Connect is refused on a shared-contest distance.
- "Next events" includes races that finished yesterday (client's choice: live window yesterday to today + 4).
- Mail sender is robot@liviolive.com, contact is info@liviolive.com; there is no support@ or no-reply@
  (`npm run test:otp-sender` checks the app texts).
- Team entries: RR NameParticipant1..5 (client max 5), team name in lastname; solo entrants have them empty.
