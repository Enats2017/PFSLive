---
name: develop-feature
description: Build an approved plan or fix a bug in small steps that follow the project rules. Use when writing or changing product code.
---
# Develop (PFSLive)

1. **Place:** a worktree (`git worktree add C:/wt/<topic> -b <branch>`) or, when nobody else works here, a branch. Look with `git status` first: other sessions may have open work.
2. **Read** the real code: the same thing on another screen, its hook, service and types. Tracking: header comments of
   `gpsService.ts` first, then only the functions you need. Keep the decision comments.
3. **A bug:** reproduce it first and find the cause, not the symptom. Then look for the same mistake in the other copies.
4. **Test first where a test can reach it:** it fails before, passes after.
5. **Build** in the order of the plan, smallest working part first, in the style of the file. Only what the requirement asks;
   something else you notice is reported, not changed.
6. **Before you say it is built:** go through R1, R2 ... and name the file and line that fulfils each. Not done = say so.

Always:
- Screen -> hook -> service; endpoints in `API_CONFIG`; errors through `useScreenError`; texts in EN, FR, NL.
- Works offline, logged out, on iOS and Android, and after the app was killed.
- An answer that arrives after the screen is closed or another event is chosen is ignored. Every listener, timer and GPS watch is
  removed on leaving, except the background tracking that must continue.
- A renamed or new storage key: grep the text of the key in all services.
- Phones keep old versions for weeks: the API must serve both. No new native part unless the plan says so.

Next: `security-check` when it handles input, data, money or login,
`speed-check` when it adds queries, lists, polling or pictures, then `test-change`. Commit only when the user says so.
