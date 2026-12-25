# Livio app (package `livio`, formerly "PFSLive")

Expo / React Native app for live race tracking, App Store + Play Store, bundle id `eu.passionforsports.livio`.
Participants stream GPS (foreground + background) and create custom events from GPX; followers watch a live Mapbox
map, follow athletes, browse results. "PFSLive" still appears in storage keys (`@PFSLive:`) and `APP_CONFIG`.
Sibling projects, NOT in this repo: `livio_web` (Next.js follower webapp), `larssie` (OpenCart + PHP APIs).

## Situational docs: read BEFORE that kind of work, not otherwise
- A new requirement or feature: skill `project-flow` (plan, design, develop, security, speed, test, audit, deploy; one skill each).
- Any fix or feature: risk rule under "Audit" below; risky changes follow `docs/audit-rounds.md`.
- Any screen, style, layout or copy change: `docs/ui-rules.md`; a new screen or module: skill `design-module`.
- New logic with input, login, location, purchases or links: skill `security-check`.
- Something slow, or new queries, lists, polling, pictures or packages: skill `speed-check`.
- Something is broken or reported wrong: skill `fix-bug`. A test document, message or mail for others: skill `hand-over`.
- Verifying a change / writing test steps: `docs/testing.md`.
- Tracking, finish detection, IAP or data-quirk work: `docs/domain-notes.md`.
- Slow screens, start-up, memory or bundle size: skill `react-native-best-practices`. Expo / EAS / SDK work: the `expo:*`
  skills (plugin on for this folder only, `.claude/settings.local.json`; new checkout:
  `claude plugin enable expo@claude-plugins-official --scope local`).

## Commands
```bash
npm start                 # expo start --dev-client (dev client build REQUIRED, Expo Go won't work)
npm run android | ios     # expo run:android / run:ios
npm run prebuild          # generate-assets + expo prebuild --clean (regenerates ios/ and android/)
npm run generate-assets   # icons/splash from assets/livio_logo.png via sharp
npx tsc --noEmit          # type check (no ESLint, no Prettier)
npm run test:all [-- words]  # every test:* suite (or matching ones): PASS/FAIL per suite, output only for failures
eas build --profile development|preview|production --platform android|ios
```

## Native
- `ios/` and `android/` are generated and gitignored: never edit or read them. Native changes go through
  `app.config.js` plugins: `plugins/withGpxShareIntent.js` (GpxShare native module, GPX VIEW/SEND intents),
  `plugins/withFirebaseDisableSPM.js` (`$RNFirebaseDisableSPM` / `$RNFirebaseAsStaticFramework`; Firebase needs
  `useFrameworks: "static"` via expo-build-properties). Check these before touching anything Firebase on iOS.
- Any change to `app.config.js` or plugins needs `npm run prebuild` + native build, not a Metro reload.
- New Architecture ON (Hermes).
- EAS preview/production env vars come from the Expo dashboard, not `.env`. `runtimeVersion` = appVersion: an OTA
  reaches only phones on the same `version` (publish once per live store version). The user runs deploys and `eas update`.
- `.env` required (gitignored, read-denied): Mapbox tokens, API URL/image URL/token, `EXPO_PUBLIC_ENV`, Transistor
  licences. `EXPO_PUBLIC_ENV` != "production" = dev (cleartext, ATS, APNs env, `API_CONFIG.DEBUG`).

## Architecture
- Layering: `screens/` → `hooks/` → `services/*Service.ts` → `services/api.ts` → PHP `*_api.php`. Screens never call axios.
- `services/api.ts`: single axios client; `handleError` → `AppError` `type: 'network'|'server'|'empty'` + backend
  `code` (`EMPTY_CODES` and 404/204/4xx → `'empty'`). `postRaw()` when you need field errors from a 4xx body.
- Screen errors: catch → `useScreenError().handleApiError(err)` → `<ErrorScreen type onRetry />`. Bespoke copy only for
  codes in `CODE_MESSAGES`; rest uses the `errorScreen` i18n namespace.
- `constants/config.ts` `API_CONFIG`: base URL, ALL endpoint paths, timeouts, poll intervals, `getHeaders()` /
  `getMutiForm()` (bearer). New endpoints go here, never inline.
- Services are object literals (not classes), own their request/response types, mostly send `language_id`
  (`getCurrentLanguageId()`).
- Auth: token + `customer_app_id` in AsyncStorage via `tokenService.ts`. `AppNavigator` reads it once and provides
  `AuthContext`; flipping `isLoggedIn` remounts the screen group. Login/logout must call
  `analyticsService.setUserIdentity` / `clearUserIdentity`. Most of the app works logged out.
- Navigation: one native stack (`navigation/AppNavigator.tsx`, types in `types/navigation.ts`). `navigationRef.ts`
  for navigation outside React (GPX share handlers in `App.tsx` poll `isReady()` up to 5 s). Screen views → Firebase
  Analytics in `onStateChange`.
- `App.tsx` global `ErrorUtils` handler swallows uncaught JS errors in production (an uncaught error is a SIGABRT under
  New Arch): a silent failure may have been logged, not surfaced.

## GPS tracking (most intricate; read the header comments of `gpsService.ts` first)
- Large files: `gpsService.ts` (~2200 lines), `HomeScreen.tsx` (~2000). Grep for the function, read only that range.
- "Option B": ALL location work (background sends + foreground UI feed) goes through Transistor
  (`react-native-background-geolocation`). expo-location TaskManager + `watchPositionAsync` were removed on purpose (two
  CLLocationManager streams destabilised Hermes). `BACKGROUND_LOCATION_TASK` is exported only to stop orphaned tasks.
- Cross-context state is AsyncStorage, not React state (headless handlers can't see React): `@PFSLive:trackingParams`,
  `bgSentCount`, `raceFinished`, `nearFinish`, `finishApproach`, `logUploaded`, `transistorActive`, …
  `locationQueueService` and `locationService` re-declare some key strings locally (avoid circular imports): renaming a
  key = grep the literal string across `src/services/`.
- Adaptive send interval: configured interval, 5 s within 1 km of finish (`FINISH_APPROACH`), auto-stop when the API
  reports `finished`. `finish_source: 'rr'|'distance'` in `locationService.ts` decides which GPS guards apply.
- Offline: `locationQueueService` buffers up to 1500 fixes when NetInfo says unreachable, same throttle;
  `locationService.processQueue` drains. Network calls use `withTimeout` (axios timeout misses half-open sockets).
- `HomeScreen` attaches via `attachUi`/`detachUi`, runs queue-drain and race-start timers. `LiveTrackingScreen` is the
  follower view, polls `liveTrackingService.getLiveTrackingData`.
- iOS does not resume tracking after force-quit; the app rehydrates on relaunch.

## i18n
i18next, `en`/`fr`/`nl`, ~27 namespaces (one folder per screen under `src/i18n/`, each `en.json`/`fr.json`/`nl.json`).
New namespace: folder + 3 files, import all three, add to each language block in `resources`, add to `ns`.
`defaultNS` = `common`. Language persists via `useLanguageStore` (zustand) + AsyncStorage. Every new string in all 3.

## Backend facts that matter here
- PHP endpoints are standalone scripts (ApiSecurity rate limit/cache/JSON envelope, AuthToken bearer sha256 in
  `oc_customer_app_token`); login against `oc_customer_app` with per-account device_id lock.
- Push: `oc_follower_app` row holds expo_token; a logged-in web session reuses the phone's device_id, so one row can
  have expo_token + `wp_*`. Sending is presence-based, never platform-branch.
- `oc_product_app.race_date` is DAY 1 only; per-distance span is on `oc_product_option_value_app`
  (race_date/race_time/end_time, TIME columns — never `NULLIF(x,'')`).

## Conventions
- TS `strict`. Services = object literals; hooks own state/effects; components presentational.
- Keep the decision comments (`// ✅ ...`): they are the only design docs. Preserve them when editing.
- Debug logs: `console.log` behind `API_CONFIG.DEBUG` or `__DEV__` (release drops console).

## Working style
- Find/replace against exact code, not whole files. Read the actual file first. Minimal targeted fixes.
- Read only the line range you need; don't re-read unchanged files; don't explore "to understand" — ask.
- Flag anything unverified. Report briefly: what changed, risk, what to test on device. No step-by-step recap.

## Audit (every fix or feature, without being asked) — scale to risk
- **Small:** ≤ ~20 lines, one screen/flow, not in the risky list. Audit once (real callers and flows),
  a fail-before/pass-after test in `tests/` where a harness can cover it, `npx tsc --noEmit` + the affected
  `test:*` suites, give device test steps. Done.
- **Risky:** `gpsService` / `locationService` / `locationQueueService`, HomeScreen tracking timers, AsyncStorage key
  changes, auth/tokenService, push, IAP / membership plans (`iapPurchaseFlow`, `membershipPlanTiers`), `App.tsx`
  error handler, `app.config.js` / plugins, anything shipping in a store
  build → full loop in `docs/audit-rounds.md`.
- Unsure which → ask me first.
