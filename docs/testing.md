# Testing the Livio app

## What exists
- `npx tsc --noEmit`: run after every change; a change is not done with type errors.
- Test suites, plain node, no Jest, each a `test:<name>` script in `package.json`:
  - `tests/<area>/` suites: tracking, results, team-members, follow-audit, growth, otp-sender (i18n), personal-events,
    repo-hygiene, ui-orientation. `tests/tracking/README.md` explains the tracking harness.
  - Co-located `src/**/<name>.test.ts` suites (compiled to `.cardtest/`): look for a `<file>.test.ts` next to the file
    you change; its script is in `package.json`.
- Run: `npm run test:all` (one PASS/FAIL line each, output only for failures) or
  `npm run test:all -- <words>` for the affected ones. Affected after every change; all before calling a RISKY change
  final (CLAUDE.md "Audit").
- Pre-existing failures: note them (with the failing line) before your change, so they are not mistaken for new ones.
  Known as of 2026-12-18 (`npm run test:all` on master 813943d, 22/23 passed; fix/team-members-5 adds test:team-members):
  - `test:growth` 581 passed, 1 failed: `FAIL app.config.js: the OTA runtime is the live store version 1.0.9
    (runtimeVersion policy appVersion)`. Expected since `version` became 1.0.10 for the store release (f273648);
    update the test once 1.0.10 is the live store version.
  - Not a test, for reference: `npm run design-check` stops at `design-report --strict`: 4 inline-style findings in
    `src/screens/LiveTrackingScreen.tsx` (paddingHorizontal 10 x2, marginVertical 6, radius 8). design-audit, i18n
    and tsc pass.
- No ESLint, no Prettier, no device farm. Claude cannot run the app on a phone: device checks are done by a human.
  Never write "tested" for anything only reasoned about.

- `test:all` recompiles the tracked files in `.cardtest/`: restore them with `git checkout -- .cardtest` before a
  commit (never delete the folder).

## No adb / emulator
- Never drive adb or a local emulator (launching, tapping, screenshot loops): it burns the user's credits in minutes.
  Check UI with the rendered-component harness (`tests/growth/harness.js`) and `scripts/text-width.cjs` (app fonts at
  phone widths).
- EAS cloud simulator only when the user asks for it: capped (`--max-duration-minutes 10 --max-idle-time-minutes 3`),
  reuse a build with `--build-id`, stop it right away. Internal-distribution builds get the PREVIEW env (demo server).
- Logged-in device tests need a test account: moving the user's own account to a new device has a 30-day cooldown.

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
