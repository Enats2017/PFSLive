// PreToolUse guard for Bash + PowerShell (registered in .claude/settings.json): no adb / local emulator, see
// docs/testing.md "No adb / emulator". Anything else passes; on a bug here the command simply runs.
// Self-test: node .claude/hooks/no-adb.mjs --selftest
import { readFileSync } from 'node:fs';

const RUNS = /(^|[\n;|&(]\s*)(\S*[\\/])?(adb|emulator)(\.exe)?(?=\s|$)/;
// quoted text and heredoc bodies are data, not commands
const clean = (c) => String(c || '').replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\2(?=\n|$)/g, '\n')
  .replace(/'[^']*'|"[^"]*"/g, (q) => (/[\\/](adb|emulator)(\.exe)?["']$/.test(q) ? 'adb' : 'Q'));
const blocked = (c) => RUNS.test(clean(c));

if (process.argv[2] === '--selftest') {
  const yes = ['adb devices', 'cd x && adb shell input tap 1 1', 'C:\\sdk\\platform-tools\\adb.exe devices', 'emulator -avd Pixel', '"C:/a b/adb.exe" devices', 'ls | adb logcat'];
  const no = ['grep -rn "adb devices" docs', 'npm run test:all', 'git commit -m "no adb; adb devices"', 'cat adb.md', "cat > a <<'E'\nadb devices\nE\nls", 'eas build --platform android', ''];
  const bad = [...yes.filter((c) => !blocked(c)), ...no.filter(blocked)];
  console.log(bad.length ? ['[FAIL]', ...bad].join('\n') : `${yes.length + no.length} ok, 0 failed`);
  process.exit(bad.length ? 1 : 0);
}
try {
  const j = JSON.parse(readFileSync(0, 'utf8'));
  if (blocked(j.tool_input && j.tool_input.command)) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'adb / a local emulator is blocked in this project (docs/testing.md): check UI with tests/growth/harness.js and scripts/text-width.cjs, or give the user device steps.',
      },
    }));
  }
} catch { /* never block work because of a bug here */ }
