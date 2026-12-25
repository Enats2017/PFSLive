---
name: test-change
description: Test a finished change: pick the affected checks, run them, do the by-hand run and write the test steps. Use after building or fixing something and before calling it done.
---
# Test a change (PFSLive)

**Always both: the affected test suites AND the device steps** done by a person: this is a phone app, Claude Chrome can't open it.
Until somebody did the steps, say "suites passed, device steps still open", never "tested". A PHP or website part of the job is
run in Claude Chrome.

1. **Choose the suites:** `npm run test:all -- <words>` for what changed, always `npx tsc --noEmit`; screens also
   `npm run design-check`. A risky change: all of `npm run test:all`.
2. **By hand:** Claude has no phone. Write device steps as in `docs/testing.md` "Device test steps we hand over", per platform, and mark
   them NOT run by Claude.
3. **PHP changed too:** its suites follow larssie's rules (`docs/test-run.md` there).

**Try to break it,** for every requirement R1, R2 ...: the normal way, empty and wrong input, the longest text, twice in a row, back
button or restart halfway, another language, somebody without the right, old data from before the change.

**Failures:** first decide whether it is the change, the test or the environment, with proof. Fix, then run that check again. Never
weaken a test to make it pass.

**Test steps for others** hold only steps that were run exactly as written. Report as a table: requirement, how it was tested,
result, commit; then what was NOT tested and why.
