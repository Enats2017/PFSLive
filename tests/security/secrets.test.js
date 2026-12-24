// Nothing secret is committed (cyber audit 06.02 / 11.02). Run: npm run test:security-secrets
// Looks at the files git tracks. Prints file names only, never the text that matched.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { X509Certificate } = require('crypto');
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
// The public certificate the app checks updates with (11.03): the one .pem that may be here, and only as a certificate.
const UPDATE_CERT = 'certs/certificate.pem';
const isForbidden = (f) => FORBIDDEN.test(f) && !/(^|\/)\.env\.(example|sample)$/i.test(f) && f !== UPDATE_CERT;
// null = one RSA certificate that is valid now and for at least another year
const certProblem = (text) => {
  if (!/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(text.trim())) return 'something else than one certificate in it';
  let c; try { c = new X509Certificate(text); } catch { return 'not a readable certificate'; }
  if (c.publicKey.asymmetricKeyType !== 'rsa') return 'not an RSA key';
  if (Date.parse(c.validFrom) > Date.now()) return 'not valid yet';
  return Date.parse(c.validTo) < Date.now() + 365 * 86400e3 ? 'expires within a year: phones will refuse updates' : null;
};
const isIgnored = (f) => spawnSync('git', ['check-ignore', '-q', '--no-index', f], { cwd: ROOT }).status === 0;
const shapesIn = (text) => Object.keys(SHAPES).filter((k) => SHAPES[k].test(text));

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  PASS  ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
};
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);

test('self-test: the scan finds what it must find', () => {
  for (const f of ['.env', 'a/.env.local', 'google-services.json', 'x/key.p8', 'my-service-account.json', 'certs/private-key.pem', 'keys/certificate.pem']) assert.ok(isForbidden(f), f);
  for (const f of ['.env.example', 'src/environment.ts', 'package.json']) assert.ok(!isForbidden(f), f);
  assert.deepStrictEqual(shapesIn('x = "AKIA' + 'A'.repeat(16) + '"'), ['AWS key']);
  assert.deepStrictEqual(shapesIn('-----BEGIN PRIVATE' + ' KEY-----\n' + 'M'.repeat(30)), ['private key']);
});
test('update signing: git takes the public certificate and ignores the private key', () => {
  assert.ok(!isIgnored(UPDATE_CERT), 'certificate ignored: a build from git would silently be unsigned');
  for (const f of ['certs/private-key.pem', 'certs/public-key.pem', 'keys/private-key.pem', 'private-key.pem']) assert.ok(isIgnored(f), `${f} not ignored`);
  const p = path.join(ROOT, UPDATE_CERT);
  if (!fs.existsSync(p)) return;
  assert.ok(tracked.includes(UPDATE_CERT), 'certificate exists but is not committed');
  assert.strictEqual(certProblem(fs.readFileSync(p, 'utf8')), null);
});
test('update signing: a broken or mixed certificate file is refused', () => {
  assert.strictEqual(certProblem('-----BEGIN CERTIFICATE-----\nTUlJ\n-----END CERTIFICATE-----\n'), 'not a readable certificate');
  assert.ok(certProblem('-----BEGIN PRIVATE' + ' KEY-----\nTUlJ\n-----END PRIVATE KEY-----\n'));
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
