// Cyber audit, app side (2026-12-24).   node tests/security/app.test.js
// Runs the REAL files (TypeScript transpiled in memory, native modules stubbed). Tests of what
// ends up in a build live next to this file: native_config.test.js and bundle.test.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r/g, '');
const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function load(file, stubs = {}, globals = {}) {
  const js = ts.transpileModule(read(file), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => {
    if (id in stubs) return stubs[id];
    if (id.startsWith('.')) {
      const base = path.posix.join(path.posix.dirname(file), id);
      const hit = [base + '.ts', base + '.tsx'].find((p) => fs.existsSync(path.join(ROOT, p)));
      if (hit) return load(hit, stubs, globals);
    }
    throw new Error(`unstubbed import ${id} in ${file}`);
  };
  const names = Object.keys(globals);
  new Function('module', 'exports', 'require', ...names, js)(mod, mod.exports, req, ...names.map((n) => globals[n]));
  return mod.exports;
}

const configWith = (env, dev = false) => load('src/constants/config.ts', {
  'expo-application': { nativeApplicationVersion: '1.0.11' },
  'expo-secure-store': {},
  'react-native': { Platform: { OS: 'android' } },
  '@react-native-async-storage/async-storage': { default: {} },
  '../services/tokenService': { tokenService: { getToken: async () => null } },
  '../services/deviceIdStore': {},
}, { process: { env }, __DEV__: dev, console: { log() {}, warn() {}, error() {} } });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ── API base URL / debug flag ───────────────────────────────────────────────
test('config: a release bundle without EXPO_PUBLIC_API_URL never falls back to an http LAN host', () => {
  const { API_CONFIG } = configWith({ EXPO_PUBLIC_ENV: 'production' });
  assert.ok(!/^http:/i.test(API_CONFIG.BASE_URL), `BASE_URL is ${API_CONFIG.BASE_URL}`);
});
test('config: production refuses a cleartext API URL, development may use one', () => {
  const url = 'http://10.0.0.5/shop/api';
  assert.strictEqual(configWith({ EXPO_PUBLIC_ENV: 'production', EXPO_PUBLIC_API_URL: url }).API_CONFIG.BASE_URL, '');
  assert.strictEqual(configWith({ EXPO_PUBLIC_ENV: 'development', EXPO_PUBLIC_API_URL: url }, true).API_CONFIG.BASE_URL, url);
  const live = 'https://shop.example/api';
  assert.strictEqual(configWith({ EXPO_PUBLIC_ENV: 'production', EXPO_PUBLIC_API_URL: live }).API_CONFIG.BASE_URL, live);
});
test('config: DEBUG is off when EXPO_PUBLIC_ENV is missing or unknown (fail closed)', () => {
  for (const e of [undefined, '', 'prod', 'production']) {
    assert.strictEqual(configWith({ EXPO_PUBLIC_ENV: e }).API_CONFIG.DEBUG, false, String(e));
  }
  assert.strictEqual(configWith({ EXPO_PUBLIC_ENV: 'development' }).API_CONFIG.DEBUG, true);
  assert.strictEqual(configWith({ EXPO_PUBLIC_ENV: 'preview' }).API_CONFIG.DEBUG, true);
});
test('source: no static API token variable and no private-network host in the app source', () => {
  const walk = (d) => fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${d}/${e.name}`) : /\.tsx?$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [`${d}/${e.name}`] : []);
  const bad = [...walk('src'), 'App.tsx', 'index.ts'].filter((f) =>
    /EXPO_PUBLIC_API_TOKEN|https?:\/\/(192\.168|10\.\d|172\.(1[6-9]|2\d|3[01])\.)/.test(code(f)));
  assert.deepStrictEqual(bad, []);
});

// ── Release logging ─────────────────────────────────────────────────────────
test('release: every console method is silent (Hermes store builds are not minified, so drop_console does not run)', () => {
  const first = code('index.ts').match(/import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/)[1];
  assert.strictEqual(first, './src/utils/silenceConsole', 'must be the first import of the entry file');
  const run = (env, dev) => {
    const seen = [];
    const c = {};
    for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace']) c[m] = () => seen.push(m);
    load('src/utils/silenceConsole.ts', {}, { console: c, __DEV__: dev, process: { env: { EXPO_PUBLIC_ENV: env } } });
    for (const m of Object.keys(c)) c[m]('x');
    return seen.length;
  };
  assert.strictEqual(run('production', false), 0);
  assert.strictEqual(run(undefined, false), 0, 'unknown environment fails closed');
  assert.strictEqual(run('preview', false), 6, 'internal test builds keep their logs');
  assert.strictEqual(run('production', true), 6, 'a dev bundle keeps its logs');
});
test('the profile and the Apple verify answer are never logged outside debug', () => {
  assert.ok(!/JSON\.stringify\(profile/.test(code('src/services/profileServices.ts')), 'whole profile logged');
  assert.ok(!/console\.log\([^\n]*JSON\.stringify\(response/.test(code('src/services/appleverifyservice.ts')), 'verify answer logged');
});

// ── Links ───────────────────────────────────────────────────────────────────
const deepLink = () => load('src/utils/deepLink.ts', {
  '../navigation/navigationRef': { navigationRef: { isReady: () => true } },
  '../constants/config': { API_CONFIG: { DEBUG: false } },
});
test('GPX open: only a file the system handed over, never a URL from a web page', () => {
  const { sharedGpxFromUrl } = deepLink();
  assert.deepStrictEqual(sharedGpxFromUrl('file:///Inbox/my%20run.gpx'), { uri: 'file:///Inbox/my%20run.gpx', fileName: 'my run.gpx' });
  for (const u of ['exp+livio://evil.example/x.gpx', 'eu.passionforsports.livio://x/y.gpx', 'https://evil.example/x.gpx',
    'livio://event?event_name=a.gpx', 'file:///Inbox/run.pdf', '', undefined]) {
    assert.strictEqual(sharedGpxFromUrl(u), null, String(u));
  }
  assert.strictEqual(sharedGpxFromUrl('file:///Inbox/50%.gpx').fileName, '50%.gpx', 'a bad escape must not throw');
  assert.ok(/sharedGpxFromUrl\(url\)/.test(code('App.tsx')), 'App.tsx does not use it');
});
test('Android share: only content:// from another app (a file:// path could name our own private files)', () => {
  const { isSharedContentUri } = deepLink();
  assert.strictEqual(isSharedContentUri('content://com.whatsapp.provider.media/item/1'), true);
  assert.strictEqual(isSharedContentUri('content://eu.passionforsports.livio.SharingFileProvider/cache/Trail%20Route.gpx'), true, 'a route downloaded in Livio');
  assert.strictEqual(isSharedContentUri('content://eu.passionforsports.livio.SharingFileProvider/cache/Marathon%20incl..gpx'), true, 'a distance name ending in a dot');
  for (const u of ['content://eu.passionforsports.livio.SharingFileProvider/x/..%2f..%2fdatabases/RKStorage.gpx', 'file:///data/data/eu.passionforsports.livio/databases/RKStorage', 'https://evil.example/x.gpx',
    'content://eu.passionforsports.livio.FileSystemFileProvider/x', 'content://%65u.passionforsports.livio.FileSystemFileProvider/x/a.json',
    'content://0%40eu.passionforsports.livio.provider/x', 'content://eu.passionforsports.livio.SharingFileProvider/a/../b.gpx', 'content://0@EU.passionforsports.livio.provider/x', '', null]) {
    assert.strictEqual(isSharedContentUri(u), false, String(u));
  }
  assert.ok(/isSharedContentUri\(result\.uri\)/.test(code('App.tsx')), 'App.tsx does not check the shared uri');
  assert.ok(/uri\.scheme != "content"/.test(read('plugins/withGpxShareIntent.js')), 'MainActivity takes any scheme');
});
test('URLs from the API are opened only when they are what they should be', () => {
  const { isWebUrl, isHttpsUrl, isStoreUrl } = load('src/utils/safeUrl.ts');
  assert.ok(isStoreUrl('https://apps.apple.com/app/6778751874'));
  assert.ok(isStoreUrl('https://play.google.com/store/apps/details?id=eu.passionforsports.livio'));
  for (const u of ['http://play.google.com/store', 'https://play.google.com.evil.example/x', 'https://play.google.com@evil.example/x',
    'https://evil.example/play.google.com', 'https://evil.example\\@play.google.com/', 'intent://x#Intent;end', 'javascript:alert(1)', '']) {
    assert.strictEqual(isStoreUrl(u), false, u);
  }
  assert.ok(isHttpsUrl('https://my.liviolive.com/index.php?route=account/privacy_policy/deletion_request'));
  assert.strictEqual(isHttpsUrl('http://my.liviolive.com/'), false);
  assert.ok(isWebUrl('http://club.example/inscription?x=1') && isWebUrl('https://club.example'));
  for (const u of ['tel:0900', 'file:///x', 'livio://event?product_app_id=1', 'intent://x', 'https://', ' ', null]) assert.strictEqual(isWebUrl(u), false, String(u));
  assert.ok(/isStoreUrl\(/.test(code('src/services/versionService.ts')), 'openStore');
  assert.ok(/isHttpsUrl\(/.test(code('src/screens/SettingScreen/UserTrackingSettings.tsx')), 'account deletion link');
  assert.ok(/webUrlToOpen\(/.test(code('src/screens/EventDetails/DistanceTab.tsx')), 'register link');
});
test('registration link: &amp; from the API is opened as &, and only http(s) opens', () => {
  const { webUrlToOpen } = load('src/utils/safeUrl.ts');
  const plain = 'https://club.example/inscription?a=1&b=2&c=3';
  assert.strictEqual(webUrlToOpen(plain), plain);
  assert.strictEqual(webUrlToOpen('https://club.example/inscription?a=1&amp;b=2&amp;c=3'), plain);
  assert.strictEqual(webUrlToOpen(' http://club.example/x '), 'http://club.example/x');
  for (const u of ['tel:0900', 'intent://x?a=1&amp;b=2', 'javascript:alert(1)', 'https://a&amp;@evil.example/', '', null, undefined]) assert.strictEqual(webUrlToOpen(u), null, String(u));
  const h = code('src/screens/EventDetails/DistanceTab.tsx');
  const body = h.slice(h.indexOf('const handleExternalRegister'), h.indexOf('const handleExternalRegister') + 260);
  assert.ok(/const target = webUrlToOpen\(url\);\s*if \(!target\) return;[^\n]*\s*Linking\.openURL\(target\)/.test(body), 'DistanceTab opens the raw link');
});
test('a push without a valid race id opens nothing', () => {
  const s = code('src/screens/HomeScreen.tsx');
  const body = s.slice(s.indexOf('const navigateToResultDetails'), s.indexOf("if (trackingSource === 'gps')"));
  assert.ok(/positiveInt\(String\(data\.race_id/.test(body), 'race_id from the push is not validated');
});

// ── Session on the raw-fetch call ───────────────────────────────────────────
test('verify_tracking_password: a 401 ends the session like every other authenticated call', async () => {
  const token = 'a'.repeat(64);
  const seen = [];
  const { followService } = load('src/services/followService.ts', {
    '../constants/config': { API_CONFIG: { DEBUG: false, ENDPOINTS: {} }, getApiEndpoint: () => 'https://x/y' },
    './tokenService': { tokenService: { getToken: async () => token } },
    '../services/tokenService': { tokenService: { getToken: async () => token } },
    './trackingGrantStore': { trackingGrantStore: { saveFromVerify: async () => {} } },
    './sessionExpiry': { notifyUnauthorized: (t) => seen.push(t) },
  }, { fetch: async () => ({ status: 401, ok: false, json: async () => ({ success: false, error: 'unauthorized' }) }), __DEV__: false });
  await assert.rejects(followService.verifyTrackingPassword(7, 'x'), /unauthorized/);
  assert.deepStrictEqual(seen, [token]);
});

test('the live-tracking password and grants are never logged', () => {
  assert.ok(!/console\.\w+\([^\n]*(body|json)\b/i.test(code('src/services/settingsService.ts')), 'settings body / answer logged');
  assert.ok(!/console\.\w+\([^\n]*requestBody\s*\)/.test(code('src/services/liveTrackingService.ts')), 'live tracking request logged');
  assert.ok(!/console\.\w+\([^)]*\b(json|response|password|grant)\b\s*[,)]/.test(code('src/services/followService.ts')), 'password check answer logged');
});
const grantStorage = () => {
  const store = new Map();
  const AS = { getItem: async (k) => store.get(k) ?? null, setItem: async (k, v) => { store.set(k, v); }, removeItem: async (k) => { store.delete(k); }, multiRemove: async (ks) => ks.forEach((k) => store.delete(k)) };
  return { store, AS };
};
const GRANTS = '@PFSLive:trackingGrants';
test('grants: dropped for one runner, or all at once; also while the first read is still running', async () => {
  const { store, AS } = grantStorage();
  const later = Math.floor(Date.now() / 1000) + 3600;
  store.set(GRANTS, JSON.stringify({ 7: { grant: 'a.b', expires: later }, 8: { grant: 'c.d', expires: later } }));
  const { trackingGrantStore: g } = load('src/services/trackingGrantStore.ts', { '@react-native-async-storage/async-storage': { __esModule: true, default: AS } });
  await g.drop(7);
  assert.deepStrictEqual(await g.requestField(), { 8: 'c.d' });
  assert.deepStrictEqual(Object.keys(JSON.parse(store.get(GRANTS))), ['8']);
  await g.clear();
  assert.strictEqual(await g.requestField(), null);
  assert.ok(!store.has(GRANTS));
  store.set(GRANTS, JSON.stringify({ 9: { grant: 'e.f', expires: later } }));
  const { trackingGrantStore: h } = load('src/services/trackingGrantStore.ts', { '@react-native-async-storage/async-storage': { __esModule: true, default: AS } });
  await Promise.all([h.requestField(), h.clear()]);
  assert.strictEqual(await h.requestField(), null, 'a read in flight brought them back');
});
test('private follows without a grant: only with the switch on, partner event, runner sending; one call per 5 min', async () => {
  const none = new Set(); const calls = []; let rows = []; let grants = {}; let fail = false; let now = 1e12;
  const RealNow = Date.now; Date.now = () => now;
  try {
    const { privateFollowsWithoutGrant } = load('src/services/privateFollows.ts', {
      './favourites': { favouritesApi: { getFavourites: async (p) => { calls.push(p); if (fail) throw new Error('offline'); return { favourites: rows, pagination: { page: 1, total_pages: 1 } }; } } },
      './trackingGrantStore': { trackingGrantStore: { has: async (id) => !!grants[id], hasNoPassword: async (id) => none.has(id) } },
    });
    const ask = (o = {}) => privateFollowsWithoutGrant({ locked: [], productAppId: 31, isCustomEvent: false, followedIds: [42, 7], followsKey: 'a', selfId: 5, ...o });
    const row = (id, x = {}) => ({ customer_app_id: id, password_protected: 1, live_tracking_activated: 1, participant_status: 'in_progress', name: 'R' + id, ...x });
    rows = [row(42), row(7, { password_protected: 0 }), row(5), row(8, { live_tracking_activated: 0 }), row(9, { participant_status: 'finished' }), row(null)];
    const ids = (l) => l.map((r) => r.id);
    assert.deepStrictEqual([...ids(await ask({ locked: undefined }))], [], 'switch off');
    assert.deepStrictEqual([...ids(await ask({ isCustomEvent: true }))], [], 'custom event: another id space');
    assert.deepStrictEqual([...ids(await ask({ followedIds: [], hasBibs: false }))], []);
    assert.strictEqual(calls.length, 0, 'no call at all in those cases');
    const first = await ask();
    assert.deepStrictEqual([ids(first)[0], first.length, first[0].name], [42, 1, 'R42']);
    await ask(); await ask(); assert.strictEqual(calls.length, 1, 'not on every refresh of the map');
    none.add(42); assert.strictEqual((await ask()).length, 0, 'no password exists: do not ask'); none.clear();
    grants = { 42: 1 }; assert.strictEqual((await ask()).length, 0, 'unlocked: gone without a new call');
    grants = {}; now += 5 * 60000 + 1; await ask(); assert.strictEqual(calls.length, 2, 'a runner may start later');
    await ask({ followsKey: 'b' }); assert.strictEqual(calls.length, 3, 'follows changed');
    grants = { 42: 1, 7: 1 }; now += 6 * 60000; await ask({ followsKey: 'b' }); assert.strictEqual(calls.length, 3, 'every follow has a grant');
    grants = {}; fail = true;
    assert.deepStrictEqual([...ids(await ask({ followsKey: 'b' }))], [42], 'a failed refresh keeps the open question');
    now += 30000; assert.strictEqual((await ask({ followsKey: 'b' })).length, 1); assert.strictEqual(calls.length, 4);
    assert.strictEqual((await ask({ followsKey: 'c' })).length, 0, 'offline: never throws');
    await ask({ followsKey: 'c' }); assert.strictEqual(calls.length, 5, 'nor hammers');
  } finally { Date.now = RealNow; }
});
test('live map: a locked runner is asked once; not again by an older answer, after closing, or by a check that ends late', async () => {
  // A minimal React: state and refs kept in slots, the hook re-run by hand.
  const slots = []; let at = 0;
  const React = {
    useState: (v) => { const i = at++; if (!(i in slots)) slots[i] = v; return [slots[i], (n) => { slots[i] = typeof n === 'function' ? n(slots[i]) : n; }]; },
    useRef: (v) => { const i = at++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
    useCallback: (f) => { at++; return f; },
  };
  let answer; let seq = 5; let reloads = 0; const asked = []; const toasts = [];
  const { useLockedRunner } = load('src/hooks/useLockedRunner.ts', {
    react: React, '../../utils/toast': { toastError: (m) => toasts.push(m) },
    '../services/followService': { followService: { verifyTrackingPassword: (id, pw) => { asked.push([id, pw]); return answer(); } } },
  });
  const hook = () => { at = 0; return useLockedRunner((k) => k, () => seq, () => { reloads++; }); };
  hook().offer(undefined, 5); assert.strictEqual(hook().id, null, 'switch off');
  hook().offer([42, 7], 5); assert.strictEqual(hook().id, 42);
  await hook().submit('  '); assert.strictEqual(hook().error, 'follower:error.passwordRequired');
  answer = async () => { throw new Error('wrong_password'); };
  await hook().submit('nope'); assert.deepStrictEqual([hook().id, hook().error, hook().isVerifying], [42, 'follower:error.wrongPassword', false]);
  answer = async () => { throw new Error('too_many_attempts'); };
  await hook().submit('nope'); assert.strictEqual(hook().error, 'follower:error.tooManyAttempts');
  answer = async () => true; seq = 8;
  await hook().submit(' right ');
  assert.deepStrictEqual([hook().id, reloads, asked[2]], [null, 1, [42, 'right']]);
  hook().offer([42], 8); assert.strictEqual(hook().id, null, 'an answer from before the new grant');
  hook().offer([42], 9); assert.strictEqual(hook().id, 42, 'locked again later (password changed): ask');
  let finish; answer = () => new Promise((r) => { finish = () => r(true); });
  const running = hook().submit('right'); hook().close();
  hook().offer([42, 7], 10); assert.strictEqual(hook().id, 7, 'closed: not asked again, the next runner is');
  finish(); await running;
  assert.deepStrictEqual([hook().id, reloads], [7, 1], 'the late check touched the next sheet');
  hook().offer([7], 11); assert.strictEqual(hook().id, 7, 'still locked: stays');
  hook().offer([], 12); assert.strictEqual(hook().id, null, 'no longer listed (unfollowed): the question goes');
  hook().offer([7], 13); assert.strictEqual(hook().id, 7, 'and was not marked as answered');
  answer = () => new Promise((r) => { finish = () => r(true); });
  const busy = hook().submit('right'); hook().offer(undefined, 14); assert.strictEqual(hook().id, 7, 'not while its check runs');
  finish(); await busy; assert.strictEqual(hook().id, null);
  hook().offer([7], 99); assert.strictEqual(hook().id, 7);
  answer = async () => { throw new Error('wrong_password'); };
  await hook().submit('nope'); assert.strictEqual(hook().error, 'follower:error.wrongPassword');
  hook().offer([11], 99); assert.deepStrictEqual([hook().id, hook().error], [11, ''], "the previous runner's error");
  const modal = code('src/components/TrackingPasswordModal.tsx');
  assert.ok(/useEffect\(\(\) => \{ setPassword\(''\); \}, \[runnerId\]\);/.test(modal) && /runnerId=\{lockedRunner\.id\}/.test(code('src/screens/LiveTrackingScreen.tsx')), "the previous runner's password stays in the field");
  answer = async () => true; hook().close();
  hook().offer([], 100, [9]); assert.strictEqual(hook().id, 9, 'private and never unlocked on this phone');
  await hook().submit('right'); hook().offer([], 200, [9]);
  assert.strictEqual(hook().id, null, 'a right password without a grant must not ask for ever');
  const s = code('src/screens/LiveTrackingScreen.tsx');
  assert.ok(/if \(focusedRef\.current && lastAppliedSeq\.current === seq\) lockedRunner\.offer\(/.test(s), 'asks under another screen / for an old answer');
});
test('live map: an answer to an older grant, or for a runner unfollowed since, asks nothing', async () => {
  const { AS } = grantStorage();
  const { trackingGrantStore: g } = load('src/services/trackingGrantStore.ts', { '@react-native-async-storage/async-storage': { __esModule: true, default: AS } });
  const give = (id, grant) => g.saveFromVerify(id, { grant, grant_expires: Math.floor(Date.now() / 1000) + 60 });
  await give(42, 'old.a'); await give(7, 'x.y');
  const sent = await g.requestField();
  assert.deepStrictEqual([...await g.stillLocked([42, '7', 9, null], sent)], [42, 7], 'only grants this request sent');
  await give(42, 'new.b');
  assert.deepStrictEqual([...await g.stillLocked([42, 7], sent)], [7], 'password given meanwhile');
  await g.drop(7);
  assert.deepStrictEqual([...await g.stillLocked([42, 7], sent)], [], 'unfollowed meanwhile');
  assert.deepStrictEqual([...await g.stillLocked([42], null)], [], 'nothing sent');
  const s = code('src/services/liveTrackingService.ts');
  assert.ok(/if \(Array\.isArray\(data\.data\?\.tracking_locked\)\) \{\s*data\.data\.tracking_locked = await trackingGrantStore\.stillLocked\(data\.data\.tracking_locked, trackingGrants\);/.test(s), 'absent (switch off) must stay absent');
});
test('password_not_configured: the grant goes and the runner is not asked for, until a password works', async () => {
  const { AS } = grantStorage(); const RealNow = Date.now; let now = RealNow(); Date.now = () => now;
  try {
    const { trackingGrantStore: g } = load('src/services/trackingGrantStore.ts', { '@react-native-async-storage/async-storage': { __esModule: true, default: AS } });
    let body = { success: false, error: 'password_not_configured' };
    const { followService } = load('src/services/followService.ts', {
      '../constants/config': { API_CONFIG: { ENDPOINTS: {}, TIMEOUT: 1 }, getApiEndpoint: () => 'x' },
      './tokenService': { tokenService: { getToken: async () => 't' } }, './trackingGrantStore': { trackingGrantStore: g },
      './sessionExpiry': { notifyUnauthorized() {} },
      '../utils/fetchWithTimeout': { fetchWithTimeout: async () => ({ status: 200, json: async () => body }) },
    }, { __DEV__: false });
    const grant = { verified: 1, grant: 'a.b', grant_expires: Math.floor(now / 1000) + 60 };
    await g.saveFromVerify(42, grant); await g.saveFromVerify(7, grant);
    await assert.rejects(followService.verifyTrackingPassword(42, 'x'), /password_not_configured/);
    assert.deepStrictEqual([await g.has(42), await g.has(7), await g.hasNoPassword(42), await g.hasNoPassword(7)], [false, true, true, false]);
    now += 3600001; assert.strictEqual(await g.hasNoPassword(42), false, 'they may set one later');
    await assert.rejects(followService.verifyTrackingPassword(42, 'x')); body = { success: true, data: grant };
    await followService.verifyTrackingPassword(42, 'x');
    assert.deepStrictEqual([await g.has(42), await g.hasNoPassword(42)], [true, false]);
    body = { success: false, error: 'wrong_password' };
    await assert.rejects(followService.verifyTrackingPassword(42, 'x')); assert.strictEqual(await g.has(42), true, 'a typo keeps the grant');
  } finally { Date.now = RealNow; }
});
test('grants: gone after a logout and after another account logs in; kept when the same account logs in again', async () => {
  const { store, AS } = grantStorage();
  const secure = new Map(); let cleared = 0;
  const { tokenService } = load('src/services/tokenService.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: AS },
    'expo-secure-store': { getItemAsync: async (k) => secure.get(k) ?? null, setItemAsync: async (k, v) => { secure.set(k, v); }, deleteItemAsync: async (k) => { secure.delete(k); } },
    './trackingGrantStore': { trackingGrantStore: { clear: async () => { cleared++; } } },
  }, { __DEV__: false, console: { log() {}, warn() {}, error() {} } });
  await tokenService.saveCustomerId(5);
  await tokenService.saveCustomerId(5);
  assert.strictEqual(cleared, 0, 'same account');
  await tokenService.saveCustomerId(6);
  assert.strictEqual(cleared, 1, 'account switch without a logout');
  await tokenService.removeToken();
  assert.strictEqual(cleared, 2, 'logout');
});
test('a 401 logout says why, and cancels the race-start reminders', () => {
  const nav = code('src/navigation/AppNavigator.tsx');
  const reset = nav.slice(nav.indexOf('resetToLogin: ()'), nav.indexOf('setSessionEndedHandler(null)'));
  assert.ok(/toastError\(\s*i18n\.t\('errorScreen:codes\.session_expired\.title'\)/.test(reset), 'no message');
  const logout = nav.slice(nav.indexOf('const logout = useCallback'), nav.indexOf('setSessionEndedHandler({'));
  assert.ok(/startReminderService\.cancel\(\)/.test(logout), 'reminders keep running after a logout');
});
test('Home ended the session itself: a late 401 of the same token does not close its popup', () => {
  const home = code('src/screens/HomeScreen.tsx');
  const h = home.slice(home.indexOf('const handleUnauthorized = useCallback'), home.indexOf('const fetchHomeData'));
  const mark = h.indexOf('markSessionEnded(');
  assert.ok(mark > 0 && mark < h.indexOf('tokenService.removeToken()'), 'the token is not marked as ended before it is wiped');
  assert.ok(mark > h.indexOf('return;'), 'must not run mid-race');
});
test('feedback typed before a 401 logout is still there after logging in again (same account only)', () => {
  const { feedbackDraft } = load('src/services/feedbackDraft.ts');
  feedbackDraft.keep(7, { topic: 'bug', message: 'long text' });
  assert.strictEqual(feedbackDraft.take(8), null, 'another account');
  assert.strictEqual(feedbackDraft.take(7), null, 'dropped once another account asked');
  feedbackDraft.keep(7, { topic: 'bug', message: 'long text' });
  assert.deepStrictEqual(feedbackDraft.take(7), { topic: 'bug', message: 'long text' });
  assert.strictEqual(feedbackDraft.take(7), null, 'restored once');
  feedbackDraft.keep(null, { topic: 'bug', message: 'x' });
  assert.strictEqual(feedbackDraft.take(null), null, 'no account');
  const s = code('src/screens/ProfileScreen/ContactFeedbackScreen.tsx');
  assert.ok(/result\.error === 'unauthorized'[\s\S]{0,80}feedbackDraft\.keep\(/.test(s) && /feedbackDraft\.take\(/.test(s), 'screen not wired');
});

test('every network call has a deadline (audit 06.04): no plain fetch() without one', () => {
  const walk = (d) => fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]));
  const bad = [];
  for (const f of walk('src').filter((x) => /\.tsx?$/.test(x) && !/\.test\.ts$/.test(x) && x !== 'src/utils/fetchWithTimeout.ts')) {
    const src = code(f);
    for (const m of src.matchAll(/(?<![\w.])fetch\(/g)) if (!/signal:/.test(src.slice(m.index, m.index + 500))) bad.push(f);
  }
  assert.deepStrictEqual(bad, []);
});

// ── Purchases ───────────────────────────────────────────────────────────────
test('sandbox_not_allowed is final: not retried, not shown as "payment received"', () => {
  const { isTransientVerifyError } = load('src/hooks/iapPurchaseFlow.ts');
  assert.strictEqual(isTransientVerifyError({ type: 'empty', code: 'sandbox_not_allowed' }), false);
  const hook = code('src/hooks/useMembershipplans.ts');
  assert.ok(/code === PURCHASE_SANDBOX_REFUSED \? PURCHASE_SANDBOX_REFUSED/.test(hook), 'the hook still answers "unconfirmed"');
  assert.ok(/purchaseError === PURCHASE_SANDBOX_REFUSED\s*\? t\('membership:purchase\.errorBody'\)/.test(code('src/screens/ProfileScreen/MembershipPlansScreen.tsx')), 'raw code on screen');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  PASS  ${t.name}`); }
    catch (e) { failed++; console.log(`  FAIL  ${t.name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); }
  }
  console.log(`\nSECURITY APP TOTAL: ${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
