// Repo hygiene checks, added 2026-12-17 with the knip clean-up (dead files
// removed, expo-constants listed, plugins on expo/config-plugins).
//
//   node tests/repo_hygiene/hygiene.test.js
//
// 1. Every relative import / require in the app source resolves to a file, so a
//    deleted file can never be left behind as a broken import (Metro would only
//    fail at bundle time, an OTA could ship it).
// 2. Every package the app imports is listed in package.json. An unlisted one
//    only works while some other package happens to hoist it into node_modules.
// 3. The two config plugins still apply their mods when Expo compiles them on
//    fixture native files (the same compileModsAsync prebuild uses).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { builtinModules } = require('module');

const ROOT = path.join(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const DEPS = new Set(Object.keys(pkg.dependencies || {}));
const DEV_DEPS = new Set(Object.keys(pkg.devDependencies || {}));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

// Strip comments so a `require('./x')` quoted in a comment is not taken as code.
// Strings are kept (a '//' inside a string literal stays intact).
function stripComments(src) {
  return src.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m, str) => (str ? str : ''));
}

function specifiers(file) {
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  const out = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;
  let m;
  while ((m = re.exec(src))) out.push(m[2]);
  return out;
}

const pkgName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
const isBuiltin = (spec) => spec.startsWith('node:') || builtinModules.includes(pkgName(spec));

const EXTS = ['', '.ts', '.tsx', '.js', '.json', '.ios.tsx', '.android.tsx', '.ios.ts', '.android.ts',
  '/index.ts', '/index.tsx', '/index.js'];
// ✅ Case-exact: Windows/macOS file systems ignore case, so existsSync('API.ts')
// finds api.ts here while Metro on the (Linux) EAS builder does not. Every
// segment of the import is matched against the real directory listing, walking
// from the importing file's folder (which itself comes from a directory listing).
function existsExact(fromDir, relPath) {
  let dir = fromDir;
  const segs = relPath.split(/[\\/]/).filter((s) => s && s !== '.');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === '..') { dir = path.dirname(dir); continue; }
    let names;
    try { names = fs.readdirSync(dir); } catch { return false; }
    if (!names.includes(seg)) return false;
    dir = path.join(dir, seg);
  }
  return fs.statSync(dir).isFile();
}
function resolves(fromFile, spec) {
  return EXTS.some((ext) => existsExact(path.dirname(fromFile), spec + ext));
}

// App code runs in React Native, which has no Node core modules: `buffer`,
// `events`, `url`, … are npm packages there, so every bare import must be in
// `dependencies` (only the build-time plugins/app.config.js may use Node core).
const appImportUnlisted = (spec) => !spec.startsWith('.') && !DEPS.has(pkgName(spec));

test('self-test: a wrong-case relative import does not count as resolving (EAS builds on a case-sensitive FS)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livio-case-'));
  try {
    fs.mkdirSync(path.join(dir, 'services'));
    fs.writeFileSync(path.join(dir, 'services', 'api.ts'), 'export {};');
    const from = path.join(dir, 'App.tsx');
    assert.strictEqual(resolves(from, './services/api'), true, 'exact case resolves');
    assert.strictEqual(resolves(from, './services/API'), false, 'file name case differs');
    assert.strictEqual(resolves(from, './Services/api'), false, 'folder name case differs');
    assert.strictEqual(resolves(from, './services/missing'), false, 'missing file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('self-test: Node built-in names in app code count as unlisted packages (RN has no Node core)', () => {
  for (const s of ['buffer', 'events', 'url', 'util', 'node:fs']) {
    assert.strictEqual(appImportUnlisted(s), true, s);
  }
  assert.strictEqual(appImportUnlisted('react'), false, 'listed dependency');
  assert.strictEqual(appImportUnlisted('./x'), false, 'relative');
});

const APP_FILES = [...walk(path.join(ROOT, 'src')), path.join(ROOT, 'App.tsx'), path.join(ROOT, 'index.ts')]
  .filter((f) => !/\.test\.ts$/.test(f));
const BUILD_FILES = [...walk(path.join(ROOT, 'plugins')), path.join(ROOT, 'app.config.js')];

test('every relative import in src/, App.tsx, index.ts and plugins/ resolves to a file', () => {
  const broken = [];
  for (const f of [...APP_FILES, ...BUILD_FILES]) {
    for (const s of specifiers(f)) {
      if (s.startsWith('.') && !resolves(f, s)) broken.push(`${path.relative(ROOT, f)} -> ${s}`);
    }
  }
  assert.deepStrictEqual(broken, []);
});

test('the files removed as dead on 2026-12-17 stay removed and unimported', () => {
  const removed = ['fix-notification-icon.js', 'src/components/ElevationProfile.tsx',
    'src/components/LanguageSelector.tsx', 'src/components/RouteMap.tsx', 'src/components/StatsCard.tsx',
    'src/screens/ResultDetailsScreen/AwardsTab.tsx', 'src/services/Registervalidation.ts',
    'src/styles/route.styles.ts', 'src/types/api.ts'];
  for (const r of removed) assert.ok(!fs.existsSync(path.join(ROOT, r)), `${r} is back`);
  // The live screens use the folder components, not the removed flat ones.
  const live = fs.readFileSync(path.join(ROOT, 'src/screens/LiveTrackingScreen.tsx'), 'utf8');
  assert.ok(/components\/ElevationProfile\/LiveElevationProfile['"]/.test(live), 'live elevation profile import');
  assert.ok(/components\/LiveMap\/LiveRouteMap['"]/.test(live), 'live route map import');
});

test('every package the app source imports is a listed dependency', () => {
  const unlisted = [];
  for (const f of APP_FILES) {
    for (const s of specifiers(f)) {
      if (appImportUnlisted(s)) unlisted.push(`${path.relative(ROOT, f)} -> ${s}`);
    }
  }
  assert.deepStrictEqual(unlisted, []);
});

test('every package the config plugins and app.config.js load is listed', () => {
  const unlisted = [];
  for (const f of BUILD_FILES) {
    for (const s of specifiers(f)) {
      if (s.startsWith('.') || isBuiltin(s)) continue;
      // Plugin names in app.config.js are strings in the plugins array, not
      // imports; only require()/import specifiers are collected above.
      if (!DEPS.has(pkgName(s)) && !DEV_DEPS.has(pkgName(s))) unlisted.push(`${path.relative(ROOT, f)} -> ${s}`);
    }
  }
  assert.deepStrictEqual(unlisted, []);
});

test('expo/config-plugins is the very same module the plugins used before', () => {
  const viaExpo = require(require.resolve('expo/config-plugins', { paths: [ROOT] }));
  const direct = require(require.resolve('@expo/config-plugins', { paths: [path.join(ROOT, 'node_modules/expo')] }));
  assert.strictEqual(viaExpo, direct);
});

// ── Plugins compiled on fixture native files ────────────────────────────────
const MAIN_ACTIVITY = `package eu.passionforsports.livio

import android.os.Bundle
import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
  }
}
`;
const MAIN_APPLICATION = `package eu.passionforsports.livio

import com.facebook.react.PackageList

class MainApplication : Application(), ReactApplication {
  override fun getPackages(): List<ReactPackage> =
      PackageList(this).packages.apply {
        // Packages that cannot be autolinked yet can be added manually here
      }
}
`;
const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
    <activity android:name=".MainActivity">
      <intent-filter>
        <action android:name="android.intent.action.VIEW"/>
        <category android:name="android.intent.category.DEFAULT"/>
        <data android:scheme="exp+livio"/>
        <data android:mimeType="application/gpx+xml"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
`;
const PODFILE = `platform :ios, '15.1'\ntarget 'Livio' do\nend\n`;

function fixtureProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livio-plugins-'));
  const java = path.join(dir, 'android/app/src/main/java/eu/passionforsports/livio');
  fs.mkdirSync(java, { recursive: true });
  fs.writeFileSync(path.join(java, 'MainActivity.kt'), MAIN_ACTIVITY);
  fs.writeFileSync(path.join(java, 'MainApplication.kt'), MAIN_APPLICATION);
  fs.writeFileSync(path.join(dir, 'android/app/src/main/AndroidManifest.xml'), MANIFEST);
  fs.mkdirSync(path.join(dir, 'ios'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ios/Podfile'), PODFILE);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture"}');
  return dir;
}

test('withGpxShareIntent + withFirebaseDisableSPM apply their mods (compileModsAsync on fixtures)', async () => {
  const cp = require(require.resolve('expo/config-plugins', { paths: [ROOT] }));
  const withGpx = require(path.join(ROOT, 'plugins/withGpxShareIntent.js'));
  const withSpm = require(path.join(ROOT, 'plugins/withFirebaseDisableSPM.js'));
  const dir = fixtureProject();
  try {
    let config = { name: 'Livio', slug: 'livio', android: { package: 'eu.passionforsports.livio' },
      ios: { bundleIdentifier: 'eu.passionforsports.livio' } };
    config = withGpx(config);
    config = withSpm(config);
    await cp.compileModsAsync(config, { projectRoot: dir, platforms: ['android', 'ios'], assertMissingModProviders: false });

    const java = path.join(dir, 'android/app/src/main/java/eu/passionforsports/livio');
    const act = fs.readFileSync(path.join(java, 'MainActivity.kt'), 'utf8');
    assert.notStrictEqual(act, MAIN_ACTIVITY, 'MainActivity.kt patched');
    const app = fs.readFileSync(path.join(java, 'MainApplication.kt'), 'utf8');
    assert.ok(app.includes('add(GpxSharePackage())'), 'GpxSharePackage registered');
    assert.ok(fs.existsSync(path.join(java, 'GpxShareModule.kt')), 'GpxShareModule.kt written');
    assert.ok(fs.existsSync(path.join(java, 'GpxSharePackage.kt')), 'GpxSharePackage.kt written');
    const manifest = fs.readFileSync(path.join(dir, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
    assert.ok(manifest.includes('application/gpx+xml'), 'GPX mimeType kept');
    assert.ok(!manifest.includes('exp+livio'), 'dev-client scheme stripped from the GPX VIEW filter');
    const pod = fs.readFileSync(path.join(dir, 'ios/Podfile'), 'utf8');
    assert.ok(pod.startsWith('$RNFirebaseDisableSPM = true\n$RNFirebaseAsStaticFramework = true\n'), 'Podfile flags prepended');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  PASS  ${t.name}`); }
    catch (e) { failed++; console.log(`  FAIL  ${t.name}\n        ${String(e.message).split('\n').join('\n        ')}`); }
  }
  console.log(`\nREPO HYGIENE TOTAL: ${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
