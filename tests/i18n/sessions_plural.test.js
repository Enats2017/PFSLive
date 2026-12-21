/**
 * Membership banner "You have N sessions remaining": singular for 1 in en / fr / nl.
 * Run: npm run test:sessions-plural
 *
 * 2026-12-18 (developer screenshot): an account with one session left read
 * "You have 1 sessions remaining". The key had one form for every count.
 * MembershipPlansScreen passes count = number, or the STRING '∞' for an unlimited
 * plan: i18next does no plural lookup for a string count, so the base key stays
 * for that case and _one / _other are added beside it (compatibilityJSON 'v4',
 * as src/i18n/index.ts sets it).
 *
 * The real i18next and the real translation files; plain asserts, exit 1 on failure.
 */
const assert = require('assert');
const path = require('path');
const i18next = require('i18next');

const DIR = path.join(__dirname, '..', '..', 'src', 'i18n', 'Membership');
const res = {};
for (const l of ['en', 'fr', 'nl']) res[l] = { membership: require(path.join(DIR, `${l}.json`)) };

let pass = 0, fail = 0;
const test = (name, fn) => { try { fn(); pass++; console.log(`  PASS  ${name}`); } catch (e) { fail++; console.log(`  FAIL  ${name}\n         ${e.message}`); } };

(async () => {
  const i = i18next.createInstance();
  await i.init({ resources: res, lng: 'en', fallbackLng: 'en', compatibilityJSON: 'v4', interpolation: { escapeValue: false }, initImmediate: false });
  const t = (lng, count) => i.getFixedT(lng)('membership:infoBanner.hasSessionsLeft', { count });

  const ONE = { en: /\b1 session remaining\b/, fr: /\b1 session\b(?!s)/, nl: /\b1 sessie\b/ };
  const MANY = { en: /\b3 sessions remaining\b/, fr: /\b3 sessions\b/, nl: /\b3 sessies\b/ };
  for (const l of ['en', 'fr', 'nl']) {
    test(`${l}: 1 session left reads singular`, () => assert.ok(ONE[l].test(t(l, 1)), t(l, 1)));
    test(`${l}: 3 sessions left reads plural`, () => assert.ok(MANY[l].test(t(l, 3)), t(l, 3)));
    test(`${l}: unlimited ('∞', a string count) still has its text`, () => {
      const s = t(l, '∞');
      assert.ok(s.includes('∞') && !s.includes('hasSessionsLeft'), s);
    });
  }
  console.log(`\nSESSIONS PLURAL: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
