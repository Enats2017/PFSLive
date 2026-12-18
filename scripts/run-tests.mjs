// Runs every "test:*" script in package.json one after another.
// Prints one PASS/FAIL line per suite; full output only for failures (keeps Claude's context small).
// Usage: npm run test:all            -> all suites
//        npm run test:all -- tracking auth   -> only suites whose name contains one of the words
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const words = process.argv.slice(2);
const names = Object.keys(pkg.scripts)
  .filter((n) => n.startsWith('test:') && n !== 'test:all')
  .filter((n) => words.length === 0 || words.some((w) => n.includes(w)));

if (names.length === 0) {
  console.log('No matching test:* scripts.');
  process.exit(1);
}

const failed = [];
for (const name of names) {
  const t = Date.now();
  const r = spawnSync('npm', ['run', '-s', name], { shell: true, encoding: 'utf8' });
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  if (r.status === 0) {
    console.log(`PASS ${name} (${secs}s)`);
  } else {
    console.log(`FAIL ${name} (${secs}s, exit ${r.status})`);
    failed.push({ name, out: `${r.stdout || ''}${r.stderr || ''}`.trim() });
  }
}

for (const f of failed) {
  const lines = f.out.split(/\r?\n/);
  console.log(`\n===== ${f.name} (last 60 lines) =====`);
  console.log(lines.slice(-60).join('\n'));
}
console.log(`\n${names.length - failed.length}/${names.length} passed`);
process.exit(failed.length ? 1 : 0);
