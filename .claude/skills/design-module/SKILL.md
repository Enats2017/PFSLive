---
name: design-module
description: Design a new module, page, screen, popup or bigger UI block in the Livio app. Use when the client or user asks to design, redesign or add something visible, before writing any markup or styles.
---
# Design a new module (PFSLive)

`docs/ui-rules.md` is the law: read it first. Goal: premium, but it feels like the same app.

1. **Brief, in 5 lines:** who uses it, the ONE thing they must do there, what they must see first, where they come from and go
   next, which data it shows. Something missing that changes the design: ask once, all questions together.
2. **Find its siblings** in `src/screens/`, and build with the shared parts in `src/components/ui` (Button, Card, Badge, ListRow,
   SegmentedFilter, EmptyState, Dialog, ModalScroll) plus AppHeader and BottomNavigation. A new part only when none fits.
3. **Styles:** `palette` / `colors` from `src/styles/common.styles.ts`, Poppins, the spacing of the sibling screen, in
   `src/styles/<screen>.styles.ts`. No hex values in screens. Map and data colours are their own set: don't mix them.
4. **Lay it out for the job:** one main action, reachable with the thumb; touch targets at least 44 pt; big numbers and strong
   contrast for use while running or in the sun; safe areas and keyboard; nothing that depends on hover.
5. **States, all designed, not only the full one:** loading, empty, one item, very many items, longest text (FR), error, no
   permission / logged out, finished or sold out. Also: offline, GPS off or permission refused, before / during / after the race.
6. **Show it before building** when it is a new screen or flow: short description plus a simple phone-size mock-up in the
   real colours and font, marked as a mock-up. One recommended design. Build after the OK.
7. **Build:** screen -> hook -> service, texts in EN, FR and NL, `accessibilityLabel` on icon buttons. A new native library
   means a store build: ask first. New logic: skill `security-check`.
8. **Check:** `npm run design-check`, `node scripts/text-width.cjs` for tight labels, the table in `docs/ui-rules.md`, and device
   steps for the user. Not `device-check.mjs` or `ui-drive.mjs`: they drive a phone over adb (docs/testing.md).
