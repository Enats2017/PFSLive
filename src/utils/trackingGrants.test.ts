/**
 * Cyber audit item 11 (app side): live-tracking password grants.
 *
 * Run (from the repo root):  npm run test:tracking-grants
 * Pure helpers first, then the real files (GRANTS_TEST_ROOT=<checkout> to point
 * it at another tree).
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import * as TG from './trackingGrants';
import { parseIssuedGrant, pruneGrants, withGrant, grantsRequestField, MAX_GRANTS, MAX_GRANT_LENGTH } from './trackingGrants';

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e: any) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(e?.message ?? e).split('\n')[0]}`);
  }
}

const NOW = 1_800_000_000;
const G = 'eyJjIjo0MiwiZSI6MTgwMDA0MzIwMCwicCI6ImFiYyJ9.c2ln';

console.log('\ntrackingGrants - pure');

test('switch off: a verify answer without grant stores nothing and sends nothing', () => {
  assert.strictEqual(parseIssuedGrant({ verified: 1 }, NOW), null);
  const map = withGrant({}, 42, parseIssuedGrant({ verified: 1 }, NOW), NOW);
  assert.deepStrictEqual(map, {});
  assert.strictEqual(grantsRequestField(map, NOW), null, 'no tracking_grants field');
});

test('switch on: the grant is kept per customer_app_id and sent as {"<id>": "<grant>"}', () => {
  const g = parseIssuedGrant({ verified: 1, grant: G, grant_expires: NOW + 43200 }, NOW);
  assert.deepStrictEqual(g, { grant: G, expires: NOW + 43200 });
  const map = withGrant({}, 42, g, NOW);
  assert.deepStrictEqual(grantsRequestField(map, NOW), { '42': G });
});

test('an expired grant is still sent for 30 days (the server shows nothing for it, but then lists the runner in tracking_locked), and dropped after', () => {
  const map = withGrant(withGrant({}, 42, { grant: G, expires: NOW + 10 }, NOW), 7, { grant: 'x.y', expires: NOW + 1000 }, NOW);
  const D30 = 30 * 86400;
  assert.deepStrictEqual(grantsRequestField(map, NOW + 5000), { '42': G, '7': 'x.y' });
  assert.deepStrictEqual(grantsRequestField(map, NOW + 10 + D30), { '7': 'x.y' }, 'the server ignores it from then on');
  assert.strictEqual(grantsRequestField(map, NOW + 1000 + D30), null);
  // A phone clock that runs ahead: the grant just issued is kept, or the question would come back for ever.
  assert.ok(parseIssuedGrant({ grant: G, grant_expires: NOW - 3600 }, NOW));
});

test('a newer grant for the same runner replaces the old one', () => {
  const map = withGrant(withGrant({}, 42, { grant: 'old.a', expires: NOW + 100 }, NOW), 42, { grant: 'new.b', expires: NOW + 200 }, NOW);
  assert.deepStrictEqual(grantsRequestField(map, NOW), { '42': 'new.b' });
});

test('malformed input never reaches the request (bad ids, types, over-long grants, junk storage)', () => {
  assert.strictEqual(parseIssuedGrant({ grant: 123, grant_expires: NOW + 1 }, NOW), null);
  assert.strictEqual(parseIssuedGrant({ grant: '', grant_expires: NOW + 1 }, NOW), null);
  assert.strictEqual(parseIssuedGrant({ grant: 'x'.repeat(MAX_GRANT_LENGTH + 1), grant_expires: NOW + 1 }, NOW), null);
  assert.strictEqual(parseIssuedGrant({ grant: G, grant_expires: 'soon' }, NOW), null);
  assert.strictEqual(parseIssuedGrant(null, NOW), null);
  assert.deepStrictEqual(withGrant({}, 0, { grant: G, expires: NOW + 1 }, NOW), {});
  assert.deepStrictEqual(withGrant({}, '12abc', { grant: G, expires: NOW + 1 }, NOW), {});
  assert.deepStrictEqual(pruneGrants('junk', NOW), {});
  assert.deepStrictEqual(pruneGrants([1, 2], NOW), {});
  assert.deepStrictEqual(pruneGrants({ '-1': { grant: G, expires: NOW + 1 }, '5': { grant: G, expires: NOW + 1 } }, NOW), { '5': { grant: G, expires: NOW + 1 } });
});

test(`at most ${MAX_GRANTS} grants (the server reads no more), latest-expiring kept`, () => {
  const raw: any = {};
  for (let i = 1; i <= MAX_GRANTS + 5; i++) raw[String(i)] = { grant: `g${i}`, expires: NOW + i };
  const field = grantsRequestField(pruneGrants(raw, NOW), NOW)!;
  assert.strictEqual(Object.keys(field).length, MAX_GRANTS);
  assert.ok(!('1' in field) && String(MAX_GRANTS + 5) in field);
});

// ── Wiring: the real files ───────────────────────────────────────────────────
const ROOT = path.resolve(process.env.GRANTS_TEST_ROOT || process.cwd());
const read = (rel: string) => {
  try { return fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8'); } catch { return ''; }
};

test('verify_tracking_password keeps the grant after a right password', () => {
  const s = read('services/followService.ts');
  assert.ok(/if \(verified\) await trackingGrantStore\.saveFromVerify\(customerAppId, json\.data\)/.test(s), 'grant not stored');
});

test('get_live_tracking_data sends tracking_grants only when there are any', () => {
  const s = read('services/liveTrackingService.ts');
  assert.ok(/const trackingGrants = await trackingGrantStore\.requestField\(\);\s*if \(trackingGrants\) \{\s*requestBody\.tracking_grants = trackingGrants;/.test(s), 'tracking_grants not sent / sent empty');
  const at = s.indexOf('requestBody.tracking_grants');
  assert.ok(at > 0 && at < s.indexOf('JSON.stringify(requestBody)'), 'set after the body is serialised');
});

test('tracking_locked: the first listed runner not yet answered; absent or malformed = nobody', () => {
  const next = (TG as any).nextLockedRunner;
  const none = () => false;
  assert.strictEqual(next([42, 7], none), 42);
  assert.strictEqual(next(['42', 7], (id: number) => id === 42), 7);
  assert.strictEqual(next([42], () => true), null);
  for (const v of [undefined, null, [], 'x', {}, [0, -1, 'a', null, 1.5]]) assert.strictEqual(next(v, none), null, JSON.stringify(v));
});

test('live map: asks the password again for a locked runner, once per visit, and reloads with the new grant', () => {
  const h = read('hooks/useLockedRunner.ts');
  assert.ok(/followService\.verifyTrackingPassword\(/.test(h) && !/console\./.test(h), 'verify call / no logging');
  assert.ok(/nextLockedRunner\(/.test(h));
  const s = read('screens/LiveTrackingScreen.tsx');
  const applied = s.indexOf('lastAppliedSeq.current = seq;');
  const offer = s.indexOf('lockedRunner.offer(response.data.tracking_locked, seq, missing.map(');
  assert.ok(applied > 0 && offer > applied, 'only an answer that is applied may ask');
  assert.ok(/<TrackingPasswordModal\s+visible=\{isFocused && lockedRunner\.id !== null\}/.test(s), 'sheet');
});

test('the map texts exist in en, fr and nl', () => {
  for (const l of ['en', 'fr', 'nl']) {
    const m = JSON.parse(read(`i18n/SettingScreen/${l}.json`)).passwordModal;
    assert.ok(m.mapSubtitle && m.mapSubtitle.includes('{{name}}') && m.mapSubtitleNoName && m.mapSubmit, l);
  }
});

test('too_many_attempts on the password sheet has its own message', () => {
  const s = read('hooks/useFollowManager.ts');
  assert.ok(/code === "too_many_attempts"\) \{[\s\S]{0,120}follower:error\.tooManyAttempts/.test(s));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
