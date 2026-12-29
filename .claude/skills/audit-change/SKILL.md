---
name: audit-change
description: Audit a finished change with fresh eyes until a full round finds nothing. Use after testing, when the user asks for an audit, and before anything is handed over or deployed.
---
# Audit a change (PFSLive)

1. **Size:** CLAUDE.md "Audit" says Small or Risky. Small = check it once yourself. Risky = the loop in `docs/audit-rounds.md`.
2. **Freeze it:** name the base and the tip. An audit of moving code proves nothing.
3. **Fresh eyes:** the `auditor` agent gets base, tip, the numbered requirements and what is already ruled out, not your opinion.
   Large change: two or three auditors with their own area.
4. **Check every finding in the code yourself** before fixing. Not real: write down why.
5. **Fix** with a test that fails before and passes after, run the affected checks, audit the fix.
6. **Done** only after a clean FULL round over base..tip. An area that was clean and did not change is not audited again.
7. **Report:** what was found and fixed, what was left and why, which flows were checked, what nobody checked.

**Buttons and forms in the change:** follow each click to the end, in order. Does a later step undo an earlier one? Can two
requests finish in the wrong order? Does an old value come back (stale state, effect, autosave)? Is there a condition that is
never true? Does the end result match the text on the button?

Also compare with the plan: is every requirement there, and nothing that was not asked for?
