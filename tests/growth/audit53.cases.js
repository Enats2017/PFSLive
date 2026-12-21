// Cases added 2026-12-19: event dates one day early west of UTC.
// EAS iOS simulator check of event 28 (Bastogne-Wiltz-Bastogne, 27 December 2026): the home
// "Next events" card and the event search showed "26 December 2026" while the event page
// said 27. formatEventDate read "2026-12-27" with new Date(), which is UTC midnight, then
// getDate() in the phone's own time zone: any phone west of UTC (the Americas) got the day
// before. The DD-MM-YYYY and slash formats went through the same UTC string.
// Now every numeric format is built from its parts in local time, like the
// "25 September 2026" path already was.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

module.exports = ({ test }) => {
  // The formatter runs in a child process: TZ must be set before Node starts to be honoured everywhere.
  const formatIn = (tz, inputs) => {
    const script = `
      const { load } = require(${JSON.stringify(path.join(__dirname, 'harness'))});
      const { formatEventDate } = load('utils/dateFormatter');
      const t = (k) => k.replace('common:months.', '');
      const inputs = ${JSON.stringify(inputs)};
      process.stdout.write(JSON.stringify(inputs.map((s) => formatEventDate(s, t))));
    `;
    const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const line = r.stdout.trim().split('\n').pop();
    return JSON.parse(line);
  };
  const INPUTS = ['2026-12-27', '27-12-2026', '2026/12/27', '27/12/2026', '27 December 2026'];

  for (const tz of ['America/New_York', 'America/Los_Angeles', 'Pacific/Honolulu']) {
    test(`Q53: ${tz}: "2026-12-27" (and the other numeric formats) is 27 December, not the 26th`, () => {
      assert.deepStrictEqual(formatIn(tz, INPUTS), Array(INPUTS.length).fill('27 december 2026'));
    });
  }
  test('Q53: Europe/Brussels and Pacific/Auckland (east of UTC) unchanged: 27 December', () => {
    assert.deepStrictEqual(formatIn('Europe/Brussels', INPUTS), Array(INPUTS.length).fill('27 december 2026'));
    assert.deepStrictEqual(formatIn('Pacific/Auckland', INPUTS), Array(INPUTS.length).fill('27 december 2026'));
  });
  // Same mistake in both bottom bars: the tab said "Results" a day early (from the eve of the race) west of UTC.
  // The real function is lifted from each file, run with a fixed "now" on that phone's clock.
  const navIn = (tz, file, now, inputs) => {
    const script = `
      const fs = require('fs'); const ts = require('typescript');
      const src = fs.readFileSync(${JSON.stringify(path.join(__dirname, '../../src/components/common'))} + '/${file}.tsx', 'utf8');
      const own = src.match(/const isRaceInPast = [\\s\\S]*?\\r?\\n};/);
      let fn;
      const Real = Date; const NOW = new Real(${JSON.stringify(now)}).getTime();
      global.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(NOW); } };
      if (own) fn = new Function(ts.transpile(own[0], { target: 99 }) + '; return isRaceInPast;')();
      else {
        if (!/import \\{[^}]*isRaceInPast[^}]*\\} from '..\\/..\\/utils\\/dateFormatter'/.test(src)) throw new Error('isRaceInPast not found');
        fn = require(${JSON.stringify(path.join(__dirname, 'harness'))}).load('utils/dateFormatter').isRaceInPast;
      }
      process.stdout.write('\\n' + JSON.stringify(${JSON.stringify(inputs)}.map((d) => fn(d))));
    `;
    const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '../..'), env: { ...process.env, TZ: tz }, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  for (const file of ['BottomNavigation', 'BottomNavigationFollower']) {
    test(`Q53: ${file}: "Participants" on the eve of the race, "Results" from race day, in New York and Brussels`, () => {
      for (const tz of ['America/New_York', 'Europe/Brussels']) {
        assert.deepStrictEqual(navIn(tz, file, '2026-12-26T12:00:00', ['2026-12-27', '2026-12-27 00:00:00', '2026-12-26', '2026-12-25']), [false, false, true, true], `${tz} eve`);
        assert.deepStrictEqual(navIn(tz, file, '2026-12-27T08:00:00', ['2026-12-27', '27 December 2026', null, '', 'TBA', '0000-00-00', '2026-13-45']), [true, true, false, false, false, false, false], `${tz} race day`);
      }
    });
  }
  test('Q53: junk and impossible dates still come back as given', () => {
    assert.deepStrictEqual(formatIn('America/New_York', ['TBA', '2026-13-45', '']), ['TBA', '2026-13-45', '']);
  });
};
