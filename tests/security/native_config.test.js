// Cyber audit, app side: what app.config.js + every plugin resolve to (permissions, cleartext, purpose texts).
//   node tests/security/native_config.test.js
// Runs Expo's own introspection on a temp copy of the config with DUMMY Google files and no .env, so no
// real key file is ever opened. ~20 s (the three environments run side by side).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livio-native-'));
const link = path.join(dir, 'node_modules');

function setup() {
  for (const f of ['app.config.js', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  for (const d of ['plugins', 'assets', 'locales']) {
    if (fs.existsSync(path.join(ROOT, d))) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, 'dummy.json'), '{}');
  fs.writeFileSync(path.join(dir, 'dummy.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>DUMMY</key><string>x</string></dict></plist>\n');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), link, 'junction');
}
function cleanup() {
  try { fs.unlinkSync(link); } catch { /* not made */ }        // the link first, never its target
  if (!fs.existsSync(link)) fs.rmSync(dir, { recursive: true, force: true });
}
const introspect = (env) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [path.join(link, 'expo/bin/cli'), 'config', '--type', 'introspect', '--json'], {
    cwd: dir,
    env: { ...process.env, EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1', EXPO_PUBLIC_ENV: env, GOOGLE_SERVICES_PLIST: './dummy.plist', GOOGLE_SERVICES_JSON: './dummy.json' },
  });
  let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (c) => {
    if (c !== 0) return reject(new Error(`expo config exit ${c}: ${err.slice(-400)}`));
    const cfg = JSON.parse(out.slice(out.indexOf('{')));
    const r = cfg._internal.modResults;
    const m = r.android.manifest.manifest;
    const perms = (m['uses-permission'] || []).filter((x) => x.$['tools:node'] !== 'remove').map((x) => x.$['android:name'].split('.').pop());
    const removed = (m['uses-permission'] || []).filter((x) => x.$['tools:node'] === 'remove').map((x) => x.$['android:name'].split('.').pop());
    resolve({ cfg, perms, removed, app: m.application[0].$, plist: r.ios.infoPlist });
  });
});

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let prod; let preview; let unset;

test('production: no cleartext on Android, no ATS exception on iOS', () => {
  assert.strictEqual(prod.app['android:usesCleartextTraffic'], 'false');
  assert.strictEqual(prod.plist.NSAppTransportSecurity?.NSAllowsArbitraryLoads, false);
  assert.ok(!prod.plist.NSAppTransportSecurity?.NSExceptionDomains, 'exception domains');
});
test('EXPO_PUBLIC_ENV missing: treated as production (fail closed)', () => {
  assert.strictEqual(unset.app['android:usesCleartextTraffic'], 'false');
  assert.strictEqual(unset.plist.NSAppTransportSecurity?.NSAllowsArbitraryLoads, false);
  assert.strictEqual(unset.cfg.ios.entitlements['aps-environment'], prod.cfg.ios.entitlements['aps-environment']);
});
test('preview (internal test build) is unchanged', () => {
  assert.strictEqual(preview.app['android:usesCleartextTraffic'], 'true');
});
test('permissions nothing uses are gone, also when a library adds them', () => {
  for (const p of ['RECORD_AUDIO', 'SYSTEM_ALERT_WINDOW']) {
    assert.ok(!prod.perms.includes(p), `${p} requested`);
    assert.ok(prod.removed.includes(p), `${p} not blocked`);
  }
  assert.ok(!('NSMicrophoneUsageDescription' in prod.plist), 'microphone text');
  assert.ok(!('NSFaceIDUsageDescription' in prod.plist), 'Face ID text');
});
test('permissions the app does use are still there', () => {
  for (const p of ['ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'ACCESS_BACKGROUND_LOCATION', 'ACTIVITY_RECOGNITION',
    'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_LOCATION', 'POST_NOTIFICATIONS', 'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'BILLING']) {
    assert.ok(prod.perms.includes(p), p);
  }
});
const TEXTS = ['NSLocationWhenInUseUsageDescription', 'NSLocationAlwaysAndWhenInUseUsageDescription', 'NSLocationAlwaysUsageDescription',
  'NSMotionUsageDescription', 'NSCameraUsageDescription', 'NSPhotoLibraryUsageDescription'];
test('iOS purpose texts say what the data is for (not the plugins\' generic ones)', () => {
  for (const k of TEXTS) {
    const v = prod.plist[k] || '';
    assert.ok(v.length > 40 && !/^Allow /.test(v), `${k}: "${v}"`);
  }
  assert.ok(/background|minimi[sz]ed|locked/i.test(prod.plist.NSLocationAlwaysAndWhenInUseUsageDescription));
});
test('Expo itself resolves the nl / fr files to plain InfoPlist strings (nested ios key understood)', async () => {
  const { getResolvedLocalesAsync } = require(require.resolve('@expo/config-plugins/build/utils/locales', { paths: [path.join(ROOT, 'node_modules/expo')] }));
  const ios = await getResolvedLocalesAsync(dir, prod.cfg.locales, 'ios');
  for (const l of ['en', 'nl', 'fr']) for (const k of TEXTS) assert.strictEqual(typeof ios[l]?.[k], 'string', `${l} ${k}`);
  const android = await getResolvedLocalesAsync(dir, prod.cfg.locales, 'android');
  assert.deepStrictEqual(android.nl, {}, 'no iOS key may land in Android strings.xml');
});
test('iOS purpose texts exist in English, Dutch and French', () => {
  const texts = {};
  for (const l of ['en', 'nl', 'fr']) {
    const f = prod.cfg.locales?.[l];
    assert.ok(f, `no locales.${l}`);
    texts[l] = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')).ios;
    for (const k of TEXTS) assert.ok(texts[l][k], `${l} ${k}`);
  }
  for (const k of TEXTS) {
    assert.strictEqual(texts.en[k], prod.plist[k], `en ${k} differs from Info.plist`);
    assert.strictEqual(new Set([texts.en[k], texts.nl[k], texts.fr[k]]).size, 3, `${k} not translated`);
  }
});

(async () => {
  let failed = 0;
  try {
    setup();
    [prod, preview, unset] = await Promise.all([introspect('production'), introspect('preview'), introspect('')]);
    for (const t of tests) {
      try { await t.fn(); console.log(`  PASS  ${t.name}`); }
      catch (e) { failed++; console.log(`  FAIL  ${t.name}\n        ${String(e.message).split('\n').slice(0, 3).join('\n        ')}`); }
    }
  } catch (e) { failed++; console.log(`  FAIL  introspection\n        ${e.message}`); }
  finally { cleanup(); }
  console.log(`\nNATIVE CONFIG TOTAL: ${tests.length} tests, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
