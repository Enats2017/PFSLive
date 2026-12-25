---
name: speed-check
description: Check that new or changed code is fast, and find out why something is slow in the app. Use while building anything that adds a request, a timer, a list, a map layer, a picture, GPS work or a package, before calling such a change finished, and when the user or client says something is slow.
---
# Speed check (PFSLive)

## How to work
1. **Measure first**, on the old code: the same page or action, the same data (a BIG event, not an empty one), three times, note the middle one.
   No number, no "faster".
2. Find the biggest cost and explain it with the code. Fix that one; leave what costs nothing alone.
3. **Measure again** the same way. Report as a table: what, before, after. Not better = take the change out.
4. The result must be the same: same content, same order, same prices, for a guest and somebody logged in. Fast and wrong is a bug.
5. Never by leaving out a check, a lock, or the fresh reading of stock, price, login or visibility.

Skill `react-native-best-practices` has the methods; here is what matters in this app.

## What makes it slow here
- **GPS and battery first.** The send interval, accuracy and background work in `gpsService.ts` are chosen with care: more often = empty phone at km 60. A
  change there is Risky (CLAUDE.md "Audit") and needs a device test of hours, not minutes.
- **Timers and polling:** use the intervals in `constants/config.ts`; stop when the screen is left, the app is in the background or the race is over. One
  request for a list, not one per runner: thousands of followers ask at the same moment.
- **Lists:** `FlatList` with a stable `keyExtractor` and a light row (`React.memo`), never a long `.map()` in a `ScrollView`.
- **Rendering:** a new position must not redraw the whole screen; state as low as possible, no new object or function for memo rows.
- **Map:** change the data of a source, don't mount the map again; long GPX lines simplified; a layer instead of hundreds of views.
- **Start:** nothing heavy and no waiting for the network before the first screen. AsyncStorage: read together, no big blobs on each update.
- **Pictures:** `expo-image`, in the size shown. A new package adds to the app and may need a new build: ask.

## Proof
- By Claude: number of requests, timers and redraws in the code, before and after, with a test where the logic is pure (`npm run test:<part>`).
- By a person on a real, older Android phone with a release build: start time, scrolling the longest list, the live map for 10 minutes, battery use over an
  hour of tracking. Write those steps down. Not done = "not measured on a device", never "faster". Claude doesn't use adb or an emulator.
