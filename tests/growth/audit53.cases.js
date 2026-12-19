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
  test('Q53: junk and impossible dates still come back as given', () => {
    assert.deepStrictEqual(formatIn('America/New_York', ['TBA', '2026-13-45', '']), ['TBA', '2026-13-45', '']);
  });
};
