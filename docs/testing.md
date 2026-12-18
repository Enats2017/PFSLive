# Testing the Livio app

## What exists
- `npx tsc --noEmit`: run after every change; a change is not done with type errors.
- Test suites in `tests/<area>/` (tracking, results, follow, growth, i18n, personal_events, repo_hygiene,
  ui_orientation), plain node, no Jest. Each has a `test:<name>` script in `package.json`; run the affected ones after
  a change and all of them before calling work final. `tests/tracking/README.md` explains the tracking harness.
- Pre-existing failures: note them (with the failing line) before your change, so they are not mistaken for new ones.
- No ESLint, no Prettier, no device farm. Claude cannot run the app on a phone: device checks are done by a human.
  Never write "tested" for anything only reasoned about.

## Proving a fix
- Default: a test in the matching `tests/` suite (or a new suite + `test:<name>` script) that FAILS on the old code
  and PASSES with the fix. Show both runs.
- Only when no suite can reach the behaviour (real GPS, background/headless, native, push delivery), write a
  reproduction before the fix:
  - Steps on device/simulator (build profile, logged in or not, language, online/offline, app state).
  - The exact proof: the `API_CONFIG.DEBUG` / `__DEV__` log line, the AsyncStorage key value, the API
    request/response, or the screen state.
  - Expected on OLD code (fails) and on NEW code (passes).

## Device test steps we hand over
Every handover lists steps a tester can follow exactly as written, and is marked:
`Claude: tsc clean + test:* suites <list, pass/fail> on <branch> <commit>. Device steps NOT run by Claude.`
Cover what the change touches:
- **Tracking:** start race → screen off/app backgrounded 5+ min → reopen; airplane mode mid-race → back online (queue
  drains, no duplicate/skipped fixes); approach within 1 km of finish (5 s interval); finish auto-stop;
  force-quit during a race and relaunch (iOS rehydrates, does not resume).
- **Both platforms** when native, permissions, background or push behaviour is involved.
- **Logged in and logged out** when auth, follow or profile is involved.
- **EN / FR / NL** when text changed (FR/NL are longer).
- **Native config** (`app.config.js`, plugins): needs prebuild + a dev client build, not a Metro reload.
