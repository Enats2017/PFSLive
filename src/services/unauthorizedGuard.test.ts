/**
 * Cyber audit item 13 (app side): a 401 logs this phone out once, logout
 * revokes the token server-side, the password change sends current_password,
 * and login / device change explain too_many_attempts.
 *
 * Run (from the repo root):  npm run test:session-expiry
 * The first block tests the pure guard. The second reads the real files so the
 * wiring cannot drift back; point it at another checkout to see what an older
 * tree fails:  SESSION_TEST_ROOT=../PFSLive node .cardtest/services/unauthorizedGuard.test.js
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { bearerFromHeaders, createUnauthorizedHandler, createLoginResetGate, UnauthorizedDeps } from './unauthorizedGuard';

let passed = 0;
let failed = 0;
const pending: Promise<void>[] = [];
const queue: (() => Promise<void>)[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  queue.push(async () => {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (e: any) {
      failed++;
      console.log(`  FAIL ${name}\n       ${String(e?.message ?? e).split('\n')[0]}`);
    }
  });
}

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

function harness(opts: { stored?: string | null; live?: boolean } = {}) {
  const calls: string[] = [];
  let stored: string | null = opts.stored === undefined ? A : opts.stored;
  let live = !!opts.live;
  const deps: UnauthorizedDeps = {
    getStoredToken: async () => stored,
    isTrackingLive: async () => live,
    endLocalSession: async () => { calls.push('end'); stored = null; },
    goToLogin: () => { calls.push('login'); },
  };
  const h = createUnauthorizedHandler(deps);
  return { h, calls, setLive: (v: boolean) => { live = v; }, setStored: (v: string | null) => { stored = v; } };
}

console.log('\nunauthorizedGuard - pure');

test('bearerFromHeaders: user token from plain, lower-case and AxiosHeaders-like headers; none for a fan', () => {
  assert.strictEqual(bearerFromHeaders({ Authorization: `Bearer ${A}` }), A);
  assert.strictEqual(bearerFromHeaders({ authorization: `Bearer ${A}` }), A);
  assert.strictEqual(bearerFromHeaders({ get: (k: string) => (k === 'Authorization' ? `Bearer ${A}` : undefined) }), A);
  assert.strictEqual(bearerFromHeaders({ Authorization: 'Bearer null' }), null, '"Bearer null" (no login) is no session');
  assert.strictEqual(bearerFromHeaders({ Authorization: 'Bearer undefined' }), null);
  assert.strictEqual(bearerFromHeaders({ 'Content-Type': 'application/json' }), null);
  assert.strictEqual(bearerFromHeaders(undefined), null);
  assert.strictEqual(bearerFromHeaders({ Authorization: 'Bearer short-static-token' }), null, 'not an AuthToken (64 hex)');
});

test('a 401 with the stored token: one local logout, one navigation to the login', async () => {
  const { h, calls } = harness();
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, ['end', 'login']);
});

test('many 401s in flight with the same token: still once (no loop, no second navigation)', async () => {
  const { h, calls } = harness();
  h.notify(A); h.notify(A); h.notify(A);
  await h.settled();
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, ['end', 'login']);
});

test('no token / a fan request: nothing happens', async () => {
  const { h, calls } = harness({ stored: null });
  h.notify(null); h.notify(undefined); h.notify('null');
  await h.settled();
  assert.deepStrictEqual(calls, []);
});

test('an old reply after a NEW login never logs the new session out', async () => {
  const { h, calls } = harness({ stored: B });
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, []);
});

test('token already wiped by the screen\'s own handler: still logged out + sent to the login', async () => {
  const { h, calls } = harness({ stored: null });
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, ['end', 'login']);
});

test('live tracking keeps its session (HomeScreen rule); a 401 after the race is handled', async () => {
  const { h, calls, setLive } = harness({ live: true });
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, [], 'mid-race 401 must not wipe the token');
  setLive(false);
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, ['end', 'login']);
});

test('explicit logout (markEnded): its own logout_api 401 is no session expiry', async () => {
  const { h, calls } = harness();
  h.markEnded(A);
  h.notify(A);
  await h.settled();
  assert.deepStrictEqual(calls, []);
});

test('settled() waits for the logout started by a 401 (pending Connect saved after it)', async () => {
  const order: string[] = [];
  const h = createUnauthorizedHandler({
    getStoredToken: async () => A,
    isTrackingLive: async () => false,
    endLocalSession: async () => { await new Promise((r) => setTimeout(r, 20)); order.push('cleared'); },
    goToLogin: () => {},
  });
  h.notify(A);
  await h.settled();
  order.push('saved');
  assert.deepStrictEqual(order, ['cleared', 'saved']);
});

test('a failing logout step never throws out of notify', async () => {
  const h = createUnauthorizedHandler({
    getStoredToken: async () => { throw new Error('keystore'); },
    isTrackingLive: async () => false,
    endLocalSession: async () => {},
    goToLogin: () => {},
  });
  h.notify(A);
  await h.settled();
});

test('login reset gate: one reset per burst, again after the window', () => {
  const g = createLoginResetGate(2000);
  assert.strictEqual(g.tryClaim(10_000), true);
  assert.strictEqual(g.tryClaim(10_050), false, 'second handler 50 ms later');
  assert.strictEqual(g.tryClaim(12_001), true);
});

// ── Wiring: the real files ───────────────────────────────────────────────────
const ROOT = path.resolve(process.env.SESSION_TEST_ROOT || process.cwd());
const read = (rel: string) => {
  try { return fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8'); } catch { return ''; }
};
const between = (s: string, from: string, to: string) => {
  const i = s.indexOf(from);
  return i < 0 ? '' : s.slice(i, s.indexOf(to, i + from.length) >>> 0);
};

test('api.ts reports a 401 from BOTH the apiClient instance and the default axios instance', () => {
  const s = read('services/api.ts');
  assert.ok(/function reportUnauthorized[\s\S]*status === 401[\s\S]*notifyUnauthorized\(bearerFromHeaders\(error\.config\?\.headers\)\)/.test(s), 'no 401 reporter');
  assert.ok(/axios\.interceptors\.response\.use\(undefined, \(error\) => \{\s*reportUnauthorized\(error\)/.test(s), 'direct axios callers (authService, HomeScreen) not covered');
  assert.ok(/this\.client\.interceptors\.response\.use\([\s\S]*reportUnauthorized\(error\)/.test(s), 'apiClient not covered');
});

test('settingsService (fetch) reports its 401', () => {
  assert.ok(/status === 401\) notifyUnauthorized\(token\)/.test(read('services/settingsService.ts')));
});

test('the 401 logout goes through AuthContext logout (AppNavigator registers it)', () => {
  const nav = read('navigation/AppNavigator.tsx');
  assert.ok(/setSessionEndedHandler\(\{\s*logout,/.test(nav), 'not registered');
  assert.ok(/resetToLogin: \(\) => \{\s*if \(navigationRef\.isReady\(\)\)/.test(nav), 'no navigation for the 401 logout');
  const se = read('services/sessionExpiry.ts');
  const end = between(se, 'endLocalSession:', 'goToLogin:');
  assert.ok(end.indexOf('tokenService.removeToken()') >= 0 && end.indexOf('handlers.logout()') > end.indexOf('removeToken'), 'token not wiped before the logout');
  assert.ok(!/navigation\/|@react-navigation/.test(se), 'api.ts → sessionExpiry must stay free of React Navigation (node harnesses)');
  assert.ok(/'@PFSLive:trackingParams'/.test(se) && /trackingLifecycle\.isStarting\(\)/.test(se), 'live-tracking exemption missing');
});

test('screens that save a Connect after their logout wait for the 401 logout first', () => {
  for (const f of ['services/useRegistrationHandler.ts', 'screens/EventDetails/ParticipantResult.tsx']) {
    const s = read(f);
    const w = s.indexOf('await unauthorizedSettled()');
    const save = s.indexOf('await savePendingRegistration(');
    assert.ok(w > 0 && save > w, `${f}: save before the 401 logout is done`);
    assert.ok(/if \(claimLoginReset\(\)\) navigation\.reset\(/.test(s), `${f}: second navigation`);
  }
  assert.ok(/if \(claimLoginReset\(\)\) navigation\.reset\(/.test(read('hooks/useSessionExpired.ts')), 'useSessionExpired: second navigation');
});

test('authService.logout revokes server-side first (best effort), then logs out locally', () => {
  const s = read('services/authService.ts');
  const l = between(s, 'async logout(): Promise<void> {', 'async forgotPassword(');
  const mark = l.indexOf('markSessionEnded(token)');
  const post = l.indexOf('API_CONFIG.ENDPOINTS.LOGOUT');
  const wipe = l.indexOf('tokenService.removeToken()');
  assert.ok(mark > 0 && post > mark && wipe > post, 'order: mark, logout_api, wipe');
  assert.ok(/catch \(error\) \{[\s\S]*logging out locally anyway/.test(l), 'a failed logout_api must not stop the local logout');
  assert.ok(/LOGOUT: "\/logout_api\.php"/.test(read('constants/config.ts')), 'endpoint not in API_CONFIG');
});

test('password change sends current_password and shows current_password_incorrect / too_many_attempts', () => {
  const hook = read('hooks/Useeditprofile.ts');
  assert.ok(/passwordNeeded\(effective\) && \{ current_password: effective\.currentPassword \}/.test(hook), 'current_password not sent');
  assert.ok(/current_password_incorrect: 'currentPassword'/.test(hook) && /too_many_attempts: 'currentPassword'/.test(hook), 'field errors not mapped');
  assert.ok(/passwordNeeded\(candidate\) && !candidate\.currentPassword/.test(hook), 'no client check for an empty current password');
  assert.ok(!/tokenService/.test(hook), 'the hook must not touch the token: this phone stays logged in');
  const screen = read('screens/AuthScreens/EditProfileScreen.tsx');
  assert.ok(/value=\{form\.currentPassword\}/.test(screen) && /errorMessage=\{errors\.currentPassword\}/.test(screen), 'no current-password field');
});

test('a new e-mail address needs the current password too (else: change it, confirm in the own mailbox, Forgot password)', () => {
  const { needsCurrentPassword } = require('./authFlowGuards');
  const f = (password: string, email: string, saved: string | undefined) => needsCurrentPassword({ password, email }, saved);
  assert.strictEqual(f('', 'new@example.test', 'old@example.test'), true, 'new address');
  assert.strictEqual(f('', ' Old@Example.test ', 'old@example.test'), false, 'same address');
  assert.strictEqual(f('secret', 'old@example.test', 'old@example.test'), true, 'new password');
  assert.strictEqual(f('', 'x@example.test', undefined), false, 'profile not loaded');
  const screen = read('screens/AuthScreens/EditProfileScreen.tsx');
  assert.ok(/if \(emailChangeReady && form\.currentPassword\)/.test(screen), 'the confirm popup must wait for the password');
  assert.strictEqual((screen.match(/\{(!?)emailDirty && currentPasswordField\}/g) || []).length, 2, 'field next to the e-mail while that changes, else with the new password');
});

test('a missing or wrong current password is also said near Save (the field is higher up)', () => {
  const { currentPasswordErrorCode } = require('./authFlowGuards');
  assert.strictEqual(currentPasswordErrorCode(['email_invalid', 'current_password_incorrect']), 'current_password_incorrect');
  assert.strictEqual(currentPasswordErrorCode(['too_many_attempts']), 'too_many_attempts');
  assert.strictEqual(currentPasswordErrorCode(['current_password_required_email']), 'current_password_required_email');
  assert.strictEqual(currentPasswordErrorCode(['email_invalid']), null);
  assert.strictEqual(currentPasswordErrorCode(undefined), null);
  const screen = read('screens/AuthScreens/EditProfileScreen.tsx');
  assert.ok(/currentPasswordErrorCode\(result\.fieldErrors\)[\s\S]{0,200}toastError\(/.test(screen), 'screen stays silent');
  assert.ok(/fieldErrors: missingPassword \? \[missingPassword\] : undefined/.test(read('hooks/Useeditprofile.ts')), 'the local check reports no code');
});

test('Cancel of a waiting e-mail sends only the cancel flag: no password needed, nothing else saved, typed edits stay', async () => {
  // The real hook on a minimal React (state in slots, one render), the API stubbed.
  const Mod = require('module');
  const orig = Mod._load;
  const slots: any[] = []; let i = 0; const sent: any[] = [];
  const react = {
    useState: (v: any) => { const k = i++; if (!(k in slots)) slots[k] = v; return [slots[k], (n: any) => { slots[k] = typeof n === 'function' ? n(slots[k]) : n; }]; },
    useRef: (v: any) => { const k = i++; if (!(k in slots)) slots[k] = { current: v }; return slots[k]; },
    useCallback: (f: any) => f, useMemo: (f: any) => f(), useEffect: () => {},
  };
  Mod._load = function (r: string, ...a: any[]) {
    if (r === 'react') return { __esModule: true, default: react, ...react };
    if (r === 'react-i18next') return { useTranslation: () => ({ t: (k: string) => k }) };
    if (/i18n$/.test(r)) return { getCurrentLanguageId: () => 1 };
    if (/Editprofileservice$/.test(r)) return { ValidationError: class extends Error {}, editProfileApi: async (p: any, pic: any) => { sent.push([p, pic]); return { message: 'profile_updated', profile: {} }; } };
    if (/CountrySelector$|profileServices$/.test(r)) return {};
    return orig.call(this, r, ...a);
  };
  try {
    const ts = require('typescript');
    const m: any = { exports: {} };
    const file = path.join(ROOT, 'src/hooks/Useeditprofile.ts');
    const js = ts.transpileModule(read('hooks/Useeditprofile.ts'), { compilerOptions: { module: 'commonjs', target: 'es2019', esModuleInterop: true } }).outputText;
    const local = (r: string) => (/services\/(authFlowGuards)$/.test(r) ? require('./authFlowGuards')
      : /authValidation$/.test(r) ? { ageFromDob: () => 30, needsParentConsent: () => false } : Mod._load(r, module, false));
    new Function('module', 'exports', 'require', '__filename', js)(m, m.exports, local, file);
    const render = () => { i = 0; return m.exports.useEditProfile({ email: 'old@example.test' }); };
    const h = render();
    h.applyDraft({ firstname: 'Typed' }); h.setField('password', 'new-one'); h.setField('confirmPassword', 'new-one');
    h.setPicture({ uri: 'file:///p.jpg', name: 'p.jpg', type: 'image/jpeg' });
    const r = await render().submit(undefined, { cancelEmailChange: true });
    assert.strictEqual(r.ok, true, 'refused: ' + JSON.stringify(r.fieldErrors));
    assert.deepStrictEqual(sent, [[{ cancel_email_change: '1' }, undefined]]);
    const after = render();
    assert.strictEqual(after.form.firstname, 'Typed'); assert.strictEqual(after.form.password, 'new-one');
    assert.ok(after.picture, 'the chosen photo is dropped');
  } finally { Mod._load = orig; }
  const screen = read('screens/AuthScreens/EditProfileScreen.tsx');
  const c = screen.slice(screen.indexOf('const handleCancelPending'), screen.indexOf('const avatarUri'));
  assert.ok(/setPendingCancelled\(true\)/.test(c) && !/loadProfile\(\)/.test(c), 'a reload would wipe the typed edits');
});

test('login and device change explain too_many_attempts', () => {
  const s = read('screens/AuthScreens/LoginScreen.tsx');
  const n = (s.match(/case 'too_many_attempts':[\s\S]{0,200}login:errors\.tooManyAttempts/g) || []).length;
  assert.strictEqual(n, 2, 'login + device change');
});

test('every new string exists in en, fr and nl', () => {
  const keys: [string, string[]][] = [
    ['i18n/LoginScreen', ['errors.tooManyAttemptsTitle', 'errors.tooManyAttempts']],
    ['i18n/ProfileScreen', ['labels.current_password', 'validation.current_password_required', 'validation.current_password_required_email', 'validation.current_password_incorrect', 'validation.too_many_attempts']],
    ['i18n/FollowerEvent', ['error.tooManyAttempts']],
  ];
  for (const [dir, ks] of keys) {
    for (const lang of ['en', 'fr', 'nl']) {
      const j = JSON.parse(read(`${dir}/${lang}.json`) || '{}');
      for (const k of ks) {
        const v = k.split('.').reduce((o: any, p) => (o ? o[p] : undefined), j);
        assert.ok(typeof v === 'string' && v.length > 0, `${dir}/${lang}.json: ${k}`);
      }
    }
  }
});

(async () => {
  for (const run of queue) await run();
  await Promise.all(pending);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
