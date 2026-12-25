---
name: fix-bug
description: Find the real cause of a problem and fix it safely. Use when the user, client or a customer reports something wrong, an error log shows a fault, or something on live is broken. For something that is only slow use speed-check.
---
# Fix a bug (PFSLive)

1. **Write the report down as facts:** who, where (address, screen, device, language), when, what they saw, what they expected. Something missing
   that you can't find yourself: ask once, all questions together.
2. **Is it hurting people now?** (paying, registering, login, GPS tracking on a race day) Say so at once, with the fastest safe way to stop it: undo the last release, or a
   switch. The user decides.
3. **Reproduce it** the way the person did it. Can't: say so and look for proof in logs and data. Never "fixed" for something you never saw.
4. **Find the cause, not the symptom:** follow the data to the first place where it is wrong; what changed lately (`git log -S`, last release)?
   Name file and line, and show that this cause explains EVERY fact of the report. Until then it is a guess, and you call it that.
5. **How far does it go?** Since when, who else has it, and the same mistake in the places that look alike.
6. **Smallest fix at the cause**, in its own branch, with a test that fails before and passes after. Only live broken and `main` different: base the
   fix on what live runs. Not a bug but a wish: skill `plan-feature`.
7. **Then as always:** `security-check` / `speed-check` when they apply, `test-change`, `audit-change` (scaled to risk), `deploy-release`.
8. **Wrong data stays wrong after the fix.** An installed app is updated late or never: old versions keep sending the wrong thing. Can the API catch it? Then
   that is the fastest repair (larssie, its skill `fix-bug`). Old AsyncStorage values must be read or cleaned by the new code.
9. **Report:** what was wrong, since when, who had it, what is fixed, what still has to be repaired. An answer for the client: skill `hand-over`.

## Where to look here
- App version, phone, Android or iOS version, language, permissions (location "always", battery saving): most reports differ there.
- Is the answer of the API wrong, or how we show it? API wrong: larssie `api/`, and it helps every version at once.
- Tracking: foreground, background, app closed by force, offline queue. Read the comments on top of `gpsService.ts` first.
- Only in a release build or after an update: native part, old stored values, Transistor licence.
- Claude can't see the phone and uses no adb: write exact steps and what to send back (screenshot, time, bib number, version).
