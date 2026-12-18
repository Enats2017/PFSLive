# Audit rounds (risky changes)

For the "risky" class in CLAUDE.md. Small changes use the single audit in CLAUDE.md.

"Test" below means a real test in `tests/` (plain-node suites run by `npm run test:<name>`, see `docs/testing.md`)
that FAILS on the old code and PASSES with the fix. Only behaviour no suite can reach (real GPS, background/headless,
native, push delivery) may use a written reproduction instead: steps + the exact `API_CONFIG.DEBUG` log line or screen
state, expected on old vs new code. Say which fixes used a reproduction and why.

## The loop
1. Make the change (A). Audit A: read the real code, find every caller and every flow it touches, do not assume.
   For tracking code also check: foreground AND background/headless paths, offline queue path, iOS AND Android,
   app killed and relaunched (rehydrate).
2. Every issue found: fix it with a test that fails before and passes after. Run `npx tsc --noEmit` and the affected
   `test:*` suites. A round that only changes tests still re-runs those tests.
3. Audit the fixes (B): a new round aimed at what the fixes changed and every flow they touch.
   Issues -> fixes (C) -> audit C -> ... until a round finds nothing. A fix to a fix is audited like any other.
4. A clean round on the LAST fixes is not the end. Do one FULL audit of the WHOLE change (diff base..tip, every file
   and flow) by a fresh auditor who did not see the earlier rounds (use the `auditor` subagent).
   Issues -> fix + fail-before/pass-after -> back to step 3. Only a clean full audit ends the loop.
5. `npx tsc --noEmit` clean and EVERY `test:*` suite run once more (full suite), then hand over the device test steps
   (docs/testing.md). Only then call it final.

Order: A -> audit A -> B -> audit B -> ... -> clean round -> FULL audit base..tip -> clean -> tsc + full suite
       -> device steps -> final.

## Report at the end
What changed; which flows each change touches (fg/bg/headless/offline, iOS/Android); fail-before / pass-after per fix;
what each round found; what was left and why; which device checks are still to be done by a human.
