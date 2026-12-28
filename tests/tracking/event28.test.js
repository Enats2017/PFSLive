// Fixes after Bastogne-Wiltz-Bastogne (event 28, 2026-12-27): lost positions on a
// phone with a link but no working data, the full queue, the missing failure
// reason, the log size, the no-internet warning, the Stop that arrived late and
// Start after the finish.   npm run test:event28
// Prove they fail on older code:  APP_SRC=/path/to/old/src npm run test:event28
const assert = require('assert');
const fs = require('fs');
const ts = require('typescript');   // before the harness, which stubs packages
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
  test('a server error (HTTP 500, the 15:21 database lookup failure): the fix is queued and sent again', async () => {
    await start(); await fire(0); const m = await runFor(120, 0);
    M.api.handler = () => Promise.reject(Object.assign(new Error('Server error'), { type: 'server', data: { status: 500 } }));
    M.clock += 60000; await fire(m + 300); const at = M.clock; assert.strictEqual(getQ().length, 1);
    M.api.handler = null; await runFor(180, m + 300); assert.strictEqual(getQ().length, 0);
    assert.strictEqual(sentFixes().filter((b) => Date.parse(b.timestamp) === at).length, 1);
  });
  test('a live send that fails and is not queued either: the anchor stays, so the place is recorded later', async () => {
    await start(); await fire(0); const m = await runFor(120, 0); assert.strictEqual(getQ().length, 0);
    const before = M.store.get(LASTPOS);
    M.clock += 60000; M.api.mode = 'down'; M.store.set(LASTQ, String(M.clock - 10000)); await fire(m + 300);
    assert.ok((await logs()).some((l) => /Location not queued/.test(l)), 'the case is hit'); assert.strictEqual(getQ().length, 0);
    assert.strictEqual(M.store.get(LASTPOS), before);
    M.clock += 65000; await fire(m + 301); assert.strictEqual(getQ().length, 1, 'recorded while standing there');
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

  // ════════════ 4. Log size [#LOG-ROUTINE] ════════════
  test('routine lines once a minute per kind, with the number left out; every other line kept', async () => {
    const { addLog } = GPS();
    for (let i = 0; i < 180; i++) {
      await addLog('🛰️', `Transistor loc — lat:${i}`); await addLog('⏭️', `Throttled — only ${i}s since last send (min 45s) [t]`);
      if (i % 60 === 30) await addLog('✅', `Sent OK — id:${i}`);
      M.clock += 1000;
    }
    const l = await logs();
    assert.strictEqual(l.filter((x) => /^Transistor loc/.test(x)).length, 3); assert.strictEqual(l.filter((x) => /^Throttled/.test(x)).length, 3);
    assert.ok(/\(\+59 more like this\)$/.test(l.filter((x) => /^Transistor loc/.test(x))[1]));
    assert.strictEqual(l.filter((x) => /^Sent OK/.test(x)).length, 3);
  });
  test('nothing that explains a problem is ever left out', async () => {
    const keep = ['Sent OK — id:1', 'API rejected — Location queued (network)', 'Drain stalled 2× — backing off network for 60s', 'Queued fix not sent — network', 'Queue FULL (1500) — thinned by one fix to make room',
      'Finish confirmed by RaceResult (finished=1) — stopping GPS', 'Tracking stopped', 'GPS engines stopped — finish line reached', 'Wake push from the server (app background)', 'Went stationary while the race is on', 'PRESTART_SKIP — fix recorded before the gun (07:00:00)', 'processLocationForSend crashed: x', 'Send gap 90s', 'Skipped — moved only 1.0m (need 15m)'];
    const { addLog } = GPS();
    for (const k of keep) for (let i = 0; i < 3; i++) { await addLog('x', k); M.clock += 1000; }
    const l = await logs();
    for (const k of keep) assert.strictEqual(l.filter((x) => x === k).length, 3, k);
  });
  test('a clock set back does not silence a kind; a new Start begins afresh', async () => {
    const { addLog } = GPS();
    await addLog('x', 'Transistor loc — 1'); M.clock -= 3600000; await addLog('x', 'Transistor loc — 2');
    // only this kind: on the cyber branch loading the GPS module may add 'Engine was on without a session — stopped'
    // (#ORPHAN-ENGINE: the mock engine was left on by an earlier case)
    assert.strictEqual((await logs()).filter((l) => /^Transistor loc/.test(l)).length, 2);
    await start(); await addLog('x', 'Transistor loc — 3');
    assert.ok((await logs()).includes('Transistor loc — 3'));
  });
  test('10 h race day: the log stays far below the server\'s 512 KB cap', async () => {
    const { addLog, getFullTrackingLog } = GPS();
    for (let s = 0; s < 36000; s += 5) {
      M.clock += 5000;
      await addLog('🛰️', 'Transistor loc — lat:50.00663 spd:2.9m/s moving:true'); await addLog('⏭️', 'Throttled — only 20.0s since last send (min 45s) [t]');
      if (s % 60 === 0) { await addLog('📍', 'Sending — lat:50.00663 lon:5.12345 spd:2.9m/s (10.4km/h) bat:70% ele:300m [t]'); await addLog('✅', 'Sent OK — id:1098693 dist_to_finish:29.5611km [t]'); await addLog('⏱️', 'Send gap 60.0s (expected ~60s) [t]'); }
    }
    const size = Buffer.byteLength(JSON.stringify(await getFullTrackingLog()));
    assert.ok(size < 400000, `${size} bytes`);
  });
  test('phone in a pocket: a left-out routine line still saves the lines before it within 15 s', async () => {
    const { AppState } = require('react-native'); const was = AppState.currentState; AppState.currentState = 'background';
    try {
      const { addLog } = GPS(); M.clock += 60000;
      await addLog('x', 'Transistor loc — 1'); M.clock += 1000; await addLog('x', 'Drain stalled 2× — test');
      assert.ok(!/Drain stalled/.test(M.store.get('@PFSLive:trackingLog') || ''), 'not yet written');
      M.clock += 16000; await addLog('x', 'Transistor loc — 2');
      assert.ok(/Drain stalled/.test(M.store.get('@PFSLive:trackingLog') || ''), 'on disk, before the OS can kill the app');
    } finally { AppState.currentState = was; }
  });
  results.push(await run('4. The phone log'));

  // ════════════ 5. No-internet warning [#NOT-SENT-YET] ════════════
  const warned = () => M.notif.pending.find((r) => r.identifier === 'livio-not-sending');
  const N = require('expo-notifications');
  test('nothing sent since the gun: warned after 8 min with its own text, and the log says it was shown', async () => {
    N.getPermissionsAsync = async () => ({ granted: true });
    await start(1); M.api.mode = 'down'; await fire(0);
    const m = await runFor(7 * 60, 0); assert.ok(!warned(), 'not at 7 min');
    await runFor(3 * 60, m);
    assert.strictEqual(warned().content.body, 'home:safety.notSentYetBody');
    assert.strictEqual((await logs()).filter((l) => /^No-internet warning shown .*nothing sent since the start, \d+ fix/.test(l)).length, 1);
  });
  test('after a first sent position the 20 min rule and its text stay', async () => {
    N.getPermissionsAsync = async () => ({ granted: true });
    await start(1); await fire(0); let m = await runFor(120, 0); assert.ok(sentFixes().length > 0);
    M.api.mode = 'down'; m = await runFor(17 * 60, m); assert.ok(!warned());
    await runFor(6 * 60, m); assert.strictEqual(warned().content.body, 'home:safety.notSendingBody');
  });
  test('notifications off, or the call failing: the log says NOT shown, once; tracking goes on', async () => {
    N.getPermissionsAsync = async () => ({ granted: false });
    await start(1); M.api.mode = 'down'; await fire(0); await runFor(12 * 60, 0);
    assert.strictEqual((await logs()).filter((l) => /^No-internet warning NOT shown, notifications are off/.test(l)).length, 1);
    M.store.clear(); await start(1); await fire(0);
    const orig = N.scheduleNotificationAsync;
    N.scheduleNotificationAsync = async (r) => { if (r.identifier === 'livio-not-sending') throw new Error('notifications unavailable'); return orig(r); };
    try { await runFor(12 * 60, 0); } finally { N.scheduleNotificationAsync = orig; }
    assert.strictEqual((await logs()).filter((l) => /^No-internet warning NOT shown: notifications unavailable/.test(l)).length, 1);
    assert.ok(getQ().length > 5);
  });
  test('the new texts exist in en, fr and nl, and the Start popup shows the mobile data line', async () => {
    for (const l of ['en', 'fr', 'nl']) {
      const j = JSON.parse(fs.readFileSync(`${SRC}/i18n/HomeScreen/${l}.json`, 'utf8'));
      for (const v of [j.safety.notSentYetBody, j.startConfirm.mobileData, j.tracking.alreadyFinishedTitle, j.tracking.alreadyFinishedBody]) assert.ok(v && v.trim(), l);
    }
    assert.ok(/t\('home:startConfirm\.mobileData'\)/.test(fs.readFileSync(`${SRC}/screens/HomeScreen.tsx`, 'utf8')));
  });
  results.push(await run('5. The no-internet warning'));

  // ════════════ 6. Stop reaches the server [#STOP-DELIVERED] ════════════
  const PEND = '@PFSLive:pendingFinish', UP = '@PFSLive:logUploaded', PARAMS = '@PFSLive:trackingParams';
  const ls = (n) => Array.from({ length: n }, (_, i) => ({ ts: 1000 + i, icon: 'x', msg: i === n - 1 ? 'Tracking stopped' : 'line ' + i }));
  const stopLogs = () => M.api.posted.filter((p) => /save_tracking_log/.test(p.url)).map((p) => p.body);
  // The full log times out, small bodies get through.
  const weak = () => { M.api.handler = (url, body) => {
    if (/save_tracking_log/.test(url) && body.logs.length > 200) return Promise.reject(Object.assign(new Error('timeout'), { type: 'network' }));
    M.api.posted.push({ url, body }); return Promise.resolve({ success: true, data: { coordinate_id: 1, finished: 0 } });
  }; };
  test('weak network: the last lines go out as a Stop, once; the full log stays pending and follows', async () => {
    weak();
    assert.strictEqual(await L().saveStopLog('2', '12', ls(3000), 40, 0), false, 'full log still to do');
    let s = stopLogs(); assert.strictEqual(s.length, 1);
    assert.strictEqual(s[0].logs[s[0].logs.length - 1].msg, 'Tracking stopped'); assert.strictEqual(s[0].logKind, undefined, 'the server reads it as a Stop');
    assert.strictEqual(s[0].totalSent, 40); assert.ok(/^Short Stop log/.test(s[0].logs[0].msg));
    await L().saveStopLog('2', '12', ls(3000), 40, 0); assert.strictEqual(stopLogs().length, 1, 'not sent twice');
    M.api.handler = null;
    assert.strictEqual(await L().saveStopLog('2', '12', ls(3000), 40, 0), true); assert.strictEqual(stopLogs()[1].logs.length, 3000);
  });
  test('good network: one upload; no network: false and nothing marked; a short log is not sent again as short', async () => {
    assert.strictEqual(await L().saveStopLog('2', '12', ls(3000), 1, 0), true); assert.strictEqual(stopLogs().length, 1);
    M.api.mode = 'down'; assert.strictEqual(await L().saveStopLog('2', '12', ls(3001), 1, 0), false); assert.ok(!M.store.has('@PFSLive:shortStopSent'));
    let tries = 0; M.api.handler = () => { tries++; return Promise.reject(new Error('x')); };
    assert.strictEqual(await L().saveStopLog('2', '12', ls(100), 1, 0), false); assert.strictEqual(tries, 1);
  });
  const stopped = async (n = 300) => {
    for (let i = 0; i < n; i++) await GPS().addLog('x', 'ride ' + i);
    await GPS().addLog('x', 'Tracking stopped');
    M.store.set(PEND, JSON.stringify({ participantId: '2', eventId: '12', sent: 77, queued: 0 }));
  };
  test('wake push after a Stop whose log never arrived: sent now, then settled; a second wake sends nothing', async () => {
    await stopped(); await GPS().wakeFromPush();
    const s = stopLogs(); assert.strictEqual(s.length, 1); assert.strictEqual(s[0].totalSent, 77); assert.strictEqual(s[0].logKind, undefined);
    assert.ok(!s[0].logs.some((e) => /^Wake push from the server/.test(e.msg)), 'the server must not take it for a mid-race upload');
    assert.ok(!M.store.has(PEND)); assert.strictEqual(M.store.get(UP), '1');
    await GPS().wakeFromPush(); assert.strictEqual(stopLogs().length, 1);
  });
  test('wake push, still no network: stays pending, the claim is given back, the next wake succeeds', async () => {
    await stopped(); M.api.mode = 'down'; await GPS().wakeFromPush();
    assert.ok(M.store.has(PEND)); assert.ok(!M.store.has(UP));
    M.api.mode = 'ok'; await GPS().wakeFromPush(); assert.strictEqual(stopLogs().length, 1); assert.ok(!M.store.has(PEND));
  });
  test('wake push: never beside a Stop or a Start, never for a live session, nothing without a pending Stop', async () => {
    const { trackingLifecycle: lc } = load('services/trackingLifecycle');
    await GPS().wakeFromPush(); assert.strictEqual(stopLogs().length, 0);
    await stopped();
    const rel = lc.beginStop(); await GPS().wakeFromPush(); assert.strictEqual(stopLogs().length, 0, 'Stop running'); rel();
    lc.startingRef.current = true; lc.startingAtRef.current = M.clock; await GPS().wakeFromPush(); assert.strictEqual(stopLogs().length, 0, 'Start running');
    lc.startingRef.current = false; await GPS().wakeFromPush(); assert.strictEqual(stopLogs().length, 1); assert.strictEqual(lc.isStopping(), false, 'lock released');
  });
  test('a finish in the background with a weak network: the short log goes out, the full one stays pending', async () => {
    await start(); for (let i = 0; i < 300; i++) await GPS().addLog('x', 'ride ' + i);
    weak(); await GPS().finishBackgroundStop('2', '12');
    assert.strictEqual(stopLogs().length, 1); assert.ok(M.store.has(PEND)); assert.ok(!M.store.has(UP)); assert.ok(!M.store.has(PARAMS));
  });
  test('Stop log still pending, then Start of the same race: sent as interim, never as a Stop of the new session', async () => {
    await stopped(); await start(); await settle();
    const s = stopLogs(); assert.strictEqual(s.length, 1); assert.strictEqual(s[0].logKind, 'interim');
  });
  test('Stop log still pending, then Start of another race on a weak network: the short Stop log goes out', async () => {
    await stopped(); M.store.set(PEND, JSON.stringify({ participantId: '9', eventId: '11', sent: 77, queued: 0 }));
    weak(); await start(); await settle(40);
    const s = stopLogs(); assert.strictEqual(s.length, 1);
    assert.deepStrictEqual([s[0].participantId, s[0].eventId, s[0].logKind], ['9', '11', undefined]); assert.ok(/^Short Stop log/.test(s[0].logs[0].msg));
  });
  test('a finish found in a drain: the watchdog is off before the log upload, not after it', async () => {
    await start(); await fire(0); assert.ok(M.notif.pending.some((n) => n.identifier === 'livio-tracking-watchdog'), 'armed');
    let armed = null; M.api.handler = (url) => { if (/save_tracking_log/.test(url) && armed === null) armed = M.notif.pending.some((n) => n.identifier === 'livio-tracking-watchdog'); return Promise.resolve({ success: true }); };
    await GPS().finishBackgroundStop('2', '12'); assert.strictEqual(armed, false);
  });
  test('a new Start during the upload of an old Stop log: its own upload flag is left alone', async () => {
    await stopped(); M.api.handler = (url) => { if (/save_tracking_log/.test(url)) M.store.delete(UP); return Promise.resolve({ success: true }); };
    await GPS().wakeFromPush(); assert.ok(!M.store.has(UP), 'no "1" for the new session');
  });
  test('a waiting Start allows for a normal Stop: 30 s drain + 12 s + short log', async () => {
    const short = Number(/SHORT_STOP_TIMEOUT_MS = ([\d_]+)/.exec(fs.readFileSync(`${SRC}/services/locationService.ts`, 'utf8'))[1].replace(/_/g, ''));
    const wait = Number(/START_WAIT_FOR_STOP_MS = (\d+) \* 1000/.exec(fs.readFileSync(`${SRC}/screens/HomeScreen.tsx`, 'utf8'))[1]) * 1000;
    assert.ok(30000 + 12000 + short + 5000 <= wait && wait < 60000, `${short} / ${wait}`);
  });
  test('app closed during the Stop upload, reopened within the minute and left open: the Stop still goes out by itself', async () => {
    const s = fs.readFileSync(`${SRC}/screens/HomeScreen.tsx`, 'utf8').replace(/\r/g, '');
    const at = s.lastIndexOf('useEffect(() => {', s.indexOf('const drainPendingFinish = async () => {')) + 'useEffect(() => {'.length;
    const end = s.indexOf('sub.remove(); };', at) + 'sub.remove(); };'.length;
    const js = ts.transpileModule('function eff() {' + s.slice(at, end) + '}', { compilerOptions: { target: 'ES2020' } }).outputText;
    const G = GPS(), timers = [], sent = [];
    const deps = { ...G, trackingLifecycle: load('services/trackingLifecycle').trackingLifecycle, locationQueueService: Q().locationQueueService, AsyncStorage: require('@react-native-async-storage/async-storage').default,
      isTracking: async () => false, getFullTrackingLog: async () => ls(5), AppState: { addEventListener: () => ({ remove() {} }) }, API_CONFIG: { DEBUG: false },
      locationService: { saveStopLog: async (p, e, l) => { sent.push([p, e, l.length]); return true; }, saveTrackingLog: async (p, e, l) => { sent.push([p, e, l.length]); return true; } },
      setTimeout: (f, ms) => timers.push({ f, ms }), clearTimeout: (id) => { timers[id - 1].off = true; } };
    const run1 = () => new Function(...Object.keys(deps), js + '; return eff();')(...Object.values(deps));
    M.store.set(PEND, JSON.stringify({ participantId: '2', eventId: '12', sent: 12, queued: 0 })); M.store.set(UP, G.logClaimValue(M.clock - 20000));
    const stop = run1(); await settle(40);
    assert.deepStrictEqual(sent, [], 'the claim may still be running'); assert.strictEqual(timers.length, 1, 'one look later');
    M.clock += timers[0].ms; timers[0].f(); await settle(40);
    assert.deepStrictEqual(sent, [['2', '12', 5]]); assert.strictEqual(M.store.get(UP), '1'); assert.ok(!M.store.has(PEND)); assert.strictEqual(timers.length, 1, 'no loop');
    stop(); M.store.set(PEND, JSON.stringify({ participantId: '2', eventId: '12' })); M.store.set(UP, G.logClaimValue(M.clock));
    const stop2 = run1(); await settle(40); stop2(); assert.ok(timers[1].off, 'cleared with the screen');
  });
  results.push(await run('6. The Stop reaches the server'));

  // ════════════ 8. Start after the finish [#ALREADY-FINISHED] ════════════
  const ax = require('axios').default;
  const ping = async (over = {}, answer = { already_finished: 1 }, wait = 0) => {
    const orig = ax.post; const bodies = [];
    ax.post = async (u, b) => { bodies.push(b); M.clock += wait; return { data: { success: true, data: answer } }; };
    try { return [await load('services/trackingStartService').sendTrackingStartPing({ participantId: '2', eventId: '12', startedAfterGun: true, isStillTracking: () => true, sleep: async () => {}, ...over }), bodies]; } finally { ax.post = orig; }
  };
  test('Start after the gun asks; "already finished" comes back as finished', async () => {
    const [r, b] = await ping(); assert.strictEqual(r, 'finished'); assert.strictEqual(b[0].finishCheck, 1);
    assert.strictEqual((await ping({}, { started_at: 'x' }))[0], 'sent');
  });
  test('before the gun, or answered more than 2 min after the tap: never finished', async () => {
    const [r, b] = await ping({ startedAfterGun: false }); assert.strictEqual(r, 'sent'); assert.ok(!('finishCheck' in b[0]));
    assert.strictEqual((await ping({}, { already_finished: 1 }, 3 * 60000))[0], 'sent');
  });
  test('a start ping delivered late from the background never asks (the runner may really have finished since)', async () => {
    const T = load('services/trackingStartService'); const orig = ax.post; const bodies = [];
    M.store.set(T.PENDING_START_PING_KEY, JSON.stringify({ participantId: '2', eventId: '12', diag: {} })); M.store.set(PARAMS, JSON.stringify({ participantId: '2', eventId: '12' }));
    ax.post = async (u, b) => { bodies.push(b); return { data: { success: true, data: { already_finished: 1 } } }; };
    try { assert.strictEqual(await T.flushPendingStartPing(), 'sent'); } finally { ax.post = orig; }
    assert.ok(!('finishCheck' in bodies[0]));
  });
  test('HomeScreen: stops quietly, says why, and leaves a refused Stop to the finish tick', async () => {
    const s = fs.readFileSync(`${SRC}/screens/HomeScreen.tsx`, 'utf8').replace(/\r/g, '');
    const at = s.indexOf("if (result !== 'finished' || !isGPSActiveRef.current\n"); assert.ok(at > 0);
    const body = s.slice(at, s.indexOf('}).catch(', at));
    for (const [accepted, mounted, epoch, stops = 7] of [[true, true, 4], [false, true, 4], [true, false, 4], [true, true, 5], [true, true, 4, 8], [true, false, 4, 8]]) {
      const o = []; await new Function('mountedRef', 'pingEpoch', 'result', 'isGPSActiveRef', 'addLog', 'endFinishedStartRef', 'toastSuccess', 't', 'trackingLifecycle', 'AsyncStorage', 'RACE_FINISHED_KEY', 'return (async () => {' + body + '})();')(
        { current: mounted }, '4/7', 'finished', { current: true }, async () => {}, { current: async (x) => { o.push(x); return accepted; } }, (a) => o.push(a), (k) => k, { holder: () => null, startEpoch: () => epoch, stopEpoch: () => stops }, { setItem: async (k, v) => o.push([k, v]) }, 'F');
      const stop = { raceAlreadyFinished: true, quiet: true };
      assert.deepStrictEqual(o, epoch !== 4 || stops !== 7 ? [] : !mounted ? [['F', '1']] : [stop, accepted ? 'home:tracking.alreadyFinishedTitle' : ['F', '1']], JSON.stringify([accepted, mounted, epoch, stops]));
    }
    assert.ok(/\}, \[runStopGPSTracking\]\);\n  endFinishedStartRef\.current = stopGPSTracking;/.test(s));
  });
  results.push(await run('8. Start after the finish'));

  const tot = results.reduce((a, r) => ({ pass: a.pass + r.pass, fail: a.fail + r.fail }), { pass: 0, fail: 0 });
  console.log(`\nEVENT28 TOTAL: ${tot.pass} passed, ${tot.fail} failed`);
  process.exit(tot.fail ? 1 : 0);
})();
