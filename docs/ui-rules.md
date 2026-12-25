# UI rules (every screen, style, layout or copy change)

Nothing new should look foreign to the app.

## Match what exists
- Styles live in `src/styles/<screen>.styles.ts` (`StyleSheet`). Add to the screen's own file; no inline style objects
  for anything reusable, no new styling library.
- Shared parts first: `src/components/ui` (Button, Card, Badge, ListRow, SegmentedFilter, EmptyState, Dialog).
- Colours only from `palette` / `colors` in `src/styles/common.styles.ts` (lime `#C7D92C`, navy `#0F2447`, ink `#081C2C`). No new hex values in screens; if
  a colour is genuinely new, add it to `colors` and say so.
- Font: Poppins (`@expo-google-fonts/poppins`) weights already used in the app. No other fonts.
- Before adding a button, card, header or input: find the same kind of element on another screen and copy its
  fontSize, fontFamily, padding, borderRadius, height and colours. Name the screen you copied from in the report.
- Spacing: reuse the values already used on that screen; equal padding on opposite sides; one gap value in a stack.
- Respect safe areas (notch, home indicator, Android nav bar) and keyboard (inputs not hidden).

## Text
- Every user-facing string goes through i18n in EN, FR and NL (no hard-coded text). FR/NL run longer: give text room
  to wrap; never fixed widths on text buttons.
- Error states use `ErrorScreen` / `errorScreen` namespace, not new ad-hoc error UI.

## Check before saying done (report as a short table)
| Check | How |
|---|---|
| Small phone | iPhone SE-size / small Android: no clipped or overlapping text, buttons reachable |
| Large phone + tablet if supported | layout doesn't stretch oddly |
| EN / FR / NL | longest language fits |
| Android font scale large | text still fits (system font size setting) |
| iOS + Android | both rendered, or say which one wasn't |
| States | loading, empty, error, logged out — say which weren't checked |

Claude can't see a device: these are steps for the tester unless a screenshot is provided. If a screenshot is given,
compare against it and say what was measured vs guessed.

## Map / live tracking screens
Don't change Mapbox camera, polling interval or marker logic as part of a visual tweak: those are behaviour changes
and fall under the risky audit.
