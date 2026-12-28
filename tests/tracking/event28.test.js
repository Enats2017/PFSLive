// Fixes after Bastogne-Wiltz-Bastogne (event 28, 2026-12-27): lost positions on a
// phone with a link but no working data, the full queue, the missing failure
// reason, the log size, the no-internet warning, the Stop that arrived late and
// Start after the finish.   npm run test:event28
// Prove they fail on older code:  APP_SRC=/path/to/old/src npm run test:event28
const assert = require('assert');
const fs = require('fs');
const { M, load, test, run, SRC } = require('./harness');

const QK = '@PFSLive:locationQueue', QCK = '@PFSLive:locationQueueCount';
const COOL = '@PFSLive:offlineCooldownUntil', LASTPOS = '@PFSLive:lastPosition', LASTQ = '@PFSLive:lastQueuedAt';
const GPS = () => load('services/gpsService');
const Q = () => load('services/locationQueueService');
const L = () => load('services/locationService').locationService;
const S = () => load('services/trackingSafetyService');
const getQ = () => JSON.parse(M.store.get(QK) || '[]');
const setQ = (a) => { M.store.set(QK, JSON.stringify(a)); M.store.set(QCK, String(a.length)); };
const qfix = (tsMs, extra = {}) => ({ participantId: '2', eventId: '12', latitude: 50, longitude: 4, timestamp: new Date(tsMs).toISOString(), queuedAt: '', retryCount: 0, ...extra });
const logs = async () => (await GPS().getFullTrackingLog()).map((e) => e.msg);
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const start = async (gunMinAgo = 60, interval = 60) => GPS().gpsService.startWatchingPosition(() => {}, () => {}, interval, '2', '12', 't', 'b', 59,
  new Date(M.clock - gunMinAgo * 60000).toISOString(), 0, 'Test race');
// One engine event; metres = distance north of the start.
const fire = async (metres, extra = {}) => {
  M.bg.location({ coords: { latitude: 50 + metres / 111320, longitude: 4, speed: 3, accuracy: 5, altitude: 10, heading: 0, ...extra }, timestamp: new Date(M.clock).toISOString(), is_moving: true });
  await settle();
};
// Run for `sec` seconds at 4 m/s with an engine event every `step` seconds.
const runFor = async (sec, from, step = 5) => {
  let m = from;
  for (let s = 0; s < sec; s += step) { M.clock += step * 1000; m += 4 * step; await fire(m); }
  return m;
};
const sentFixes = () => M.api.posted.filter((p) => /insert_participant/.test(p.url)).map((p) => p.body);

(async () => {
  const results = [];

  // ════════════ 1. Lost positions [#DRAIN-PROVEN] ════════════
  test('link but no data, NetInfo says online: the queue grows at the interval, not at every engine event', async () => {
    await start(); await fire(0);
    M.api.mode = 'down';                       // every request fails; NetInfo keeps saying online
    await runFor(30 * 60, 0);
    const n = getQ().length;
    assert.ok(n >= 20 && n <= 45, `30 min at a 60 s interval = about 30-40 fixes, got ${n}`);
  });
  test('a 3 h outage keeps the whole track: nothing discarded, start and end there, no hole over 2 min', async () => {
    await start(); await fire(0);
    M.api.mode = 'down';
    const t0 = M.clock;
    await runFor(3 * 3600, 0, 5);
    const t = getQ().map((f) => Date.parse(f.timestamp));
    assert.ok(!(await logs()).some((l) => /Queue FULL/.test(l)), 'the queue never filled');
    assert.ok(t[0] - t0 < 3 * 60000, 'starts at the outage'); assert.ok(M.clock - t[t.length - 1] < 2 * 60000, 'ends now');
    const hole = Math.max(...t.slice(1).map((x, i) => x - t[i]));
    assert.ok(hole <= 2 * 60000, `largest hole ${hole / 1000}s`);
  });
  test('data back: the backlog goes out in order, live fixes behind it, every one once', async () => {
    await start(); await fire(0);
    M.api.mode = 'down'; const m = await runFor(20 * 60, 0);
    M.api.mode = 'ok'; await runFor(5 * 60, m);
    assert.strictEqual(getQ().length, 0, 'queue empty');
    const ts = sentFixes().map((b) => Date.parse(b.timestamp));
    assert.ok(ts.length > 15);
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i] > ts[i - 1], 'ascending, no repeat');
  });
  test('a real drain in progress: the live fix still skips the throttle (it is not dropped)', async () => {
    await start(); await fire(0);
    const m = await runFor(120, 0);
    setQ(Array.from({ length: 400 }, (_, i) => qfix(M.clock - (400 - i) * 1000)));
    M.store.set(LASTQ, String(M.clock));        // something was queued this second
    M.clock += 5000; await fire(m + 40);
    const q = getQ();
    assert.ok(q.length > 0, 'more than one wake of backlog');
    assert.strictEqual(Date.parse(q[q.length - 1].timestamp), M.clock, 'the live fix is behind the backlog');
  });
  test('another caller holds the drain: skip the throttle only when the API accepted a fix in the last minute', async () => {
    for (const recent of [true, false]) {
      M.store.clear(); M.api.mode = 'ok'; M.api.handler = null;
      await start(); await fire(0);
      M.clock += 5 * 60000;                     // older successes no longer count
      setQ([qfix(M.clock - 60000), qfix(M.clock - 30000)]);
      M.store.set(LASTQ, String(M.clock));
      let release; M.api.handler = (url) => (/insert_participant/.test(url) ? new Promise((_, rej) => { release = () => rej(Object.assign(new Error('x'), { type: 'network' })); }) : Promise.resolve({ success: true, data: {} }));
      const busy = L().processQueue('2', '12'); await settle();
      if (recent) Q().locationQueueService.markSendSucceeded();
      M.clock += 5000; await fire(60);
      assert.strictEqual(getQ().length, recent ? 3 : 2, recent ? 'draining: kept' : 'not draining: throttled');
      release(); await busy;
    }
  });
  test('a fix the queue throttle drops does not move the movement anchor', async () => {
    await start(); await fire(0);
    M.api.mode = 'down'; await runFor(120, 0);
    const before = M.store.get(LASTPOS);
    M.store.set(COOL, String(M.clock + 60000)); M.store.set(LASTQ, String(M.clock));
    const n = getQ().length;
    M.clock += 5000; await fire(500);
    assert.strictEqual(getQ().length, n, 'dropped by the throttle');
    assert.strictEqual(M.store.get(LASTPOS), before, 'anchor stays at the last kept fix');
    M.clock += 60000; await fire(502);          // the runner stands still there
    const q = getQ();
    assert.strictEqual(q.length, n + 1, 'the place is still recorded');
  });
  results.push(await run('1. Lost positions: the queue throttle'));

  // ════════════ 2. Full queue [#QUEUE-THIN] ════════════
  test('full queue: first fix, newest fix and the order stay; the densest part gives one up', async () => {
    const t0 = M.clock - 1500 * 60000;
    const list = Array.from({ length: 1500 }, (_, i) => qfix(t0 + i * 60000));
    list[700] = qfix(t0 + 699 * 60000 + 5000);   // 5 s after its neighbour
    setQ(list);
    assert.strictEqual(await Q().locationQueueService.addToQueue(qfix(M.clock), false), true);
    const t = getQ().map((f) => Date.parse(f.timestamp));
    assert.strictEqual(t.length, 1500); assert.strictEqual(M.store.get(QCK), '1500');
    assert.strictEqual(t[0], t0, 'the start of the race is kept'); assert.strictEqual(t[1499], M.clock);
    assert.ok(t.every((x, i) => i === 0 || x > t[i - 1]), 'in order');
    assert.ok(!t.includes(t0 + 699 * 60000 + 5000) || !t.includes(t0 + 699 * 60000), 'one of the close pair went');
  });
  test('500 more fixes into a full queue: the loss is spread, no hole over 3 intervals', async () => {
    const { thinQueue } = Q();
    let q = Array.from({ length: 1500 }, (_, i) => qfix(i * 60000));
    for (let i = 1500; i < 2000; i++) q = thinQueue(q.concat(qfix(i * 60000)), 1500);
    const t = q.map((f) => Date.parse(f.timestamp));
    assert.strictEqual(t[0], 0); assert.strictEqual(t[1499], 1999 * 60000);
    assert.ok(Math.max(...t.slice(1).map((x, i) => x - t[i])) <= 3 * 60000);
  });
  test('the first 50 (the batch a drain is sending) are never thinned', async () => {
    const { thinQueue } = Q();
    const q = Array.from({ length: 1600 }, (_, i) => qfix(i < 60 ? i * 1000 : i * 60000));
    assert.deepStrictEqual(thinQueue(q, 1500).slice(0, 50), q.slice(0, 50));
    assert.ok(/const batchSize = 50;/.test(fs.readFileSync(`${SRC}/services/locationService.ts`, 'utf8')), 'batch size still 50');
  });
  test('queue fills up while a drain is running: no unsent fix is removed with the sent ones', async () => {
    const t0 = M.clock - 1500 * 60000;
    setQ(Array.from({ length: 1500 }, (_, i) => qfix(t0 + i * 60000)));
    let n = 0;
    M.api.handler = async (url, body) => {
      if (++n === 10) await Q().locationQueueService.addToQueue(qfix(M.clock), false);
      M.api.posted.push({ url, body });
      return { success: true, data: { coordinate_id: n, finished: 0 } };
    };
    assert.strictEqual(await L().processQueue('2', '12'), 50);
    const have = new Set(getQ().map((f) => Date.parse(f.timestamp)));
    const lost = Array.from({ length: 1450 }, (_, i) => t0 + (50 + i) * 60000).filter((x) => !have.has(x));
    assert.strictEqual(lost.length, 1, 'one unsent fix given up, not more'); assert.ok(have.has(M.clock));
    assert.strictEqual(sentFixes()[49].timestamp, new Date(t0 + 49 * 60000).toISOString());
  });
  test('unreadable timestamps go first, and never crash', async () => {
    const q = Array.from({ length: 1501 }, (_, i) => qfix(i * 60000)); q[900] = { ...q[900], timestamp: 'x' };
    const out = Q().thinQueue(q, 1500);
    assert.strictEqual(out.length, 1500);
  });
  test('Stop, then Start again with more than 1500 stored fixes: the start of the race is kept', async () => {
    M.store.set('@PFSLive:orphanQueue', JSON.stringify(Array.from({ length: 900 }, (_, i) => qfix(M.clock - (1700 - i) * 60000))));
    setQ(Array.from({ length: 800 }, (_, i) => qfix(M.clock - (800 - i) * 60000)));
    await Q().locationQueueService.parkOtherSessions('2', '12');
    const q = getQ();
    assert.strictEqual(q.length, 1500); assert.strictEqual(Date.parse(q[0].timestamp), M.clock - 1700 * 60000);
  });
  results.push(await run('2. Full queue: thinned, not cut'));

  // ════════════ 3. Why a queued fix was not sent [#DRAIN-REASON] ════════════
  const reasons = async () => (await logs()).filter((l) => /^Queued fix not sent/.test(l));
  test('the reason and the network are logged once, again only when the reason changes or after 10 min', async () => {
    M.net = { isConnected: true, isInternetReachable: true, type: 'cellular', details: { cellularGeneration: '4g' } };
    setQ([qfix(M.clock - 60000)]);
    const fail = (e) => { M.api.handler = () => Promise.reject(Object.assign(new Error('x'), e)); };
    fail({ type: 'network', code: 'network_error', data: { cause: 'ECONNABORTED' } });
    for (let i = 0; i < 5; i++) await L().processQueue('2', '12');
    let r = await reasons();
    assert.strictEqual(r.length, 1); assert.ok(/ECONNABORTED/.test(r[0]) && /cellular 4g/.test(r[0]), r[0]);
    fail({ type: 'server', code: 'unknown' }); await L().processQueue('2', '12');
    r = await reasons(); assert.strictEqual(r.length, 2); assert.ok(/server/.test(r[1]));
    M.clock += 11 * 60000; await L().processQueue('2', '12');
    assert.strictEqual((await reasons()).length, 3, 'still failing after 10 min: said again');
  });
  test('after a delivered fix the next failure is logged at once', async () => {
    const down = () => { M.api.handler = () => Promise.reject(Object.assign(new Error('x'), { type: 'network', code: 'network_error' })); };
    setQ([qfix(M.clock - 60000)]); down(); await L().processQueue('2', '12');
    M.api.handler = null; await L().processQueue('2', '12'); M.clock += 1000;
    setQ([qfix(M.clock)]); down(); await L().processQueue('2', '12');
    assert.strictEqual((await reasons()).length, 2);
  });
  test('api.ts keeps the cause of a network error, and the code screens test on is unchanged', async () => {
    const s = fs.readFileSync(`${SRC}/services/api.ts`, 'utf8');
    assert.ok(/new AppError\("network", "network_error", \{\s*cause:/.test(s));
    assert.ok(/_response === "string"/.test(s), 'the OS text is optional');
  });
  results.push(await run('3. The reason a queued fix was not sent'));

  /* NEXT-SECTIONS */

  const tot = results.reduce((a, r) => ({ pass: a.pass + r.pass, fail: a.fail + r.fail }), { pass: 0, fail: 0 });
  console.log(`\nEVENT28 TOTAL: ${tot.pass} passed, ${tot.fail} failed`);
  process.exit(tot.fail ? 1 : 0);
})();
