// Nothing secret is committed (cyber audit 06.02 / 11.02). Run: npm run test:security-secrets
// Looks at the files git tracks. Prints file names only, never the text that matched.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');

const FORBIDDEN = /(^|\/)(\.env(\..*)?|google-services\.json|GoogleService-Info\.plist|credentials\.json|[^/]*service-?account[^/]*\.json|config\.php|[^/]*\.(jks|keystore|p12|p8|pem|mobileprovision))$/i;
const SHAPES = {
  'private key': /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/]{20}/,
  'service account': /"type"\s*:\s*"service_account"/,
  'Mapbox secret token': /\bsk\.eyJ[A-Za-z0-9_-]{20}/,
  'Mollie key': /\b(live|test)_[A-Za-z0-9]{30}\b/,
  'AWS key': /\bAKIA[0-9A-Z]{16}\b/,
  'Google key': /\bAIza[0-9A-Za-z_-]{35}\b/,
  'GitHub token': /\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60})/,
  'Slack token': /\bxox[abprs]-[A-Za-z0-9-]{20}/,
};
const isForbidden = (f) => FORBIDDEN.test(f) && !/(^|\/)\.env\.(example|sample)$/i.test(f);
const shapesIn = (text) => Object.keys(SHAPES).filter((k) => SHAPES[k].test(text));

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  PASS  ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
};
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);

test('self-test: the scan finds what it must find', () => {
  for (const f of ['.env', 'a/.env.local', 'google-services.json', 'x/key.p8', 'my-service-account.json']) assert.ok(isForbidden(f), f);
  for (const f of ['.env.example', 'src/environment.ts', 'package.json']) assert.ok(!isForbidden(f), f);
  assert.deepStrictEqual(shapesIn('x = "AKIA' + 'A'.repeat(16) + '"'), ['AWS key']);
  assert.deepStrictEqual(shapesIn('-----BEGIN PRIVATE' + ' KEY-----\n' + 'M'.repeat(30)), ['private key']);
});
test('no secret file is tracked by git', () => assert.deepStrictEqual(tracked.filter(isForbidden), []));
test('no key or token in a tracked text file', () => {
  const hits = [];
  for (const f of tracked) {
    if (isForbidden(f) || /\.(png|jpe?g|gif|webp|ico|ttf|otf|mp4|pdf|zip)$/i.test(f)) continue;   // forbidden ones fail above, unread
    let text; try { text = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
    for (const s of shapesIn(text)) hits.push(`${f}: ${s}`);
  }
  assert.deepStrictEqual(hits, []);
});
console.log(`SECRETS TOTAL: ${failed} failed`);
process.exit(failed ? 1 : 0);
