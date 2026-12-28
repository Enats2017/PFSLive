import { apiClient } from './api';
import { API_CONFIG, getApiEndpoint } from '../constants/config';
import { locationQueueService, QueuedLocation } from './locationQueueService';
import { trackingSafetyService } from './trackingSafetyService';
import { Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { TrackingLogEntry, RACE_FINISHED_KEY } from './gpsService';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Mirror of gpsService's BACKGROUND_SENT_COUNT_KEY — declared locally to avoid
// a circular import. processQueue bumps it per drained fix so the counter is
// LIVE before finishBackgroundStop reads it for the tracking-log upload.
const BACKGROUND_SENT_COUNT_KEY = '@PFSLive:bgSentCount';
// Mirror of gpsService's DRAIN_FAILS_KEY (local for the same reason). Cleared
// when a queue pass delivers something — see processQueue's return.
const DRAIN_FAILS_KEY_LOCAL = '@PFSLive:drainFailStreak';

// Mirror of gpsService's FINISH_LINE_THRESHOLD_KM (0.05 = 50m) — the distance
// under which a `finish_source: 'distance'` finish is believed.
const FINISH_LINE_THRESHOLD_KM = 0.05;

// How many times one queued fix may be rejected by the server before it is
// discarded to unblock everything behind it. Only counts CLIENT-side rejections
// (see the drain's catch) — transient failures never increment it.
const MAX_FIX_ATTEMPTS = 5;

// Codes from insert_participant_location_api.php that mean THIS FIX will never be
// accepted, no matter how many times it is retried. Anything NOT on this list —
// insert_failed (the DB write failed), unauthorized (token expired mid-race),
// unknown_error, a 429 rate-limit, or any code the backend adds later — is
// transient or recoverable and MUST stay queued.
//
// Allowlist, not denylist, ON PURPOSE. ApiSecurity::respondError() defaults to
// HTTP 400 and api.ts's handleError maps EVERY 4xx to type:'empty', so the app
// cannot tell "your fix is malformed" from "our database is down" — both arrive
// identically. Defaulting to discard deletes real GPS positions during a backend
// outage; defaulting to keep only risks a queue wedge that clears itself once the
// backend recovers. Keep the failure mode on the safe side.
const PERMANENT_REJECT_CODES = new Set([
  'participant_id_invalid',
  'event_id_invalid',
  'latitude_invalid',
  'latitude_out_of_range',
  'longitude_invalid',
  'longitude_out_of_range',
  'participant_not_found',
  'fix_not_object',
]);

// Absolute wall-clock timeout. axios's own `timeout` does NOT reliably fire on
// a half-open socket (cell drops mid-request, no FIN/RST) — the request can hang
// for minutes. Promise.race against a real timer guarantees the await resolves
// within `ms` no matter what the socket does, so the send/drain/mutex budgets
// downstream actually hold.
/**
 * Compact, bounded description of a send failure for the on-device log.
 * Bounded on purpose: this string ends up in every rejected-fix log line, and
 * the log is capped, so it must stay short and must never carry a server body.
 */
function _describeSendError(error: any): string {
  if (!error) return 'network error';
  const status = error?.status ?? error?.response?.status;
  const type = error?.type;               // AppError: 'network' | 'server' | 'empty'
  const code = error?.code;               // AppError code, or axios ECONNABORTED etc
  // Rate limiting is the one we most need to spot at a glance: api.ts's
  // handleError throws away the HTTP status, but the server's 429 body text
  // survives in `code`, so match on that. 617 rejections on 2026-08-23 clustered
  // across runners in the same minute and we could not tell whether they were
  // 429s — this makes that answerable from the log alone.
  const codeStr = code ? String(code) : '';
  if (/rate limit/i.test(codeStr)) return 'HTTP 429 rate limited';

  const parts: string[] = [];
  if (status) parts.push(`http ${status}`);
  if (type) parts.push(String(type));
  if (codeStr && codeStr !== String(type)) parts.push(codeStr.slice(0, 40));
  if (error?.data?.cause) parts.push(String(error.data.cause).slice(0, 80));
  if (!parts.length) {
    const m = String(error?.message ?? '').slice(0, 60);
    parts.push(m || 'network error');
  }
  return parts.join(' ');
}

// [#STOP-DELIVERED] see saveStopLog. 12 s for the full log + 6 s for the short one
// stay inside trackingLifecycle's LOG_RETRY_WAIT_MS (20 s): a Start or Stop waiting
// for the retry still gets its turn.
const SHORT_STOP_KEY = '@PFSLive:shortStopSent';
const SHORT_STOP_LINES = 150;
const SHORT_STOP_TIMEOUT_MS = 6000;

// ✅ [#DRAIN-REASON] (2026-12-28, Bastogne) Why the backlog is not going out. A
// failed queued send only broke the loop: 2,490 "Drain stalled" lines and not one
// said timeout, DNS, no data or a server answer. Logged when the reason changes,
// and again every 10 min while it lasts; a delivered fix starts afresh.
const DRAIN_REASON_REPEAT_MS = 10 * 60 * 1000;
let _drainReason = '';
let _drainReasonAt = 0;
const _logDrainFailure = async (error: any): Promise<void> => {
  try {
    const reason = `${_describeSendError(error)} | network: ${locationQueueService.lastNetwork()}`;
    const now = Date.now();
    if (reason === _drainReason && now >= _drainReasonAt && now - _drainReasonAt < DRAIN_REASON_REPEAT_MS) return;
    _drainReason = reason;
    _drainReasonAt = now;
    const { addLog } = require('./gpsService');
    await addLog('🔴', `Queued fix not sent — ${reason}`);
  } catch { /* logging must never break the drain */ }
};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

export interface LocationData {
  latitude: number;
  longitude: number;
  altitude?: number;
  accuracy?: number;
  altitudeAccuracy?: number;
  timestamp: string;
  speed?: number;
  heading?: number;
  speedAccuracy?: number;
  isMock?: boolean;
  elevation?: number;
  elevationGain?: number;
  batteryLevel?: number;
  batteryCharging?: boolean;
  isMoving?: boolean;
}

export interface SendLocationResponse {
  success: boolean;
  message: string;
  locationId?: string;
  /** Route km remaining to next checkpoint. */
  distance_to_next_cp?: number | null;
  /** Route km remaining to finish line — used by background task
   *  to activate 5s finish-approach interval when ≤ 1km to finish.
   *  More reliable than distance_to_next_cp which points to any CP. */
  distance_to_finish_km?: number | null;
  /** ✅ Finished flag (1/0) from the API. Background task uses this
   *  (AND-ed with the local distance / sentCount / nearFinish guards) to
   *  auto-stop tracking. Partner+RR: finish timing mat crossed.
   *  Custom / non-RR: server saw distance_to_finish_km ≤ 50m. */
  finished?: number;
  /** ✅ How `finished` was determined:
   *   'rr'       → RR recorded the finish crossing (authoritative — trust
   *                finished=1 alone, GPS distance can lag).
   *   'distance' → derived from distance_to_finish_km ≤ 50m (apply GPS guards). */
  finish_source?: 'rr' | 'distance';
  /** ✅ Finish-line coordinates (once known) — cached client-side so the
   *  background task can activate the 5s finish-approach OFFLINE. */
  finish_lat?: number | null;
  finish_lon?: number | null;
}

// [#HB-DIAG] Optional heartbeat fields; the server whitelists them (digits, 0/1,
// one word for src) and appends them to the HEARTBEAT PING line.
export interface HeartbeatDiag {
  queue?: number;          // fixes in the live queue
  orphans?: number;        // leftovers from ended sessions
  battery?: number;        // 0-100
  moving?: boolean;        // engine state (foreground listener only)
  finishPending?: boolean; // raceFinished set while the session still exists
  online?: boolean;        // network as the app sees it (no probe)
  src?: 'fg' | 'bg' | 'headless';
  // [#HB-PULSE] (2026-11-08) what sent the ping: the engine heartbeat, a fix
  // (the heartbeat hardly fires since the engine is kept moving), or a wake push.
  via?: 'hb' | 'fix' | 'push';
}

// Standard backend response format
interface StandardApiResponse<T = any> {
  success: boolean;
  data: T;
  error: string | null;
}

// ✅ Mutex — prevents concurrent processQueue() calls from sending duplicates.
// Race condition confirmed in client ride data (2026-05-27):
//   ids 693/695, 696/697 etc — same coord sent twice, same recorded_at second.
// Cause: AppState listener (app foregrounded) AND 10s interval timer BOTH
// call processQueue() simultaneously when network recovers after a gap.
// Without this lock each queued item is read by both calls → double send.
// Module-level so it persists across all calls within the same JS context.
let _isProcessingQueue = false;
// Separate lock for drainOrphans() — it never runs alongside a live session.
let _isDrainingOrphans = false;
// drainOrphans saves its progress this often (see [#FINISH-PARK-BACKLOG] there).
const ORPHAN_COMMIT_EVERY = 25;

export const locationService = {
  /**
   * Send location to API (with network check and queuing)
   */
  async sendLocation(
    participantId: string,
    eventId: string,
    location: LocationData,
    queueIfOffline: boolean = true,
    isQueued: boolean = false,          // ← NEW: true when drained from the offline queue
    // [#LOC-LOG-QUEUE] (2026-11-08) Fixes still waiting behind this queued one.
    // Logged by the server ("queued left:N"): after GTLC Winter nothing showed
    // whether p6755's phone still held the end of the race (it stopped at km 74).
    queueLeft?: number,
  ): Promise<SendLocationResponse> {
    // Check network connection
    const hasNetwork = await locationQueueService.hasNetwork();

    if (!hasNetwork) {
      if (queueIfOffline) {
        const queuedLocation: QueuedLocation = {
          ...location,
          participantId,
          eventId,
          queuedAt: new Date().toISOString(),
          retryCount: 0,
        };
        const stored = await locationQueueService.addToQueue(queuedLocation);
        if (API_CONFIG.DEBUG) console.log('📦 Location queued (offline)');
        if (!stored) return { success: false, message: 'Location not queued — queue throttle (offline)' };
      }

      return {
        success: false,
        message: 'Location queued (offline)',
      };
    }

    if (API_CONFIG.USE_MOCK_DATA) {
      if (API_CONFIG.DEBUG) console.log('🎭 [MOCK] Location sent');
      
      return {
        success: true,
        message: 'Location sent successfully (mock)',
        locationId: `loc_${Date.now()}`,
      };
    }

    try {
      const url = getApiEndpoint(API_CONFIG.ENDPOINTS.PARTICIPANT_LOCATION);
      const headers = await API_CONFIG.getHeaders();

      const requestBody = {
        participantId,
        eventId,
        latitude: location.latitude,
        longitude: location.longitude,
        altitude: location.altitude,
        accuracy: location.accuracy,
        altitude_accuracy: location.altitudeAccuracy,
        timestamp: location.timestamp,
        speed: location.speed,
        heading: location.heading,
        speed_accuracy: location.speedAccuracy,
        is_mock: location.isMock || false,
        elevation_gain: location.elevationGain,
        battery_level: location.batteryLevel,
        battery_charging: location.batteryCharging,
        is_moving: location.isMoving,
        is_queued: isQueued ? 1 : 0,
        ...(isQueued && typeof queueLeft === 'number' && queueLeft >= 0 ? { queue_left: queueLeft } : {}),
      };

      if (API_CONFIG.DEBUG) {
        console.log("🚀 API REQUEST BODY:", requestBody);
        console.log("📍 participantId:", participantId);
        console.log("🏁 eventId:", eventId);
        console.log("🌍 location object:", location);
      }

      // ✅ Short timeout — don't block GPS callback on slow race-day networks.
      // axios `timeout` is the first line, but it doesn't reliably fire on a
      // half-open socket, so withTimeout() enforces a HARD ceiling (10s) that
      // always rejects — keeping the send/drain/mutex budgets honest.
      const apiResponse = await withTimeout(
        apiClient.post<StandardApiResponse>(url, requestBody, { headers, timeout: 8000 }),
        10000,
        'sendLocation'
      );

      if (API_CONFIG.DEBUG) console.log("📥 API RAW RESPONSE:", apiResponse);

      // Extract from standard backend response format
      const success = apiResponse.success === true;
      const data: any = apiResponse.data || {};
      const error = apiResponse.error;

      // Normalize response
      const normalizedResponse: SendLocationResponse = {
        success: success,
        message: success
          ? 'Location saved successfully'
          : (error || 'Failed to save location'),
        locationId: data.coordinate_id || data.locationId,
        // ✅ Pass through finish-line distances so the background task can
        // detect finish-line proximity and switch to 5s interval.
        // distance_to_finish_km is preferred — it targets the finish specifically.
        // distance_to_next_cp is kept as legacy / fallback.
        distance_to_next_cp: data.distance_to_next_cp ?? null,
        distance_to_finish_km: data.distance_to_finish_km ?? null,
        finish_lat: data.finish_lat ?? null,
        finish_lon: data.finish_lon ?? null,
        // ✅ Pass through finished flag (1/0) so the background task can auto-stop.
        // Coerce to number; default 0 when absent so the gpsService AND-condition
        // (serverFinished === 1) simply stays false on older API responses.
        finished: Number(data.finished ?? 0),
        // ✅ Finish authority — tells the background task whether to trust `finished`
        // alone ('rr') or apply its GPS guards ('distance'). Default 'distance' when
        // absent (older API) so guards are applied conservatively.
        finish_source: (data.finish_source === 'rr') ? 'rr' : 'distance',
      };

      // A real accepted send proves the network works, whatever NetInfo says.
      // It also restarts the safety net's "recording but not sending" clock and
      // withdraws that warning if it was shown (trackingSafetyService, 7).
      if (normalizedResponse.success) {
        locationQueueService.markSendSucceeded();
        void trackingSafetyService.onSent();
      }

      if (API_CONFIG.DEBUG) {
        if (normalizedResponse.success) {
          console.log('✅ Location sent, ID:', normalizedResponse.locationId);
        } else {
          console.log('⚠️ Location failed:', error);
        }
      }

      return normalizedResponse;
    } catch (error: any) {
      if (API_CONFIG.DEBUG) {
        console.error('❌ Failed to send location:', error.message);
      }

      // ✅ Queue if failed and queuing is enabled.
      // Do NOT re-throw after queuing — location is safely stored in queue,
      // and re-throwing crashes the background task causing Android to apply
      // exponential backoff and stop scheduling it entirely.
      // Only re-throw when queueIfOffline=false (processQueue calls) so the
      // caller can break its retry loop correctly.
      if (queueIfOffline) {
        const queuedLocation: QueuedLocation = {
          ...location,
          participantId,
          eventId,
          queuedAt: new Date().toISOString(),
          retryCount: 0,
        };
        const stored = await locationQueueService.addToQueue(queuedLocation);
        if (API_CONFIG.DEBUG) console.log('📦 Location queued (error)');
        // Carry WHY it failed into the message. Every failure class — HTTP 429
        // rate-limit, 5xx, 404, DNS, socket timeout — used to collapse into the
        // single string "Location queued (network error)", which made the
        // 2026-08-23 race undiagnosable: 617 rejections and no way to tell a
        // server rate-limit from a runner losing signal. apiClient throws
        // AppError{type, code}; withTimeout throws a plain Error.
        return {
          success: false,
          message: stored
            ? `Location queued (${_describeSendError(error)})`
            : `Location not queued — queue throttle (${_describeSendError(error)})`,
        };
      }

      throw error;  // only re-throw when not queuing (processQueue path)
    }
  },

  /**
   * Process queued locations (send when network is back).
   *
   * ✅ MUTEX PROTECTED — only one processQueue() runs at a time.
   * Called concurrently from:
   *   1. AppState listener — when app returns to foreground
   *   2. 10s interval timer — queueProcessorRef in HomeScreen
   *   3. stopGPSTracking() — drain on session end
   * Without the mutex, all three can overlap on network recovery,
   * reading the same queue snapshot and sending each item 2-3 times.
   */
  async processQueue(participantId: string, eventId: string): Promise<number> {
    // ✅ Mutex check — bail immediately if another call is in progress.
    // Use _isProcessingQueue flag at module level so it persists across
    // all callers within the same JS context.
    if (_isProcessingQueue) {
      if (API_CONFIG.DEBUG) console.log('⏭️ processQueue: already running — skipping to prevent duplicates');
      // -1 = "busy", NOT "drained nothing". Returning 0 made the caller's wedge guard
      // count a healthy skip as a failed drain: HomeScreen's 10s queueProcessor and the
      // live-send drain contend constantly, so two collisions opened a 60s offline
      // cooldown on a perfectly good network. That signature ("Drain stalled 2× —
      // backing off network for 60s") appeared in 65 of 141 logs on 2026-09-05/06.
      // Every other caller guards with `> 0`, so -1 is inert for them.
      return -1;
    }

    const hasNetwork = await locationQueueService.hasNetwork();
    if (!hasNetwork) return 0;

    const queue = await locationQueueService.getQueue();
    if (queue.length === 0) return 0;

    // ✅ Acquire lock AFTER early exits — no point locking if there's nothing to do
    _isProcessingQueue = true;

    if (API_CONFIG.DEBUG) {
      console.log(`📤 Processing ${queue.length} queued locations...`);
    }

    let sentCount = 0;
    let alreadyRemoved = false; // set when the finish-during-drain path removes early
    let finishDetected = false; // finish seen mid-drain — teardown at the end of this pass
    let finishSource: 'rr' | 'distance' = 'distance';
    // 50 (was 10): a multi-minute outage buffers >10 fixes; draining only 10 per
    // call let the live fix overtake the rest, which the server then stale-dropped.
    const batchSize = 50;

    try {
      for (let i = 0; i < Math.min(queue.length, batchSize); i++) {
        const queuedLocation = queue[i];

        try {
          const qResult = await this.sendLocation(
            queuedLocation.participantId,
            queuedLocation.eventId,
            {
              latitude: queuedLocation.latitude,
              longitude: queuedLocation.longitude,
              altitude: queuedLocation.altitude || queuedLocation.elevation, // ✅ FIX
              accuracy: queuedLocation.accuracy,
              timestamp: queuedLocation.timestamp,
              speed: queuedLocation.speed,
              heading: queuedLocation.heading,
              elevationGain: queuedLocation.elevationGain,
              batteryLevel: queuedLocation.batteryLevel,
              batteryCharging: queuedLocation.batteryCharging,
              isMoving: queuedLocation.isMoving,
            },
            false,
            true,          // ← this fix came from the offline queue
            queue.length - i - 1,   // still queued behind it (server log only)
          );

          // ⚠️ DATA LOSS GUARD — do not remove. PREVENTATIVE, not a past fix.
          //
          // sendLocation RESOLVES with { success:false } (it does not throw) when
          // the network drops mid-drain or the API rejects the fix. Falling
          // through to sentCount++ lets removeFromQueue(sentCount) splice those
          // fixes out of the queue, so a cell dropout during a 50-fix drain could
          // delete up to 50 real positions while reporting them as sent.
          //
          // NOT observed on 2026-08-23 — that race lost nothing. An earlier
          // version of this comment cited a session with total_sent=604 against 7
          // "Sent OK" lines as proof. That was a misreading: drained fixes log once
          // per BATCH ("Drained N queued fix(es)"), not per fix, and the on-device
          // log is capped, so "Sent OK" can never be expected to match the counter.
          // The real evidence says the opposite — every one of the 149 sessions
          // ended with total_queued = 0, and the server accepted MORE fixes (27,822)
          // than the clients counted as sent (24,728 once duplicate uploads are
          // collapsed). The hazard below is real in code; it simply never fired.
          //
          // break, not continue: removeFromQueue() splices from the HEAD by count,
          // so the drained prefix must stay contiguous. Stopping here leaves this
          // fix and everything behind it in the queue for the next pass.
          if (!qResult || qResult.success !== true) {
            try {
              const { addLog } = require('./gpsService');
              await addLog('🔴', `Drain halted — fix not accepted (${qResult?.message ?? 'unknown'}); ${sentCount} sent, rest kept queued`);
            } catch { /* silent */ }
            break;
          }

          sentCount++;

          // ✅ Keep the cumulative session counter live AS WE DRAIN. finishBackgroundStop
          // (below, once the queue empties) reads BACKGROUND_SENT_COUNT_KEY for the log
          // upload — bumping it only in the callers after return meant the finish log
          // carried the pre-drain value (2 instead of 12).
          try {
            const _cStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
            const _c = _cStr ? (parseInt(_cStr) || 0) : 0;
            await AsyncStorage.setItem(BACKGROUND_SENT_COUNT_KEY, String(_c + 1));
          } catch { /* silent */ }

          // ✅ FINISH-DURING-DRAIN — full background teardown.
          // A finish can cross while we're draining the offline backlog (runner
          // crossed the line with no signal; the queue flushes on reconnect in a
          // background Transistor wake). The live-path auto-stop in
          // processLocationForSend never sees this, and if the runner stopped at
          // the line no live fix will come to trigger it — so we must do the WHOLE
          // stop here, in the background, without waiting for foreground:
          //   1. set RACE_FINISHED_KEY  (so HomeScreen's poll is a no-op-safe
          //      second stop if/when it ever foregrounds, and the watchdog won't
          //      resurrect the engine),
          //   2. remove the fixes we've drained so far from the queue (BEFORE
          //      teardown — _doFullStop doesn't touch the queue, and we're about
          //      to break),
          //   3. upload the tracking log from the background (finishBackgroundStop),
          //   4. tear down the engine + listeners.
          // The finish may NOT land on the fix you'd expect (the server's
          // MIN_FIXES_FOR_FINISH guard can hold it to a later backlog fix), so we
          // check EVERY drained fix. Idempotent: if the foreground stop later runs,
          // LOG_UPLOADED_KEY prevents a double upload and _doFullStop is safe twice.
          // ✅ Same authority split as the live path (gpsService's shouldStop):
          // 'rr' is definitive and needs no GPS corroboration — that is exactly
          // the 4.5h-outage case described below, where RaceResult had already
          // recorded the finish. A 'distance' finish is only the server's read of
          // the GPS, so require the server to also say the runner is ON the line
          // (≤50m) and past the opening fixes. Before this, ANY finished=1 on any
          // drained fix tore the session down irreversibly with nothing to veto it.
          //
          // Deliberately NOT checking gpsService's nearFinish latch here, unlike
          // the live path: that latch tracks where the runner is NOW, while these
          // fixes are a replay of where they WERE. A runner who went offline at
          // km 10 and crossed the line offline never had a live ≤1km fix to set
          // it, so requiring it would veto exactly the finish this drain exists
          // to catch. sentCount is safe to use — the drain bumps it itself above.
          let qFinished = qResult && (qResult.finished === 1 || (qResult.finished as any) === '1');
          if (qFinished && (qResult!.finish_source ?? 'distance') !== 'rr') {
            const qDtf = qResult!.distance_to_finish_km ?? null;
            let qSent = 0;
            try {
              qSent = parseInt((await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY)) || '0', 10) || 0;
            } catch { /* silent — a storage failure must not fabricate a finish */ }
            if (!(qDtf !== null && qDtf <= FINISH_LINE_THRESHOLD_KM && qSent >= 3)) {
              // addLog, NOT console.log: this is the one drain decision that can
              // swallow a finish, and Metro's release minifier drops console.*
              // (see CLAUDE.md) — it would have been invisible in production,
              // exactly where you need it. Matches the 'Drain halted' and 'Fix
              // rejected' lines above, which go into the uploaded tracking log.
              try {
                const { addLog } = require('./gpsService');
                await addLog('⏭️', `Finish held during drain — server said finished but source=distance and dtf=${qDtf}, sent=${qSent} (need dtf<=${FINISH_LINE_THRESHOLD_KM} and sent>=3)`);
              } catch { /* logging must never break the drain */ }
              qFinished = false;
            }
          }

          if (qFinished) {
            // ⚠️ DO NOT tear down or clear the queue here while a backlog remains.
            //
            // The fixes still queued are NOT "post-finish stragglers". On a long
            // outage they are the runner's ENTIRE RACE — recorded BEFORE the finish
            // and still waiting to upload. Tearing down + clearQueue() at this point
            // DELETED hours of real data: a runner with no signal for 4.5h had his
            // whole track wiped 3 seconds after reconnecting, because RaceResult had
            // already recorded his finish, so the very FIRST drained fix came back
            // finished=1 and everything behind it was thrown away.
            //
            // So: remember the finish and KEEP DRAINING this pass. Teardown happens
            // after the loop; whatever is still queued then is PARKED for the
            // leftover upload, never cleared [#FINISH-PARK-BACKLOG].
            if (API_CONFIG.DEBUG) console.log('🏆 Finish detected during drain — finishing only AFTER the backlog drains');
            finishDetected = true;
            finishSource = (qResult!.finish_source ?? 'distance') === 'rr' ? 'rr' : 'distance';
            // RACE_FINISHED_KEY is deliberately NOT set here — setting it now makes
            // the gpsService drain loop break out and the watchdog treat the session
            // as over mid-pass. It's set at teardown below, after the parking.
          }
        } catch (error: any) {
          if (API_CONFIG.DEBUG) {
            console.error('❌ Failed to send queued location');
          }
          await _logDrainFailure(error);

          // QUEUE WEDGE GUARD.
          //
          // A fix the server rejects OUTRIGHT throws on every pass, so it stayed
          // at the head of the queue and blocked every fix behind it for the rest
          // of the race — 101 of 149 sessions logged "Drain stalled" on
          // 2026-08-23. retryCount already existed on QueuedLocation but was
          // never incremented or read.
          //
          // Only a fix the backend will NEVER accept is discarded, and only when
          // its code is on the PERMANENT_REJECT_CODES allowlist above.
          //
          // This used to be a denylist — "discard anything type:'empty' that does
          // not look rate-limited" — which was backwards. respondError() defaults
          // to HTTP 400 and handleError maps every 4xx to 'empty', so insert_failed
          // (the DB INSERT failed) and unauthorized (token expired mid-race) both
          // landed as 'empty' and were deleted after MAX_FIX_ATTEMPTS. At the 10s
          // drain interval that is one real position destroyed every ~50s for the
          // rest of the race, from conditions that resolve on their own.
          //
          // A network drop ('network'), a 5xx ('server'), a 429 rate-limit and every
          // unrecognised code now break and retry instead.
          const codeStr = String(error?.code ?? '').toLowerCase();   // handleError already lowercases
          const permanentReject =
            error?.type === 'empty' && PERMANENT_REJECT_CODES.has(codeStr);

          if (permanentReject) {
            const attempts = await locationQueueService.bumpHeadRetry();
            if (attempts >= MAX_FIX_ATTEMPTS) {
              try {
                const { addLog } = require('./gpsService');
                await addLog('🗑️', `Fix rejected ${attempts}× (${codeStr.slice(0, 40)}) — discarded to unblock the queue`);
              } catch { /* silent */ }
              // Drop the sent prefix AND the one poison fix behind it.
              await locationQueueService.removeFromQueue(sentCount + 1);
              alreadyRemoved = true;
            }
          }
          break;
        }
      }

      if (sentCount > 0 && !alreadyRemoved) {
        await locationQueueService.removeFromQueue(sentCount);
        if (API_CONFIG.DEBUG) {
          console.log(`✅ Processed ${sentCount} queued locations`);
        }
      }

      // Finish was seen mid-drain: close the session at the end of THIS pass.
      //
      // [#FINISH-PARK-BACKLOG] (2026-11-08, GTLC Winter p6755) It used to wait for
      // the queue to be empty and leave the session alive until then, expecting
      // "the next onLocation, or the 10s queue processor" to finish the job. After
      // a finish neither comes: the runner stands still (no onLocation) and the
      // 10 s processor only runs while Livio is on screen. p6755 (Pixel, Android
      // 17) was timed by RaceResult at 16:45 and told finished:1 src:rr at 18:07;
      // the backlog then moved only during three short app opens (280 / 52 / 85
      // fixes) and stopped at the fix recorded 16:03 — the session never closed,
      // no device log was uploaded, the engine kept running, and the server's
      // "Livio stopped tracking" push fired three times.
      //
      // The fixes still queued are kept, not deleted (the 4.5 h-track loss this
      // block once caused): they are parked as leftovers, which drainOrphans
      // uploads right after the stop (finishBackgroundStop) and again on every
      // app open, in order and with is_queued=1 (recorded time kept, no finish
      // overrides) — the same path a Stop already uses for what it cannot send.
      if (finishDetected) {
        const remaining = await locationQueueService.getQueueSize();
        if (remaining > 0) {
          try {
            const { addLog } = require('./gpsService');
            await addLog('🏁', `Finish confirmed during drain (src:${finishSource}) with ${remaining} fix(es) still queued — closing the session; they upload as leftovers`);
          } catch { /* silent */ }
          await locationQueueService.parkQueueAsOrphans();
        }
        try { await AsyncStorage.setItem(RACE_FINISHED_KEY, '1'); } catch { /* silent */ }
        try {
          const { finishBackgroundStop } = require('./gpsService');
          await finishBackgroundStop(participantId, eventId);
        } catch { /* silent */ }
      }
    } finally {
      // ✅ Always release the lock — even if an unexpected error is thrown.
      // Without finally, a thrown error would leave _isProcessingQueue = true
      // permanently, blocking all future queue processing for the session.
      _isProcessingQueue = false;
    }

    // Delivered fixes end the drain-failure streak, whichever caller drained
    // (HomeScreen's 10 s processor too, not only gpsService's live-path drain).
    if (sentCount > 0) {
      _drainReason = '';
      try { await AsyncStorage.removeItem(DRAIN_FAILS_KEY_LOCAL); } catch { /* silent */ }
    }
    return sentCount;
  },

  /**
   * Stop-path drain: call processQueue() until the queue is empty, a pass makes
   * no progress (network failed again), or the time budget is spent. -1 from
   * processQueue means another drain holds the mutex — wait and try again.
   * Returns the total number of fixes drained.
   *
   * Stop used to make ONE processQueue() call = at most 50 fixes; the rest sat
   * in the queue until the next Start deleted them (p1652: 173, p1896: 133,
   * p2425: 61, p2699: 173 — 540 fixes, Sep-Oct 2026). Whatever this cannot
   * send is picked up by drainOrphans() once the session is over.
   */
  async drainForStop(
    participantId: string,
    eventId: string,
    timeBudgetMs: number = 30000,
    busyWaitMs: number = 1000,
  ): Promise<number> {
    const startedAt = Date.now();
    let total = 0;
    while (Date.now() - startedAt < timeBudgetMs) {
      const drained = await this.processQueue(participantId, eventId);
      if (drained < 0) { await new Promise((r) => setTimeout(r, busyWaitMs)); continue; }
      if (drained === 0) break;
      total += drained;
      if ((await locationQueueService.getQueueSize()) === 0) break;
    }
    return total;
  },

  /**
   * Upload leftover fixes from ended sessions (see locationQueueService's
   * ORPHAN_STORAGE_KEY). Callers must only run this while NO session is live:
   * the server snaps each fix against the participant's LATEST stored fix, so
   * an old fix landing after newer live ones would mis-snap.
   *
   * Deliberately simpler than processQueue: these sessions are over, so there
   * is no finish detection, no teardown and no session counters — each fix is
   * sent with its own participantId/eventId and is_queued=1 (the server then
   * keeps its recorded timestamp and skips the finished-state overrides).
   * Stops at the first transient failure; the rest wait for the next call.
   * Returns the number of fixes accepted.
   */
  async drainOrphans(timeBudgetMs: number = 45000): Promise<number> {
    if (_isDrainingOrphans) return 0;
    _isDrainingOrphans = true;
    let sent = 0;
    try {
      // Mirror of gpsService's TRACKING_PARAMS_KEY (local literal: no circular import).
      let live: { participantId?: string; eventId?: string } | null = null;
      try {
        const raw = await AsyncStorage.getItem('@PFSLive:trackingParams');
        live = raw ? JSON.parse(raw) : null;
      } catch { /* treat as no session */ }

      // No session live → whatever is still in the live queue belongs to an
      // ended session (a Stop that could not drain everything). Park it so it is
      // sent below instead of waiting for — and formerly being wiped by — the
      // next Start.
      if (!live && (await locationQueueService.getQueueSize()) > 0) {
        await locationQueueService.parkQueueAsOrphans();
      }

      let list = await locationQueueService.getOrphans();
      if (list.length === 0) return 0;

      // Too old for the server to keep the real timestamp — drop.
      const { ORPHAN_MAX_AGE_MS } = require('./locationQueueService');
      const cutoff = Date.now() - ORPHAN_MAX_AGE_MS;
      const fresh = list.filter((f) => {
        const t = new Date(f.timestamp).getTime();
        return !isNaN(t) && t >= cutoff;
      });
      if (fresh.length !== list.length) {
        list = fresh;
        await locationQueueService.setOrphans(list);
      }
      if (list.length === 0) return 0;
      if (!(await locationQueueService.hasNetwork())) return 0;

      const startedAt = Date.now();
      let consumed = 0;
      // [#FINISH-PARK-BACKLOG] Progress is saved every ORPHAN_COMMIT_EVERY fixes,
      // not only at the end. This now also runs in the background right after a
      // finish stopped the engine, where the OS may end Livio mid-loop; every fix
      // already accepted but not yet removed would be sent again on the next run,
      // and the server only dedupes against the LAST stored fix, so an older
      // re-sent fix is stored twice. A kill now repeats at most one chunk.
      let committed = 0;
      const commit = async () => {
        if (consumed <= committed) return;
        // Re-read before writing: parkQueueAsOrphans may have appended meanwhile.
        const latest = await locationQueueService.getOrphans();
        await locationQueueService.setOrphans(latest.slice(consumed - committed));
        committed = consumed;
      };
      for (const f of list) {
        if (consumed - committed >= ORPHAN_COMMIT_EVERY) await commit();
        if (Date.now() - startedAt >= timeBudgetMs) break;
        // Never interleave old fixes with the live session's own fixes — those
        // belong in the live queue (parkOtherSessions moves them there at Start).
        if (live && String(f.participantId) === String(live.participantId)
            && String(f.eventId) === String(live.eventId)) break;
        try {
          const r = await this.sendLocation(
            f.participantId,
            f.eventId,
            {
              latitude: f.latitude,
              longitude: f.longitude,
              altitude: f.altitude || f.elevation,
              accuracy: f.accuracy,
              timestamp: f.timestamp,
              speed: f.speed,
              heading: f.heading,
              elevationGain: f.elevationGain,
              batteryLevel: f.batteryLevel,
              batteryCharging: f.batteryCharging,
              isMoving: f.isMoving,
            },
            false,   // never re-queue into the LIVE queue
            true,    // is_queued
            list.length - consumed - 1,   // leftovers still behind it (server log only)
          );
          if (!r || r.success !== true) break;
          sent++;
          consumed++;
        } catch (error: any) {
          const codeStr = String(error?.code ?? '').toLowerCase();
          if (error?.type === 'empty' && PERMANENT_REJECT_CODES.has(codeStr)) {
            consumed++;      // the server will never take this one — drop it
            continue;
          }
          break;             // transient — keep the rest for next time
        }
      }
      await commit();
      if (sent > 0) {
        try {
          const { addLog } = require('./gpsService');
          await addLog('📤', `Uploaded ${sent} leftover fix(es) from a previous session`);
        } catch { /* silent */ }
      }
    } catch {
      /* silent — never surface to the UI */
    } finally {
      _isDrainingOrphans = false;
    }
    return sent;
  },

  async saveTrackingLog(
    participantId: string,
    eventId: string,
    logs: TrackingLogEntry[],
    totalSent: number,
    totalQueued: number,
    // ✅ [#INTERIM-LOG] (2026-12-05) 'wake' / 'interim' for the uploads made
    // MID-SESSION (wake push, "No fix sent" diagnostics). The server marks those
    // rows so the watch cron and home_api do not take them for a Stop — a wake
    // upload silenced every later watch push for that runner (p9942, Terhills).
    // Left out for a Stop / finish. Builds without it are recognised by content.
    logKind?: 'wake' | 'interim',
    timeoutMs: number = 12000,
    // Returns TRUE only on a confirmed save. It used to return void and swallow
    // every failure, so callers set their "already uploaded" flag even when the
    // upload had failed — the documented retry could never happen and the log was
    // lost. Still never throws: a log-upload failure must not block stop-tracking.
  ): Promise<boolean> {
    try {
      const url     = getApiEndpoint(API_CONFIG.ENDPOINTS.SAVE_TRACKING_LOG);
      const headers = await API_CONFIG.getHeaders();
      const answer: any = await withTimeout(
        apiClient.post(url, {
          participantId,
          eventId,
          logs,
          totalSent,
          totalQueued,
          ...(logKind ? { logKind } : {}),
          // App version + OTA update id appended: "ios 26.6" alone could never tie
          // a failing session to the build (or eas update) it was running.
          deviceInfo: `${Platform.OS} ${Platform.Version} app:${Application.nativeApplicationVersion ?? '?'} upd:${(Updates.updateId ?? 'embedded').slice(0, 8)}`,
        }, { headers, timeout: timeoutMs - 2000 }),
        timeoutMs,
        'saveTrackingLog'
      );
      // The phone deletes its copy on TRUE: only the server's own success counts
      // (a PHP error page can arrive as HTTP 200).
      if (answer?.success !== true) {
        if (API_CONFIG.DEBUG) console.log('⚠️ Tracking log not confirmed by the server');
        return false;
      }
      if (API_CONFIG.DEBUG) console.log('✅ Tracking log saved to server');
      return true;
    } catch (err: any) {
      if (API_CONFIG.DEBUG) console.log('⚠️ Tracking log save failed (non-fatal):', err?.message);
      // Silent — log upload failure must not block stop tracking, but the caller
      // needs to know so it can release its claim and let the other path retry.
      return false;
    }
  },

  // ✅ [#STOP-DELIVERED] (2026-12-28, Bastogne p11714) The log of a Stop or a finish.
  // The server learns of a Stop only from this upload. A full day's log (up to
  // 512 KB) does not get through a weak mobile link in time: the Stop of p11714
  // arrived 71 min late, with six pushes to a runner who had stopped. So when the
  // full log fails, its last lines (~15 KB, they hold the Stop) go out once.
  // TRUE = the full log is saved. After a short one the answer stays false: the
  // callers keep the log and send all of it later.
  async saveStopLog(participantId: string, eventId: string, logs: TrackingLogEntry[], totalSent: number, totalQueued: number): Promise<boolean> {
    if (await this.saveTrackingLog(participantId, eventId, logs, totalSent, totalQueued)) return true;
    try {
      if (logs.length <= SHORT_STOP_LINES) return false;   // already small: nothing to gain
      // The first line's time names the session, so a new Start needs no reset.
      const session = `${participantId}|${eventId}|${logs[0].ts}`;
      if ((await AsyncStorage.getItem(SHORT_STOP_KEY)) === session) return false;
      const tail = logs.slice(-SHORT_STOP_LINES);
      const short = [{ ts: tail[0].ts, icon: '✂️', msg: `Short Stop log: last ${tail.length} of ${logs.length} lines, the full log follows` }, ...tail];
      if (await this.saveTrackingLog(participantId, eventId, short, totalSent, totalQueued, undefined, SHORT_STOP_TIMEOUT_MS)) {
        await AsyncStorage.setItem(SHORT_STOP_KEY, session);
      }
    } catch { /* the full log is still pending */ }
    return false;
  },

  // ✅ Lightweight liveness ping from the background heartbeat. Confirms
  // SERVER-SIDE that the iOS background heartbeat is still firing across a long
  // pocketed run — the device log can't be trusted for that (a suspended context
  // stops writing). Sends NO coordinate and never touches the queue/mutex; it
  // only stamps "this device's heartbeat is alive at T" so a frozen marker can be
  // told apart from a dead heartbeat. Fire-and-forget, hard-timeout-bounded.
  async sendHeartbeatPing(participantId: string, eventId: string, diag: HeartbeatDiag = {}): Promise<void> {
    try {
      const url     = getApiEndpoint(API_CONFIG.ENDPOINTS.HEARTBEAT_PING);
      const headers = await API_CONFIG.getHeaders();
      await withTimeout(
        apiClient.post(url, {
          participantId,
          eventId,
          ts: new Date().toISOString(),
          deviceInfo: `${Platform.OS} ${Platform.Version}`,
          // [#HB-DIAG] (2026-11-08) the phone's own state, logged by the server.
          ...diag,
        }, { headers, timeout: 8000 }),
        10000,
        'heartbeatPing'
      );
    } catch {
      // Silent — a missed ping must never affect tracking.
    }
  }
};