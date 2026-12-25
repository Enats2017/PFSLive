---
name: security-check
description: Check new or changed logic for security holes in the Livio app. Use while building any feature that takes input, reads or writes personal data, money, files, logins or links, and before calling such a change finished.
---
# Security check (PFSLive)

## How to work
1. List the entry points of the change (route, endpoint, cron, form field, link, push, stored value) and what each may do.
2. For each one ask: who may call it, what if the id belongs to somebody else, what if the value is missing, huge, negative, an
   array, or contains quotes or HTML, what if it is sent twice or at the same moment?
3. Follow the value from where it comes in to where it is used, in the real code. No guessing from names.
4. Report only holes with a concrete way to abuse them: file:line, request or steps, what the attacker gets, fix, VERIFIED or
   PLAUSIBLE. Try them only on a local test copy, never on live. Real keys or customer data never go in the report.
5. Fix with a test that fails before and passes after. A hole already on live: tell the user at once, separately.
This adds to the audit in CLAUDE.md, it does not replace it; risky changes still get `docs/audit-rounds.md`.

## What goes wrong here
- **The app can be taken apart:** no secret in code, `app.config.js` or `EXPO_PUBLIC_*`. The PHP API must refuse what a user may not
  do; a check only in the app is a hole in the API: report it there.
- **Login data:** the token stays in SecureStore through `tokenService.ts`, never in AsyncStorage, logs, analytics or a URL.
  Logout and account switch clear everything personal, also what headless GPS code reads.
- **Location is the most sensitive data here:** sent only while tracking is on, only to our API over https; a private or
  password-protected runner is never shown to others; log files hold no token and are not shared by accident.
- **Purchases:** the server decides the plan after checking the store receipt; restoring or buying twice gives nothing extra;
  a receipt cannot be used by a second account.
- **Coming in from outside:** deep links, push data and shared GPX files are untrusted: check type, size and target screen.
  `Linking.openURL` and WebViews only with https addresses we expect.
- **One phone per account:** new login or code flows keep the device lock and the try limits (`authFlowGuards.ts`).
- **New library or permission:** ask first; name what data it sends and the store privacy text it changes.

Checks: `npm run test:repo-hygiene`, `npm run test:auth-flow`, `npm run test:iap-purchase-flow`, `npx tsc --noEmit`.
