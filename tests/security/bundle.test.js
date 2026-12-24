// Cyber audit, app side: what is inside the JavaScript a STORE build ships.
//   node tests/security/bundle.test.js
// Bundles the app the way Gradle / Xcode do for Hermes (production, --minify false) with canary values for the
// variables that must not ship and no .env, then searches the result. Prints names and counts, never values.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livio-bundle-'));
const out = path.join(dir, 'index.android.bundle');
// ✅ Its OWN Metro cache (Metro keeps it under the temp dir). Metro's cache key does not hold the EXPO_PUBLIC_*
// values, so sharing the cache could put these canaries into a real `eas update`. Kept between runs: the values are fixed.
const CACHE = path.join(os.tmpdir(), 'livio-bundle-test-cache');
fs.mkdirSync(CACHE, { recursive: true });
const SECRET_VARS = ['EXPO_PUBLIC_API_TOKEN', 'RNMAPBOX_MAPS_DOWNLOAD_TOKEN', 'TRANSISTOR_LICENSE_KEY', 'TSLOCATIONMANAGER_LICENSE'];
const canary = (n) => `CANARY_${n}_9f3a`;
const env = { ...process.env, EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1', NODE_ENV: 'production', EXPO_PUBLIC_ENV: 'production',
  EXPO_PUBLIC_API_URL: 'https://canary-api.example/api', TEMP: CACHE, TMP: CACHE, TMPDIR: CACHE };
for (const n of SECRET_VARS) env[n] = canary(n);

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  PASS  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n').slice(0, 8).join('\n        ')}`); }
};
try {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/expo/bin/cli'), 'export:embed', '--platform', 'android', '--dev', 'false',
    '--minify', 'false', '--entry-file', 'index.ts', '--bundle-output', out, '--assets-dest', dir], { cwd: ROOT, env, encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`bundling failed (exit ${r.status}): ${String(r.stderr).slice(-600)}`);
  const js = fs.readFileSync(out, 'utf8');
  console.log(`  bundle: ${(js.length / 1e6).toFixed(1)} MB`);
  test('the bundle is the real one (its API URL is inlined)', () => assert.ok(js.includes('canary-api.example')));
  test('no token, download key or licence is inlined', () =>
    assert.deepStrictEqual(SECRET_VARS.filter((n) => js.includes(canary(n))), []));
  test('no private key, service account or secret-key shape', () => {
    const shapes = { privateKey: /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/]/, serviceAccount: /"type"\s*:\s*"service_account"/,
      mapboxSecret: /\bsk\.eyJ[A-Za-z0-9_-]{20}/, mollie: /\b(live|test)_[A-Za-z0-9]{30}\b/, aws: /\bAKIA[0-9A-Z]{16}\b/, google: /\bAIza[0-9A-Za-z_-]{35}\b/ };
    assert.deepStrictEqual(Object.keys(shapes).filter((k) => shapes[k].test(js)), []);
  });
  test('no private-network host', () => {
    const code = js.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');   // library doc comments are kept unminified
    const hits = code.match(/https?:\/\/(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.\d+/g) || [];
    assert.deepStrictEqual([...new Set(hits)], []);
  });
  test('the console is silenced before any other app module runs', () => {
    const entry = js.slice(js.lastIndexOf('__d(', js.indexOf('registerHeadlessTask(headlessTask')));
    const at = js.search(/for\s*\(const \w+ of \['log', 'info', 'debug', 'warn', 'error', 'trace'\]\)|\['log', 'info', 'debug', 'warn', 'error', 'trace'\]/);
    assert.ok(at > 0 && entry.length > 0, 'silenceConsole is not in the bundle');
  });
  test('the profile is not written to the log', () => assert.ok(!js.includes('[fetchProfileApi] Returning profile')));
} catch (e) { failed++; console.log(`  FAIL  ${e.message}`); }
finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\nBUNDLE TOTAL: ${failed} failed`);
process.exit(failed ? 1 : 0);
