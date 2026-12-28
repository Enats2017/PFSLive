import * as Location from 'expo-location';
import BackgroundGeolocation from 'react-native-background-geolocation';
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import * as Battery from 'expo-battery';
import { LocationData } from './locationService';
import { API_CONFIG } from '../constants/config';
import i18n from '../i18n'; // adjust to wherever your configured i18next instance lives
import { trackingSafetyService } from './trackingSafetyService';
import { trackingLifecycle } from './trackingLifecycle';
import { isStaleSession, STALE_SESSION_MS, PREVIOUS_DAY_QUIET_MS } from './trackingSessionRules';

export interface GPSPosition {
  latitude: number;
  longitude: number;
  altitude: number | null;
  accuracy: number | null;
  altitudeAccuracy: number | null;
  speed: number | null;
  heading: number | null;
  timestamp: number;
  mocked?: boolean;
}

// ✅ AsyncStorage keys.
//
// ARCHITECTURE NOTE (Option B): As of this version, ALL location work — both
// background sends AND the foreground UI display — is handled by Transistor
// (react-native-background-geolocation). The expo-location TaskManager
// background task is no longer registered, and the separate expo-location
// foreground watch (watchPositionAsync) has been removed: running two
// CLLocationManager streams into JS at once doubled the native→JS callback
// pressure that destabilised Hermes under the New Architecture. Transistor's
// onLocation now drives the HomeScreen live display directly.
//
// BACKGROUND_LOCATION_TASK is kept exported for backward compatibility with
// older app installs that may still have a registered task — calling
// Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK) on those is the
// defensive cleanup that ensures we don't leave an orphaned foreground service.
export const BACKGROUND_LOCATION_TASK = 'background-location-task';

const TRACKING_PARAMS_KEY = '@PFSLive:trackingParams';
const LAST_SENT_KEY = '@PFSLive:lastSentAt';
// ✅ When a live send attempt last followed a gap of PREVIOUS_DAY_QUIET_MS
// without one (2026-11-26 review): tells a session still sending on an overnight
// course from a previous day's session that went quiet and came back this
// morning (HomeScreen's previous-day check, isPreviousDaySession).
const QUIET_GAP_END_KEY = '@PFSLive:quietGapEndedAt';
// ✅ When THIS tracking session began, for the elapsed timer on the home screen
// (02_Home-Tracking-Active.png) and the 5-minute check in maybeUploadInterimLog.
// Set only for a genuinely new race — a mid-race relaunch must keep the
// original start or the timer resets to zero.
const SESSION_START_KEY = '@PFSLive:sessionStartedAt';
export const BACKGROUND_SENT_COUNT_KEY = '@PFSLive:bgSentCount';
const LAST_POSITION_KEY = '@PFSLive:lastPosition';
const LAST_ALTITUDE_KEY = '@PFSLive:lastAltitude';
const TEST_PHASE_KEY       = '@PFSLive:testPhase';
export const FINAL_SENT_COUNT_KEY = '@PFSLive:finalSentCount';

// ✅ Finish-line approach: when ≤ 1km to finish, drop interval to 5s for
// accurate plotting. Stored in AsyncStorage so the engine handlers can read
// it without React state.
const FINISH_APPROACH_KEY      = '@PFSLive:finishApproach';
// ✅ Race finished flag — set when distance_to_finish_km ≤ 50m.
// Read by HomeScreen 1s timer to auto-stop tracking from React context.
export const RACE_FINISHED_KEY = '@PFSLive:raceFinished';
// ✅ Near-finish flag — set when distance_to_finish_km ≤ 1km, and cleared again
// when the server reports > 1km, so it reflects "near the finish NOW" rather
// than "was near it once".
//
// ⚠️ Be aware, before relying on this in shouldStop below: as the conditions
// stand, `nearFinish === '1'` is IMPLIED by the other conjuncts and can never
// veto anything. shouldStop needs distance_to_finish_km ≤ 0.05 and sentCount ≥ 3;
// distToFinish is that same field under the same sentCount gate, so ≤ 0.05 also
// means ≤ 1km, so the ≤1km branch has already set this flag earlier in the very
// same handler. That was equally true when the flag was a permanent latch — the
// conjunct has never actually gated a stop. Clearing it makes the value honest
// and costs one storage write on >1km fixes; it does not change any outcome.
// Making it a real guard means tracking "left the finish area since it was last
// armed" (an edge, not a level) — worth doing if lap courses ever need it.
const NEAR_FINISH_KEY = '@PFSLive:nearFinish';
// ✅ Transistor-active flag — set after BackgroundGeolocation.start() succeeds,
// cleared on stop / start failure. Defensive: with Option B, only Transistor
// sends, but this flag still prevents any leftover expo-location task path
// (from an old app install) from sending duplicate coordinates.
const TRANSISTOR_ACTIVE_KEY = '@PFSLive:transistorActive';
// ✅ Per-session latch — set to '1' once the tracking log has been uploaded for
// this session. The background auto-stop path sets it after a successful upload;
// HomeScreen.stopGPSTracking checks it and skips re-uploading. Cleared ONLY at
// session start (not in _doFullStop), so a finish-in-background upload survives
// until the user foregrounds and stops cleanly.
export const LOG_UPLOADED_KEY = '@PFSLive:logUploaded';
// ✅ RECOVERABLE CLAIM (2026-11-26 re-audit). Every log uploader claims
// LOG_UPLOADED_KEY before its network call (that stops duplicate rows). The
// claim used to be the final '1': Livio killed during the upload left '1'
// behind, every later retry read "already uploaded" and dropped the pending
// key — the log was never sent. Now a claim is 'claim:<ms>' and only a
// confirmed upload writes '1'. A claim older than LOG_CLAIM_STALE_MS (the
// upload's hard timeouts are 12 s + 6 s for a short Stop log) belongs to an upload that died with the app
// and may be taken over.
export const LOG_CLAIM_STALE_MS = 60 * 1000;
export const logClaimValue = (now: number = Date.now()): string => `claim:${now}`;
/** Uploaded ('1') or claimed by an upload that may still be running. */
export const isLogUploadTaken = (v: string | null | undefined, now: number = Date.now()): boolean => {
  if (v === '1') return true;
  if (typeof v === 'string' && v.startsWith('claim:')) {
    const at = parseInt(v.slice(6), 10);
    return isFinite(at) && at <= now && now - at < LOG_CLAIM_STALE_MS;
  }
  return false;
};
// ✅ Last onLocation/onMotionChange fire timestamp. Used by the freeze
// diagnostic to distinguish a real OS freeze (Transistor not firing at all)
// from a false-positive (Transistor firing normally but every event suppressed
// by the movement filter because the participant is stopped at a light).
const LAST_LOC_FIRE_KEY = '@PFSLive:lastLocFireAt';

const LAST_QUEUED_KEY = '@PFSLive:lastQueuedAt';

// 08-Aug log analysis: drain sessions could wedge. A drain pass that sends 0
// leaves _backlogRemains true; if the head fix keeps failing (persistent per-fix
// error, or hasNetwork() optimism masking a real dead zone), EVERY later pass
// also sends 0 and the queue never drains again — one participant sat stuck for
// 3h with the app alive the whole time. These two keys let the drain block reason
// about CONSECUTIVE failure instead of a single pass:
//   _DRAIN_FAILS_KEY   how many drain attempts in a row have flushed nothing
//   _OFFLINE_UNTIL_KEY a short cooldown timestamp; while set, skip the drain HTTP
//                      entirely (the thing that burns iOS background wake-time)
const DRAIN_FAILS_KEY   = '@PFSLive:drainFailStreak';
const OFFLINE_UNTIL_KEY = '@PFSLive:offlineCooldownUntil';
const DRAIN_FAILS_TO_OFFLINE = 2;      // consecutive zero-flush passes → treat as offline
const OFFLINE_COOLDOWN_MS    = 60000;  // then skip drain HTTP for 60s before retrying

// ── GPS HEALTH ────────────────────────────────────────────────────────────
// Why this exists: on 2026-08-23 seven sessions showed a green "GPS Active"
// banner for hours while recording nothing — one for nine hours. Once the fault
// starts these sessions never recover (at most ONE further successful send), so
// the runner needs telling while they can still act on it.
//
// GPS_HEALTH_KEY is read by HomeScreen's existing 1s tick. AsyncStorage rather
// than React state because every one of these faults is raised from a native or
// headless context that cannot see React.
//
// The streak is EVENT-driven, not time-driven, and that is deliberate: a
// "no fix for N minutes" rule false-fires after any iOS suspension. Measured
// across all 156 race sessions, a healthy session never exceeded TWO
// consecutive faults, while broken ones reached 590 / 188 / 54 / 30. A
// threshold of 3 separated them with zero false alarms out of 87 healthy runs.
export const GPS_HEALTH_KEY = '@PFSLive:gpsHealth';        // '' | 'no_fix' | 'provider_off' | 'no_background_perm'
const GPS_FAULT_STREAK_KEY  = '@PFSLive:gpsFaultStreak';
const GPS_FAULTS_TO_WARN    = 3;

/** Count one GPS fault. At the threshold, flag the session unhealthy. */
const _bumpGpsFault = async (reason: string): Promise<void> => {
  try {
    const cur = parseInt((await AsyncStorage.getItem(GPS_FAULT_STREAK_KEY)) || '0') || 0;
    const next = cur + 1;
    await AsyncStorage.setItem(GPS_FAULT_STREAK_KEY, String(next));
    if (next === GPS_FAULTS_TO_WARN) {
      await AsyncStorage.setItem(GPS_HEALTH_KEY, reason);
      await addLog('🛑', `GPS unhealthy — ${next} consecutive faults (${reason}); runner warned`);
    }
  } catch { /* silent — health tracking must never break tracking */ }
};

/**
 * Any genuinely valid fix clears the streak and a fix-derived warning.
 *
 * Clears ONLY 'no_fix'. 'no_background_perm' and 'provider_off' are STANDING
 * conditions, not events: a foreground fix arriving proves nothing about whether
 * background permission exists or location services are on. Clearing them here
 * made the banner flicker on and off every few seconds — safeChangePace sets it
 * each heartbeat, the next fix wiped it. Those two are cleared by the thing that
 * owns them (a permission re-check, or onProviderChange reporting usable).
 */
const _clearGpsFault = async (): Promise<void> => {
  try {
    const cur = await AsyncStorage.getItem(GPS_FAULT_STREAK_KEY);
    if (cur && cur !== '0') await AsyncStorage.setItem(GPS_FAULT_STREAK_KEY, '0');
    const health = await AsyncStorage.getItem(GPS_HEALTH_KEY);
    if (health === 'no_fix') {
      await AsyncStorage.removeItem(GPS_HEALTH_KEY);
      await addLog('💚', 'GPS recovered — valid fix received, warning cleared');
    }
  } catch { /* silent */ }
};

const FINISH_APPROACH_INTERVAL = 5;                            // seconds
const FINISH_APPROACH_THRESHOLD = 1.0;                         // km
const FINISH_LINE_THRESHOLD_KM = 0.05;                         // 50m for auto-stop
const FINISH_APPROACH_MIN_MOVE_METRES = 1;                     // require >=1m even in finish zone
const FINISH_COORDS_KEY = '@PFSLive:finishCoords';             // cached {lat,lon} of the finish line
const LOCAL_FINISH_APPROACH_M = FINISH_APPROACH_THRESHOLD * 1000; // offline: straight-line <=1km -> 5s
const REMAINING_KEY = '@PFSLive:remainingToFinish';            // {m,lat,lon} — server-seeded, dead-reckoned offline

// Base distanceFilter (metres). On iOS this is the ONLY rate control — the
// locationUpdateInterval keys are Android-only — so 0 meant CLLocationManager
// delivered ~1 fix/second while moving (battery + per-second AsyncStorage churn),
// of which the 45s send throttle discarded ~44 of 45. 5m still yields several
// fixes per send window even at walking pace, and the server only snaps the SENT
// fixes, so the discarded ones never affected distance accuracy. A genuinely
// stopped runner pauses fixes (intended idle) and is re-woken by the motion
// sensor (disableMotionActivityUpdates:false) + 60s heartbeat — NOT the old
// expo-location freeze, which was a different engine entirely.
// MUST be restored anywhere finish-approach (which sets distanceFilter:0) resets.
const BASE_DISTANCE_FILTER_M = 5;

// ✅ Movement thresholds per sport category.
// Must be LESS than (min_speed × timeInterval) so the check passes at minimum walking pace.
// Walking min ~0.5 km/h → moves 4.2m in 30s → threshold must be < 4.2m → use 3m
// Running min ~6 km/h   → moves 50m in 30s  → threshold must be < 50m  → use 15m
// Cycling min ~10 km/h  → moves 83m in 30s  → threshold must be < 83m  → use 30m
const MOVEMENT_THRESHOLD: Record<number, number> = {
  64: 3,   // Walking — 3m
  59: 15,  // Running — 15m
  60: 30,  // Cycling — 30m
};
const DEFAULT_MOVEMENT_METRES = 5;

// ✅ A move must also be bigger than the GPS's own uncertainty (2026-10-29, growth).
// A phone lying still reports positions that wander inside their accuracy
// circles: developer test p4656 (iPhone, walking = 3m threshold) sat still with
// 8-22m accuracy, its fixes wandered 3-21m from the start position and counted
// as movement — 6 drift points stored, 38m added to a runner who never moved.
// iOS gives no usable speed when still (-1), so the accuracy is the signal: two
// fixes closer than their two accuracy radii together are indistinguishable.
// Capped so poor fixes (forest, 60m+) cannot hold real progress back for long:
// walking covers ~40m per 30s send window, running and cycling far more. Not
// applied in the finish approach (its 1m floor stays — every metre counts there).
// The anchor's accuracy is stored with LAST_POSITION_KEY; one saved by an older
// version has none, and then only the new fix's accuracy counts.
const ACCURACY_FLOOR_CAP_M = 25;
const validAcc = (a: unknown): number => {
  const n = Number(a);
  return a === null || a === undefined || !isFinite(n) || n <= 0 ? 0 : n;
};
export function accuracyFloorMetres(accuracy: number | null | undefined, anchorAccuracy?: number | null): number {
  return Math.min(validAcc(accuracy) + validAcc(anchorAccuracy), ACCURACY_FLOOR_CAP_M);
}

// ✅ The same thresholds expressed as a PACE, for use where the gap between
// fixes is not the configured interval.
//
// MOVEMENT_THRESHOLD above is calibrated for one ~30s interval, so it cannot be
// reused verbatim on a path that fires every ~5s: a runner covers ~15m in 5s,
// which is exactly the 15m running threshold, so a flat comparison there would
// discard real motion and thin the track — the regression dc2eabf existed to
// undo. Dividing each threshold by the 30s it was derived from gives the
// minimum sustained pace it encodes, which holds at ANY gap.
const MIN_PACE_MPS: Record<number, number> = {
  64: 3 / 30,    // Walking — 0.10 m/s
  59: 15 / 30,   // Running — 0.50 m/s
  60: 30 / 30,   // Cycling — 1.00 m/s
};
const DEFAULT_MIN_PACE_MPS = DEFAULT_MOVEMENT_METRES / 30;
// Absolute floor. Deliberately TINY, and it exists only so that a zero elapsed
// time (a missing or corrupt LAST_SENT_KEY) cannot produce a zero requirement
// that waves through byte-identical re-fires of one fix.
//
// It must NOT be raised to something like 1m: at a 5s gap the slowest walker
// covers 0.7m, so a 1m floor would discard real movement — the precise failure
// this whole scaling exists to avoid. Verified by simulation before shipping.
// Only an exact re-fire measures below 0.1m; real GPS never repeats.
const GUARD_MIN_MOVE_METRES = 0.1;

// ✅ Tracking log — written by engine handlers, read by HomeScreen 1s timer for
// live display. TRACKING_LOG_KEY holds the CURRENT (unsealed) segment; older
// entries are archived into immutable numbered segment keys so the whole ride is
// retained on disk without holding it all in memory or rewriting one giant
// value. _readFullLog() stitches segments + current back together for upload.
export const TRACKING_LOG_KEY = '@PFSLive:trackingLog';
const TRACKING_LOG_SEG_PREFIX    = '@PFSLive:trackingLogSeg:';
const TRACKING_LOG_SEG_COUNT_KEY = '@PFSLive:trackingLogSegCount';
// Entries per archived segment. When the in-memory buffer reaches this it's
// sealed to its own key (written once, never rewritten) and the buffer resets.
const LOG_SEGMENT_SIZE = 500;
// Retention ceiling: LOG_SEGMENT_SIZE * MAX_LOG_SEGMENTS entries archived
// (20 000 here ≈ a very long event). Past this the current segment becomes a
// rolling window so memory/disk stay bounded; earlier segments are kept.
const MAX_LOG_SEGMENTS = 40;

// Set at finish (with participantId/eventId JSON) so the log can be uploaded by
// whichever path runs next, EVEN after TRACKING_PARAMS_KEY is cleared. This is
// what lets us clear the session at finish (so isTracking() correctly returns
// false and restore() won't resurrect a finished race) while still retaining the
// IDs needed for the log upload. Cleared once the log is uploaded.
export const PENDING_FINISH_KEY = '@PFSLive:pendingFinish';

// Error.code thrown by startWatchingPosition when an Android start could not
// begin because the app left the foreground (see the guard there).
export const START_BACKGROUNDED_CODE = 'start_backgrounded';
// Error.code thrown by startWatchingPosition when Transistor's ready()/start()
// failed (in the foreground) — nothing would be recorded.
export const ENGINE_START_FAILED_CODE = 'engine_start_failed';

export interface TrackingLogEntry {
  ts: number;
  icon: string;
  msg: string;
}

// ✅ In-memory log buffer (source of truth).
//
// Writing the 500-entry ring buffer to AsyncStorage on EVERY onLocation /
// onMotionChange fire (and many times per send) created a storm of
// multiSet / _writeManifest calls. Under the New Architecture this surfaced
// in release/TestFlight builds as an uncatchable NSException (SIGABRT) thrown
// from the AsyncStorage TurboModule, and as Hermes heap corruption (SIGSEGV)
// while draining the microtask queue. We now mutate an in-memory array
// synchronously and flush to AsyncStorage at most once every
// LOG_FLUSH_INTERVAL_MS, so HomeScreen's live-log reader still sees recent
// entries (with up to ~2s lag) without hammering disk.
let _logBuffer: TrackingLogEntry[] = [];      // current (unsealed) segment, in memory
let _logFlushTimer: ReturnType<typeof setTimeout> | null = null;
let _logDirty = false;
let _lastBgFlushAt = 0;
let _logSegCount = 0;                           // number of sealed segments on disk
let _segCountLoaded = false;                    // synced from disk on first seal (cold-relaunch safety)
// Segment being written by _sealCurrentSegment right now (null otherwise). Taken
// out of _logBuffer synchronously, so _readFullLog must include it until the
// write lands — see the seal race note there.
let _sealingSeg: TrackingLogEntry[] | null = null;
// When THIS JS context started (module load). A send gap that began before it
// spans a process restart — see the send-gap diagnostic.
const _jsContextStartedAt = Date.now();
let _bufferHydrated = false;                    // ✅ current-segment buffer rehydrated from disk in THIS JS context
const LOG_FLUSH_INTERVAL_MS = 2000;

// changePace triggers the SDK's ChangePaceTask. If BACKGROUND permission is
// missing, that task can try to show the rationale dialog from a background
// thread → Dialog/Handler off the main thread → RuntimeException crash
// (TSBackgroundPermissionRationale.onStartActivity). This wrapper skips
// changePace when background permission isn't granted, so foreground-only
// sessions still track (the engine lifts out of STATIONARY on its own) without
// ever entering the crash path. Use this everywhere instead of calling
// BackgroundGeolocation.changePace directly.
const safeChangePace = async (isMoving: boolean): Promise<void> => {
  try {
    const bg = await Location.getBackgroundPermissionsAsync();
    if (bg.status === 'granted') {
      await BackgroundGeolocation.changePace(isMoving);
      // This function owns 'no_background_perm', so it also retires it — the
      // runner may have granted "Always" from the settings screen mid-race.
      // Runs on every heartbeat, so recovery is visible within ~60s.
      if ((await AsyncStorage.getItem(GPS_HEALTH_KEY)) === 'no_background_perm') {
        await AsyncStorage.removeItem(GPS_HEALTH_KEY);
        await addLog('💚', 'Background location permission granted — warning cleared');
      }
    } else {
      // Free signal: this runs ~every 60s from the heartbeat and already knows
      // background permission is missing — it just threw the answer away. That
      // is the exact state that silently kills a pocketed phone's tracking, so
      // record it for the runner-facing warning instead of discarding it.
      // Does NOT touch the fault streak: this is a standing condition, not an
      // event, and it must not be cleared by a foreground fix arriving.
      await AsyncStorage.setItem(GPS_HEALTH_KEY, 'no_background_perm');
    }
  } catch { /* silent — never let a pace change crash tracking */ }
};

// ── PRE-RACE LOW-POWER MODE ────────────────────────────────────────────────
// Logs showed participants arm tracking long before the gun (avg ~278 min, one
// 13 h) and, because live_tracking_activated now lights up on START press, this
// window is growing. During it the engine runs at full rate: the 60s heartbeat
// re-asserts MOVING every beat (forcing the dense onLocation stream) and pulls a
// keepalive fix. None of that is needed before the race starts — no fix is even
// sent (the send path returns early on a PRESTART_SKIP log). So while the race
// has not started we let the engine idle: skip the re-wake and skip the
// keepalive pull. The instant the race starts, normal behaviour resumes with no
// other change. Reads the SAME raceStartTime/manualStart the send path uses, so
// the two agree on when the race is live.
const isRaceNotStarted = async (): Promise<boolean> => {
  try {
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) return false;                     // no session → don't throttle
    const { raceStartTime, manualStart } = JSON.parse(raw);
    if (manualStart === 1) return false;        // manual start → race is live now
    if (!raceStartTime) return false;           // unknown → be safe, run normally
    const startMs = new Date(raceStartTime).getTime();
    if (isNaN(startMs)) return false;
    return Date.now() < startMs;                // true only while still pre-race
  } catch {
    return false;                               // any error → run normally
  }
};

// Final stretch before the gun in which the pre-race low-power mode is lifted
// (see the heartbeat). 60 min since 2026-10-20 (was 30): an engine left idle is
// what iOS suspends, and it then wakes only once the phone has moved well away
// (p4823: idle 09:09, suspended, relaunched 09:39 when the runner walked, next
// sign of life 1.2 km into the race). Of 385 starts before the gun since 09-04,
// 221 were within 30 min and 111 more within 60 — the 30-min window left that
// second group idle long enough to be suspended. Starts earlier than 60 min
// still idle to save battery until the window opens or the runner moves.
export const PRE_GUN_WAKE_MS = 60 * 60 * 1000;

// True while the engine should be kept MOVING: a live, unfinished session whose
// race is on (or manual), or whose gun is within PRE_GUN_WAKE_MS. Same rule the
// heartbeat applies, reused by the motion-change listener.
const _shouldStayMoving = async (): Promise<boolean> => {
  try {
    if ((await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) === null) return false;
    if ((await AsyncStorage.getItem(RACE_FINISHED_KEY)) === '1') return false;
    if (!(await isRaceNotStarted())) return true;
    const untilGun = await msUntilGun();
    return untilGun !== null && untilGun <= PRE_GUN_WAKE_MS;
  } catch {
    return false;
  }
};

// ── Battery state in the tracking log (2026-10-20) ──────────────────────────
// 8 Android sessions (Sept/early Oct) went silent minutes before the gun with
// the app backgrounded and stayed silent all race — the pattern of Android
// putting the app to sleep. The logs could not say whether Battery Saver or
// battery optimisation was on, so that question had no answer. Logged at Start
// and whenever Battery Saver / Low Power Mode changes during the session.
const LAST_POWER_SAVER_KEY = '@PFSLive:lastPowerSaver';

const _readBatteryState = async (): Promise<{ level: number | null; saver: boolean | null; optimized: boolean | null; charging: boolean | null }> => {
  let level: number | null = null, saver: boolean | null = null, optimized: boolean | null = null, charging: boolean | null = null;
  try {
    const ps: any = await Battery.getPowerStateAsync();
    if (typeof ps?.batteryLevel === 'number' && ps.batteryLevel >= 0) level = Math.round(ps.batteryLevel * 100);
    if (typeof ps?.lowPowerMode === 'boolean') saver = ps.lowPowerMode;
    if (ps?.batteryState !== undefined) charging = ps.batteryState === Battery.BatteryState.CHARGING || ps.batteryState === Battery.BatteryState.FULL;
  } catch { /* silent */ }
  if (Platform.OS === 'android') {
    try { optimized = await Battery.isBatteryOptimizationEnabledAsync(); } catch { /* silent */ }
  }
  return { level, saver, optimized, charging };
};

// Same reading for the start ping (trackingStartService) — the server log then
// shows battery state for every Start at once, not only after the phone's log
// arrives (2026-10-24: five silent starts, cause unknown until after the race).
export const readBatteryState = _readBatteryState;

export const logBatteryState = async (context: string): Promise<void> => {
  try {
    const b = await _readBatteryState();
    const opt = Platform.OS !== 'android' ? 'n/a'
      : b.optimized === null ? '?' : (b.optimized ? 'ON (Android may pause Livio)' : 'off (exempt)');
    await addLog('🔋', `Battery (${context}) — level:${b.level ?? '?'}% saver:${b.saver === null ? '?' : (b.saver ? 'ON' : 'off')} optimisation:${opt} charging:${b.charging === null ? '?' : (b.charging ? 'yes' : 'no')}`);
    if (b.saver !== null) await AsyncStorage.setItem(LAST_POWER_SAVER_KEY, b.saver ? '1' : '0');
  } catch { /* silent — diagnostics only */ }
};

// Heartbeat: log only a CHANGE of Battery Saver / Low Power Mode (Samsung turns
// it on by itself at 15-20 %; Start only checks it at the tap).
const _logPowerSaverChange = async (): Promise<void> => {
  try {
    const b = await _readBatteryState();
    if (b.saver === null) return;
    const now = b.saver ? '1' : '0';
    const prev = await AsyncStorage.getItem(LAST_POWER_SAVER_KEY);
    if (prev === now) return;
    await AsyncStorage.setItem(LAST_POWER_SAVER_KEY, now);
    if (prev === null) return;   // first reading of this session — logged at Start
    await addLog(b.saver ? '🪫' : '🔋', b.saver
      ? `Battery Saver turned ON during the session (level:${b.level ?? '?'}%) — Android/iOS may throttle tracking`
      : `Battery Saver turned off (level:${b.level ?? '?'}%)`);
    // Start refuses Battery Saver; once tracking runs it can only be reported.
    // Tell the runner (once per switch-on) — Samsung turns it on by itself at
    // 15-20 %, so they may not know.
    if (b.saver) {
      try {
        const Notifications = require('expo-notifications');
        await Notifications.scheduleNotificationAsync({
          content: {
            title: i18n.t('home:powerSaving.midRaceTitle'),
            body: i18n.t('home:powerSaving.midRaceBody'),
            data: { type: 'battery_saver' },
          },
          trigger: null,
        });
      } catch { /* silent — notifications unavailable */ }
    }
  } catch { /* silent */ }
};

// ms until the stored gun, or null when there is none (manual start / no session).
const msUntilGun = async (): Promise<number | null> => {
  try {
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) return null;
    const { raceStartTime, manualStart } = JSON.parse(raw);
    if (manualStart === 1 || !raceStartTime) return null;
    const startMs = new Date(raceStartTime).getTime();
    return isNaN(startMs) ? null : startMs - Date.now();
  } catch {
    return null;
  }
};

// Sample ~3× per send window so the throttle always has a candidate near the
// target — keeps cadence at the interval (30s/60s/4min/5min) instead of doubling.
const fixIntervalMs = (sendIntervalSec?: number): number => {
  const s = sendIntervalSec ?? 30;
  const fix = Math.round(s / 4) * 1000;
  // /4 for race intervals; on long battery-saver intervals (>90s) don't sample
  // faster than ~half the interval, so 4-5min stays battery-light.
  const floor = s > 90 ? Math.round(s / 2) * 1000 : 0;
  return Math.max(10000, floor, fix);
};

const _flushLogsNow = async (): Promise<void> => {
  if (!_logDirty) return;
  _logDirty = false;
  try {
    await AsyncStorage.setItem(TRACKING_LOG_KEY, JSON.stringify(_logBuffer));
  } catch { /* silent — log persistence must never break tracking */ }
};

const _scheduleLogFlush = (): void => {
  if (_logFlushTimer) return;
  _logFlushTimer = setTimeout(() => {
    _logFlushTimer = null;
    void _flushLogsNow();
  }, LOG_FLUSH_INTERVAL_MS);
};

// Archive the current in-memory segment to its own immutable key, then reset the
// buffer for the next segment. Written exactly once per segment and never
// rewritten, so cost stays flat no matter how long the ride runs.
const _sealCurrentSegment = async (): Promise<void> => {
  // Single-flight (2026-10-20 re-check). Every addLog that lands while a seal is
  // awaiting its writes still sees a full buffer and used to start ANOTHER seal:
  // all wrote the same index, each then bumped _logSegCount, leaving empty
  // indexes — the 40-segment ceiling was reached after a few real segments and
  // everything but the last 500 entries was dropped. 18 of the 10-17/18 logs had
  // a 7-165 min hole mid-race (fixes reached the server; only the log was lost),
  // 277 of 552 logs since 09-01. Entries logged during a seal stay in the buffer
  // and go into the next segment.
  if (_logBuffer.length === 0 || _sealingSeg !== null) return;
  const seg = _logBuffer;
  _sealingSeg = seg;
  _logBuffer = [];

  // Cold-relaunch safety: if the OS killed us mid-ride and Transistor restarted
  // this JS context, _logSegCount is 0 in memory while disk already holds sealed
  // segments — sync from disk first so we don't overwrite segment 0.
  if (!_segCountLoaded) {
    try {
      const cntStr = await AsyncStorage.getItem(TRACKING_LOG_SEG_COUNT_KEY);
      _logSegCount = cntStr ? (parseInt(cntStr) || 0) : 0;
    } catch { /* silent */ }
    _segCountLoaded = true;
  }

  const idx = _logSegCount;
  try {
    await AsyncStorage.setItem(TRACKING_LOG_SEG_PREFIX + idx, JSON.stringify(seg));
    // Count and _sealingSeg change together (no await between), so a concurrent
    // _readFullLog sees the segment either on disk or in _sealingSeg, never both.
    _logSegCount = idx + 1;
    _sealingSeg = null;
    await AsyncStorage.setItem(TRACKING_LOG_SEG_COUNT_KEY, String(_logSegCount));
  } catch {
    // Seal failed (disk full / transient) — put the entries back in front and
    // retry on the next entry, so nothing is lost.
    if (_sealingSeg === seg) {
      _logBuffer = seg.concat(_logBuffer);
      _sealingSeg = null;
    }
    return;
  }

  _logDirty = _logBuffer.length > 0;
  if (_logFlushTimer) { clearTimeout(_logFlushTimer); _logFlushTimer = null; }
  // The current segment may already hold entries logged during the seal.
  try { await AsyncStorage.setItem(TRACKING_LOG_KEY, JSON.stringify(_logBuffer)); } catch { /* silent */ }
};

// Stitch all sealed segments (in order) + the current in-memory segment back
// into one array for upload. Uses the in-memory buffer for the current part so
// it's current even if the last flush hasn't landed.
const _readFullLog = async (): Promise<TrackingLogEntry[]> => {
  const all: TrackingLogEntry[] = [];
  let segCount = _logSegCount;
  if (!_segCountLoaded) {
    try {
      const cntStr = await AsyncStorage.getItem(TRACKING_LOG_SEG_COUNT_KEY);
      segCount = cntStr ? (parseInt(cntStr) || 0) : 0;
    } catch { /* silent */ }
  }
  for (let i = 0; i < segCount; i++) {
    try {
      const segStr = await AsyncStorage.getItem(TRACKING_LOG_SEG_PREFIX + i);
      if (segStr) {
        const seg = JSON.parse(segStr);
        if (Array.isArray(seg)) all.push(...seg);
      }
    } catch { /* skip a corrupt/missing segment */ }
  }
  // A seal in progress: its entries are neither in _logBuffer nor counted yet.
  if (_sealingSeg) all.push(..._sealingSeg);
  if (_logBuffer.length > 0) {
    all.push(..._logBuffer);
  } else {
    try {
      const curStr = await AsyncStorage.getItem(TRACKING_LOG_KEY);
      if (curStr) {
        const cur = JSON.parse(curStr);
        if (Array.isArray(cur)) all.push(...cur);
      }
    } catch { /* silent */ }
  }

  // Collapse adjacent identical entries. Uploaded logs carried each Transistor
  // fix twice — 824 redundant entries in one 5,538-entry log on 2026-09-05, ~15%
  // of the volume, in a table that had reached 370 MB. Two entries sharing BOTH
  // the millisecond timestamp and the exact message carry no extra information,
  // whichever path emitted them, so dropping the repeat is lossless. Done here at
  // assembly rather than in the seal/hydrate path, which has a history of
  // log-loss regressions and is not worth disturbing for a size problem.
  //
  // Not only ADJACENT repeats any more (2026-10-19): 9 of 40 event-19 logs carried
  // whole BLOCKS again — p4848's first 220 entries three times over, written in
  // one iOS background wake — up to 41% of the upload, which pushed 8 logs past
  // the server's 512 KB cap and cut off their race start. An entry seen before
  // anywhere in the log (same ms, same text) is dropped; first occurrence wins,
  // so order is kept.
  const deduped: TrackingLogEntry[] = [];
  const seen = new Set<string>();
  for (const entry of all) {
    const key = entry.ts + '|' + entry.msg;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
};

// ✅ Rehydrate the current (unsealed) segment buffer from disk ONCE per JS
// context. On iOS the OS tears down and recreates the JS context between
// background wakes; the module-level _logBuffer resets to [] in the new
// context, and _flushLogsNow then OVERWRITES TRACKING_LOG_KEY with that empty
// buffer — clobbering the in-progress segment (why a 2h ride logged only its
// first ~500 startup entries and the freeze window was invisible). Loading the
// on-disk current segment before the first append makes a teardown non-destructive.
const _hydrateBufferOnce = async (): Promise<void> => {
  if (_bufferHydrated) return;
  _bufferHydrated = true;                       // set BEFORE await so concurrent first-calls don't double-load
  try {
    const cur = await AsyncStorage.getItem(TRACKING_LOG_KEY);
    if (cur) {
      const arr = JSON.parse(cur);
      // Prepend disk entries before anything pushed during the await (race-safe).
      // Skip disk entries the buffer already holds, so a rehydrate can never
      // put the same block into the segment twice.
      if (Array.isArray(arr)) {
        const have = new Set(_logBuffer.map((e) => e.ts + '|' + e.msg));
        _logBuffer = arr.filter((e: TrackingLogEntry) => !have.has(e.ts + '|' + e.msg)).concat(_logBuffer);
      }
    }
  } catch { /* silent */ }
};

// ✅ [#LOG-ROUTINE] (2026-12-28, Bastogne) ~70 % of a device log was the engine
// reporting every second: 238,000 "Transistor loc" and 162,000 "Throttled" lines on
// one race day. The upload then hit the server's 512 KB cap, which drops the oldest
// lines, and on 5 phones the start of the outage we were looking for was gone. A
// routine line is written at most once a minute per kind; the next one says how
// many like it were left out. Everything that explains something (sends, answers, errors,
// queue, engine, start, stop, finish) is always written.
const ROUTINE_LOG_EVERY_MS = 60 * 1000;
const BG_FLUSH_THROTTLE_MS = 15000;   // see addLog
const ROUTINE_LOG = /^(Transistor loc —|Throttled — only|Queue-throttled —|Offline \(cooldown\)|Offline \(no network\)|Skipped — backlog fix moved|Headless fix —|Headless wake \(location\)|PRESTART_SKIP — race not started)/;
const _routineSeen = new Map<string, { at: number; left: number }>();
// The text to log, or null when this routine line is left out.
const _routineText = (msg: string, now: number): string | null => {
  const kind = ROUTINE_LOG.exec(msg)?.[1];
  if (!kind) return msg;
  const last = _routineSeen.get(kind);
  if (last && now >= last.at && now - last.at < ROUTINE_LOG_EVERY_MS) { last.left++; return null; }
  _routineSeen.set(kind, { at: now, left: 0 });
  return last && last.left > 0 ? `${msg} (+${last.left} more like this)` : msg;
};

// Exported so locationQueueService can log queue drops to the same on-device
// panel. Imported there via require(), not import, to avoid a circular module
// reference at load time.
export const addLog = async (icon: string, msg: string): Promise<void> => {
  const text = _routineText(msg, Date.now());
  if (text === null) {
    // ✅ A left-out line still saves what is waiting, at the same 15 s pace: these
    // lines are what a pocketed phone's log is written on. Without it up to a
    // minute was lost when the OS killed Livio, and that is the part we need.
    if (_logDirty && AppState.currentState !== 'active' && Date.now() - _lastBgFlushAt >= BG_FLUSH_THROTTLE_MS) {
      _lastBgFlushAt = Date.now();
      await _flushLogsNow();
    }
    return;
  }
  await _hydrateBufferOnce();
  _logBuffer.push({ ts: Date.now(), icon, msg: text });
  _logDirty = true;

  // Seal the segment once it fills so the whole ride is retained on disk in
  // bounded chunks. The seal persists, so it doubles as the flush.
  if (_logBuffer.length >= LOG_SEGMENT_SIZE) {
    if (_logSegCount < MAX_LOG_SEGMENTS) {
      await _sealCurrentSegment();
      return;
    }
    // Retention ceiling reached (very long session): keep the current segment
    // as a rolling window of the most recent entries. Earlier segments stay.
    // ✅ Then fall through to the throttled persist below. Flushing here on
    // EVERY entry rewrote the ~50 KB segment about once a second in background
    // for the rest of the session once the 40 segments were full (~6.5 h on
    // iOS, half of an 18 h ultra) — the AsyncStorage write storm the header warns about.
    _logBuffer.splice(0, _logBuffer.length - LOG_SEGMENT_SIZE);
  }

  // ✅ Background persistence. The 2s setTimeout flush only fires while the JS
  // runtime keeps running — i.e. foreground. Once the phone is pocketed the app
  // is backgrounded, the OS suspends the pending timer before _flushLogsNow runs,
  // so we must persist inside the wake itself. But doing it on EVERY entry meant a
  // synchronous disk write per fix (~1×/s while moving) — a real iOS battery cost.
  //
  // Throttle instead: flush at most once every BG_FLUSH_THROTTLE_MS in background.
  // The buffer is in memory (and capped/sealed elsewhere), so a suspension can
  // lose at most the entries from the last throttle window — seconds of logs, not
  // the ride. This keeps the "logs survive a background-only ride" property that
  // the synchronous flush was added for, at ~1/15th the disk writes. Logs are NOT
  // DEBUG-gated, so TestFlight/production iOS still captures the full ride.
  if (AppState.currentState !== 'active') {
    const nowMs = Date.now();
    if (nowMs - _lastBgFlushAt >= BG_FLUSH_THROTTLE_MS) {
      _lastBgFlushAt = nowMs;
      await _flushLogsNow();
    }
    // else: entry stays in the in-memory buffer; the next wake past the window
    // (or a seal, or a finish-time _flushLogsNow / _readFullLog) persists it.
  } else {
    _scheduleLogFlush();
  }
};

// Reset the in-memory log buffer + pending flush + any archived segments from a
// previous session (call at session start).
const _resetLogBuffer = async (): Promise<void> => {
  _logBuffer = [];
  _routineSeen.clear();
  _logDirty = false;
  if (_logFlushTimer) { clearTimeout(_logFlushTimer); _logFlushTimer = null; }
  try {
    const cntStr = await AsyncStorage.getItem(TRACKING_LOG_SEG_COUNT_KEY);
    const cnt = cntStr ? (parseInt(cntStr) || 0) : 0;
    const keys: string[] = [];
    for (let i = 0; i < cnt; i++) keys.push(TRACKING_LOG_SEG_PREFIX + i);
    if (keys.length) await AsyncStorage.multiRemove(keys);
    await AsyncStorage.removeItem(TRACKING_LOG_SEG_COUNT_KEY);
  } catch { /* silent */ }
  _logSegCount = 0;
  _sealingSeg = null;
  _segCountLoaded = true;   // we just authoritatively cleared — no disk sync needed
  _bufferHydrated = true;   // ✅ fresh session — buffer is authoritatively empty, skip disk rehydrate
  _lastBgFlushAt = 0;
};

// ✅ Data kept no longer than needed (cyber audit 08.03): the log holds the
// runner's positions, and it used to stay on the phone until the next Start.
// Deletes it (all segments, the memory copy) and the last position, ONLY once
// the server confirmed the upload ('1', never a running 'claim:') and no session
// is live or starting. LOG_UPLOADED_KEY stays: it stops a second upload.
// Never throws.
export const clearUploadedTrackingLog = async (): Promise<void> => {
  try {
    if ((await AsyncStorage.getItem(LOG_UPLOADED_KEY)) !== '1' && !(await _isAbandonedLog())) return;
    if ((await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) !== null) return;
    // Checked last, with no await before the reset. A segment being sealed is
    // left for the next call (app open), it would be written after the reset.
    if (trackingLifecycle.isStarting() || _sealingSeg !== null) return;
    await _deleteTrackingLog();
  } catch { /* the next app open tries again */ }
};

// A log nobody will upload any more: no session, no pending upload, and nothing
// written for 24 h. Left by an older app version, or by a kill in the middle of
// stopStaleSession. The age matters: a Stop killed just before it saved its
// pending record leaves the same state with a recent log.
const _isAbandonedLog = async (): Promise<boolean> => {
  if (trackingLifecycle.isStopping()) return false;
  if ((await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) !== null) return false;
  if ((await AsyncStorage.getItem(PENDING_FINISH_KEY)) !== null) return false;
  if (isLogUploadTaken(await AsyncStorage.getItem(LOG_UPLOADED_KEY))) return false;
  const log = await _readFullLog();
  return log.length > 0 && Date.now() - log[log.length - 1].ts > STALE_SESSION_MS;
};

const _deleteTrackingLog = async (): Promise<void> => {
  await _resetLogBuffer();
  await AsyncStorage.removeItem(TRACKING_LOG_KEY);
  await AsyncStorage.removeItem(LAST_POSITION_KEY);
};

// ✅ Upload the tracking log from the BACKGROUND auto-stop path so it doesn't
// wait for the user to foreground the app. Runs inside the same Transistor wake
// that detected the finish.
//
// Dedup: on SUCCESS we set LOG_UPLOADED_KEY='1' so HomeScreen.stopGPSTracking
// skips its own upload. On failure (no network, etc.) we leave the flag unset
// and the log in place, so the foreground stop still retries — that's why the
// flag is only written after a successful saveTrackingLog.
const _uploadTrackingLogOnFinish = async (
  participantId: string,
  eventId: string,
  sentCount: number,
): Promise<void> => {
  try {
    if (!participantId || !eventId) return;
    // Dedup on whether the log was actually uploaded — NOT on AppState. The old
    // AppState guard assumed a foreground finish would be handled by HomeScreen,
    // but if the app is foregrounded exactly as this runs, that handoff could drop
    // the upload entirely. LOG_UPLOADED_KEY (set only after a successful upload)
    // means whichever path runs first uploads and the rest skip — no double, no drop.
    try {
      if (isLogUploadTaken(await AsyncStorage.getItem(LOG_UPLOADED_KEY))) return;
    } catch { /* fall through and attempt the upload */ };
    // ✅ Claimed straight after the check (2026-11-26 second audit) — not after
    // the flush and the full-log read below, which left a sub-second window in
    // which HomeScreen's retry also read "not uploaded" and uploaded the same log.
    const myClaim = logClaimValue();
    await AsyncStorage.setItem(LOG_UPLOADED_KEY, myClaim);
    // Persist the in-memory buffer first so the 🏆 / 🛑 finish entries are in it,
    // then stitch the whole ride (all sealed segments + current) for upload.
    await _flushLogsNow();
    const logs: TrackingLogEntry[] = await _readFullLog();
    if (!logs || logs.length === 0) {
      // Nothing to send: give the claim back.
      if ((await AsyncStorage.getItem(LOG_UPLOADED_KEY)) === myClaim) await AsyncStorage.removeItem(LOG_UPLOADED_KEY);
      return;
    }

    let remaining = 0;
    try {
      const { QUEUE_COUNT_KEY, locationQueueService: lq } = require('./locationQueueService');
      const qStr = await AsyncStorage.getItem(QUEUE_COUNT_KEY);
      remaining = qStr ? (parseInt(qStr) || 0) : 0;
      // [#FINISH-PARK-BACKLOG] A finish during a drain parks the unsent rest as
      // leftovers before this upload: count this session's, or total_queued would
      // read 0 while the phone still holds them.
      const mine = (await lq.getOrphans()).filter((f: any) =>
        String(f.participantId) === String(participantId) && String(f.eventId) === String(eventId));
      remaining += mine.length;
    } catch { /* silent */ }

    const { locationService } = require('./locationService');

    // CLAIM BEFORE UPLOADING — this is what stops duplicate rows.
    //
    // The flag used to be set AFTER saveTrackingLog returned, so the gap between
    // the read at the top of this function and the write here spanned an entire
    // multi-second network call. HomeScreen.stopGPSTracking reads the same flag
    // and, landing inside that window, uploaded the very same log again. That is
    // the 43 duplicate rows in oc_tracking_logs_app on 2026-08-23 — 28% of all
    // rows, pairs 0-5s apart with identical counters.
    //
    // Claiming first narrows the window from seconds to the read-write gap. The
    // claim is released again if the save fails, so the other path still retries
    // — which is the behaviour the comment above always described but, because
    // saveTrackingLog swallowed its errors and returned void, never actually had.
    // (The claim itself is now taken right after the check above.)
    const uploaded = await locationService.saveStopLog(participantId, eventId, logs, sentCount, remaining);
    // Not our claim any more: a new Start cleared it during the upload. A '1'
    // written now would mark the NEW session's log as sent, and it would then be
    // skipped and deleted (clearUploadedTrackingLog).
    if ((await AsyncStorage.getItem(LOG_UPLOADED_KEY)) !== myClaim) return;
    if (uploaded === false) {
      try { await AsyncStorage.removeItem(LOG_UPLOADED_KEY); } catch { /* silent */ }
      return;
    }
    await AsyncStorage.setItem(LOG_UPLOADED_KEY, '1');   // confirmed — see LOG_CLAIM_STALE_MS
    if (API_CONFIG.DEBUG) console.log('📤 Tracking log uploaded from background after finish');
  } catch {
    // Silent — leave LOG_UPLOADED_KEY unset so the foreground stop retries.
  }
};

// ✅ Background fetch keepalive — REMOVED with Option B.
// The keepalive was specifically a wake-pulse for expo-location's TaskManager
// task on Samsung One UI's Adaptive Battery throttling. Transistor's native
// foreground service + WakeLock keeps itself alive without needing pulses.
// startBackgroundFetchKeepalive / stopBackgroundFetchKeepalive remain exported
// as no-ops so HomeScreen doesn't have to remove the calls in one go.
export const startBackgroundFetchKeepalive = async (): Promise<void> => {
  // No-op — kept for HomeScreen call-site compatibility.
};
export const stopBackgroundFetchKeepalive = async (): Promise<void> => {
  // No-op — kept for HomeScreen call-site compatibility.
};

// Haversine — straight-line distance between two GPS coordinates in metres.
function distanceMetres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * How far the participant must have moved to count as moving, given how long it
 * has actually been since the anchor position.
 *
 * Never stricter than the flat MOVEMENT_THRESHOLD (so it cannot suppress
 * anything the normal gate would have let through, however long a backlog
 * lasts) and never looser than GUARD_MIN_MOVE_METRES.
 */
function requiredMoveMetres(categoryIdNum: number, elapsedMs: number): number {
  const pace = MIN_PACE_MPS[categoryIdNum] ?? DEFAULT_MIN_PACE_MPS;
  const cap  = MOVEMENT_THRESHOLD[categoryIdNum] ?? DEFAULT_MOVEMENT_METRES;
  const scaled = pace * (Math.max(0, elapsedMs) / 1000);
  return Math.min(cap, Math.max(GUARD_MIN_MOVE_METRES, scaled));
}

// Normalised location shape produced by the engine before handing off to the
// shared send pipeline. Lets us share processLocationForSend across engines.
interface NormalizedRawLocation {
  latitude: number;
  longitude: number;
  altitude: number | null;
  accuracy: number | null;
  altitudeAccuracy: number | null;
  speed: number | null;
  heading: number | null;
  timestamp: number;
  mocked: boolean;
}

// ✅ SHARED SEND PIPELINE — single source of truth for: race-start gating,
// throttling, movement filtering, elevation/battery enrichment, send-gap
// diagnostics, the actual HTTP send, finish-approach activation, and
// auto-stop.
//
// With Option B in place, this is now called only by Transistor's onLocation
// handler. The TaskManager.defineTask block below is kept for backward
// compatibility but won't fire unless an old app install has a leftover task.
//
// ✅ CONCURRENCY GUARD: Transistor emits 1-2 onLocation fires very rapidly at
// session start (both from its own initial state detection AND from the
// changePace(true) we call right after start()). With concurrent JS execution
// and AsyncStorage being non-atomic (read-then-write), two fires within ~25ms
// can both:
//   - read LAST_POSITION_KEY as null (Fix 5 hasn't written yet)
//   - read LAST_SENT_KEY as 0 (throttle hasn't been updated)
//   - progress through every check
//   - both call HTTP send
// Server-side dedup catches the duplicate (same row ID returned), but the
// device still made 2 network requests it shouldn't have.
//

let _isProcessingSend = false;
let _sendStartedAt = 0;
// Hard ceiling on how long the mutex may stay held. A network send/drain that
// hangs (half-open TCP socket on flaky cell — no response, no error, just a
// stalled socket the OS won't kill for minutes) would otherwise keep the mutex
// locked, and EVERY onLocation fire during that window would be dropped at the
// guard below — silent total tracking loss until the app is next foregrounded.
// If the mutex has been held longer than this, a prior send is presumed hung;
// force-release so the current fire can proceed. 120s comfortably exceeds any
// legitimate send (which should itself be timeout-bounded — see note in
// locationService.sendLocation / processQueue).
const SEND_MUTEX_MAX_MS = 120000;

// [#SAME-FIX-ONCE] Capture times (ms) of the last fixes this session sent or
// queued. Storage, not memory: the listener and a headless context share it.
// Cleared at Start and at the full stop, like LAST_POSITION_KEY.
export const RECENT_FIX_TS_KEY = '@PFSLive:recentFixTs';
const RECENT_FIX_TS_MAX = 30;
const _readFixTs = async (): Promise<number[]> => {
  try {
    const a = JSON.parse((await AsyncStorage.getItem(RECENT_FIX_TS_KEY)) || '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'number') : [];
  } catch { return []; }
};
const _fixTsSeen = async (ts: number): Promise<boolean> => (await _readFixTs()).includes(ts);
const _rememberFixTs = async (ts: number): Promise<void> => {
  try {
    const a = (await _readFixTs()).filter((x) => x !== ts);
    a.push(ts);
    await AsyncStorage.setItem(RECENT_FIX_TS_KEY, JSON.stringify(a.slice(-RECENT_FIX_TS_MAX)));
  } catch { /* never let bookkeeping cost a fix */ }
};

const processLocationForSend = async (
  raw: NormalizedRawLocation,
  source: 'task' | 'transistor',
): Promise<void> => {
  if (_isProcessingSend) {
    const heldFor = Date.now() - _sendStartedAt;
    if (heldFor < SEND_MUTEX_MAX_MS) {
      if (API_CONFIG.DEBUG) {
        console.log(`⏭️ processLocationForSend already running — skipping concurrent fire (${source})`);
      }
      return;
    }
    // Mutex stuck — the previous send/drain hung. Force-release and continue so
    // tracking can't be silently frozen by one stalled socket.
    await addLog('⚠️', `Send mutex held ${(heldFor / 1000).toFixed(0)}s — forcing release (prior send hung) [${source}]`);
    _isProcessingSend = false;
  }
  _isProcessingSend = true;
  _sendStartedAt = Date.now();
  try {
    return await _processLocationForSendInternal(raw, source);
  } finally {
    _isProcessingSend = false;
  }
};

const _processLocationForSendInternal = async (
  raw: NormalizedRawLocation,
  source: 'task' | 'transistor',
): Promise<void> => {
  const tag = source === 'transistor' ? ' [t]' : '';
  const now = Date.now();

  // ✅ DEFENSE-IN-DEPTH: this is the single chokepoint every send path funnels
  // through (onLocation, headless, drain). Validate coords here too, not just at
  // the call sites, so no present or future caller can hand an undefined/NaN
  // lat/lon into the send/AsyncStorage/native path — the exact shape that has
  // crashed iOS under the New Architecture. Cheap, and it can't mask a real fix.
  if (!raw
      || typeof raw.latitude !== 'number'  || !isFinite(raw.latitude)
      || typeof raw.longitude !== 'number' || !isFinite(raw.longitude)) {
    try { await addLog('⚠️', `Send skipped — invalid coords (lat/lon not finite)${tag}`); } catch { /* silent */ }
    return;
  }

  // ✅ Read previous fire-at BEFORE we overwrite it. The previous value is
  // what the freeze diagnostic uses to decide whether the engine was firing
  // during the gap (false freeze) or truly silent (real freeze).
  const prevFireAtStr = await AsyncStorage.getItem(LAST_LOC_FIRE_KEY);
  const prevFireAt = prevFireAtStr ? parseInt(prevFireAtStr) : 0;
  // Update fire-at for the NEXT call's diagnostic.
  await AsyncStorage.setItem(LAST_LOC_FIRE_KEY, String(now));

  try {
    const paramsJson = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!paramsJson) {
      // Session was stopped between this fire and processing. Silent return.
      return;
    }

    const { participantId, eventId, intervalSeconds, categoryId, raceStartTime, manualStart } = JSON.parse(paramsJson);

    // ✅ Zombie guard — same rule as the heartbeat / cold boot: nothing is sent
    // into a race whose gun is more than 24h old; the session is stopped instead.
    if (await _stopIfStale(`Send${tag}`)) return;

    // ✅ Race start check — block sends before race begins.
    //
    // The PRESTART_SKIP marker earns its ugliness: runners routinely press Start
    // 15-55min early, so this fires on every GPS event until the gun — 29,848
    // rows on 2026-08-23 alone. Without a distinct marker they are shaped just
    // like genuine send failures, which is exactly how that race's "617 API
    // rejections" false alarm happened (the real figure was ~1,120 network
    // errors, a normal 2-6%). Keep suppression greppable apart from failure.
    if (manualStart !== 1) {
      if (!raceStartTime) {
        await addLog('⏳', `PRESTART_SKIP — race time not set, not sending${tag}`);
        return;
      }
      const raceTimeMs = new Date(raceStartTime).getTime();
      if (isNaN(raceTimeMs) || now < raceTimeMs) {
        const minsLeft = isNaN(raceTimeMs) ? '?' : ((raceTimeMs - now) / 60000).toFixed(1);
        await addLog('⏳', `PRESTART_SKIP — race not started, ${minsLeft}min remaining${tag}`);
        return;
      }
    }

    // ✅ Sign of life in the race: cancels the "not tracking yet" check and moves
    // the 15-min watchdog on (see trackingSafetyService). Every fix that gets
    // this far counts — sent, queued or throttled — because the app is alive.
    void trackingSafetyService.onAlive(now);

    // [#HB-PULSE] What the heartbeat did, from the fix path (at most once a minute).
    void _enginePulse('fix', source === 'task' ? 'headless' : undefined);

    // [#SAME-FIX-ONCE] (2026-11-08, GTLC Winter day 2) A fix whose capture time
    // was already sent or queued is the engine replaying its last location (a
    // re-assert to MOVING answers at once with the last known fix, with that
    // fix's own timestamp; a motion-change carries it too). p6622: 10:43:18 went
    // out from the queue at 10:43:40, then again as a LIVE post at 10:45:15;
    // p6679 twice. The movement gate let it through (it compares with the newest
    // position, and the runner had moved on). Exact capture time only: a new fix
    // that is merely late is still sent.
    const fixTs = typeof raw.timestamp === 'number' && isFinite(raw.timestamp) ? Math.round(raw.timestamp) : 0;
    if (fixTs > 0 && (await _fixTsSeen(fixTs))) {
      await addLog('♻️', `Skipped — same fix as one already sent/queued (${new Date(fixTs).toISOString().slice(11, 19)})${tag}`);
      return;
    }

    // ✅ [#PRE-GUN-FIX] (2026-11-30, Trail de la Soupe) The race-start check above
    // reads the CLOCK, not the fix: a fix RECORDED before the gun that the engine
    // hands over after it went through. p8557's 07:43:30 fix (12 km from the
    // start, gun 08:30) went out at 11:19 and p9154's Start-time fix (09:43:31,
    // gun 10:00) at 12:00, each queued in the middle of a dead-zone backlog, and
    // became the first point of the trail. Sent live it would be worse: the
    // server stamps a live fix more than 30 min off its clock with the current
    // time, so it would land as a jump back to the start line. A fix from before
    // the gun is never part of the race; manual start has no gun to compare.
    if (manualStart !== 1 && fixTs > 0 && raceStartTime) {
      const gunMs = new Date(raceStartTime).getTime();
      if (!isNaN(gunMs) && fixTs < gunMs) {
        await addLog('⏳', `PRESTART_SKIP — fix recorded before the gun (${new Date(fixTs).toISOString().slice(11, 19)}), handed over after it${tag}`);
        return;
      }
    }

    // ── BOUNDED MULTI-BATCH DRAIN ──────────────────────────────────────────
    // processQueue drains at most batchSize (50) per call. After a long outage
    // the backlog can be hundreds deep; draining ONE batch per onLocation fire
    // meant ~30s of wall time per 50 fixes, so the live dot stayed frozen for
    // minutes after network returned (everything queued behind the backlog).
    // Loop the drain so a backlog clears within a single wake instead — but cap
    // it two ways so we never blow the iOS background-wake budget (~30s, often
    // less): MAX_DRAIN_BATCHES iterations AND DRAIN_TIME_BUDGET_MS wall time.
    // Whichever hits first stops the loop; the order guard below then queues the
    // current fix behind whatever's left, and the next wake / 10s processor
    // picks up the remainder. Nothing is lost; timestamps stay ascending.
    const MAX_DRAIN_BATCHES   = 5;       // 5 × batchSize(50) = up to 250 fixes/wake
    const DRAIN_TIME_BUDGET_MS = 12000;  // stay well under the iOS wake kill timer
    let _backlogRemains = false;
    // ✅ [#DRAIN-PROVEN] (2026-12-28, Bastogne) Did stored fixes really go out just
    // now? The order guard below may skip the queue throttle only then.
    let _drainProven = false;
    try {
      const { QUEUE_COUNT_KEY, locationQueueService: _lq } = require('./locationQueueService');
      const qCountStr = await AsyncStorage.getItem(QUEUE_COUNT_KEY);
      let qCount = qCountStr ? parseInt(qCountStr) : 0;

      // ── OFFLINE SHORT-CIRCUIT + WEDGE GUARD ──────────────────────────────
      // A backlog can only drain with network. Without a skip the loop below runs
      // on EVERY onLocation fire while offline — ~100 times across an 8-minute
      // dead zone, each burning up to DRAIN_TIME_BUDGET_MS on HTTP that must time
      // out before it fails. That background time is charged to the app on iOS and
      // is the most likely reason the 08-Aug session was terminated after two
      // outages.
      //
      // The original guard used hasNetwork() alone, but on 08-Aug that log line
      // ("📴 drain skipped") NEVER fired across 67 sessions despite 440 rejects:
      // NetInfo.fetch() reports connected/optimistic in a dead zone, so a real
      // outage was always treated as an online drain-that-fails. And one session
      // wedged for 3h — the queue stopped draining entirely while the app stayed
      // alive, because a persistently-failing head fix makes every pass flush 0
      // and nothing ever cleared _backlogRemains.
      //
      // So decide "offline" from OBSERVED outcomes, not the probe alone:
      //   • honour an active cooldown (set after repeated zero-flush passes) and
      //     skip the drain HTTP outright while it lasts;
      //   • otherwise attempt the drain, but track a consecutive-zero-flush streak
      //     across fires. Two dry passes → assume offline / poisoned head fix,
      //     open a 60s cooldown, and stop hammering the network. A single good
      //     drain resets everything.
      let _cooldownUntil = 0;
      try {
        const cuStr = await AsyncStorage.getItem(OFFLINE_UNTIL_KEY);
        _cooldownUntil = cuStr ? (parseInt(cuStr) || 0) : 0;
      } catch { /* silent */ }
      const _inCooldown = _cooldownUntil > Date.now();

      const _probeOk = (qCount > 0 && !_inCooldown) ? await _lq.hasNetwork() : true;

      if (qCount > 0 && (_inCooldown || !_probeOk)) {
        // Offline (probe says so, or we're inside the post-failure cooldown).
        // Hold the fixes, skip the drain HTTP. Cheap — no network attempt at all.
        const reason = _inCooldown ? 'cooldown' : 'no network';
        await addLog('📴', `Offline (${reason}) — ${qCount} fix(es) held, drain skipped${tag}`);
        _backlogRemains = true;
      } else if (qCount > 0) {
        const { locationService } = require('./locationService');
        const drainStart = Date.now();
        let totalFlushed = 0;
        // processQueue returns -1 when another caller already holds the mutex. That is
        // contention, not a network failure, and must not feed the wedge guard below.
        let drainWasBusy = false;

        for (let batch = 0; batch < MAX_DRAIN_BATCHES; batch++) {
          const flushed = await locationService.processQueue(participantId, eventId);
          if (flushed > 0) totalFlushed += flushed;

          const leftStr = await AsyncStorage.getItem(QUEUE_COUNT_KEY);
          qCount = leftStr ? parseInt(leftStr) : 0;

          // Stop when drained, when a batch made no progress (network failed
          // again — don't spin), or when the wake-time budget is spent.
          if (qCount === 0) break;
          if (flushed < 0) { drainWasBusy = true; break; }
          if (flushed === 0) break;
          if (Date.now() - drainStart >= DRAIN_TIME_BUDGET_MS) break;
          // Finish was detected & the engine torn down inside processQueue —
          // stop draining; the session is over and params are already cleared.
          try {
            const fin = await AsyncStorage.getItem(RACE_FINISHED_KEY);
            if (fin === '1') break;
          } catch { /* silent */ }
        }

        // Another caller holds the drain: only a send accepted in the last minute counts.
        _drainProven = totalFlushed > 0 || (drainWasBusy && _lq.sentRecently());

        if (totalFlushed > 0) {
          // Do NOT bump BACKGROUND_SENT_COUNT_KEY here — processQueue() already
          // increments it once per drained fix (locationService.ts:320). Adding
          // totalFlushed again counted every queued fix twice (DB 67 vs 77 when
          // 2 live + 10 queued + 55 live). Log only.
          let fin = '0';
          try { fin = (await AsyncStorage.getItem(RACE_FINISHED_KEY)) ?? '0'; } catch {}
          const pendingNote = fin === '1'
            // Never discarded: a finish parks the rest as leftovers [#FINISH-PARK-BACKLOG].
            ? `(race over — ${qCount} fix(es) left in the queue, the rest parked as leftovers)`
            : `(${qCount} still pending)`;
          await addLog('📤', `Drained ${totalFlushed} queued fix(es) ${pendingNote} before live send${tag}`);
        }

        // ── WEDGE GUARD ────────────────────────────────────────────────────
        // A pass that flushed something = network is really back → clear the
        // streak and any cooldown. A pass that flushed NOTHING while fixes remain
        // = the head fix is failing (dead zone the probe missed, or a poisoned
        // fix the server keeps rejecting). Count it; after DRAIN_FAILS_TO_OFFLINE
        // in a row, open a cooldown so we stop burning wake-time on HTTP that
        // isn't going through. The cooldown auto-expires, so recovery is
        // automatic once the network genuinely returns.
        try {
          if (totalFlushed > 0) {
            await AsyncStorage.removeItem(DRAIN_FAILS_KEY);
            await AsyncStorage.removeItem(OFFLINE_UNTIL_KEY);
          } else if (qCount > 0 && !drainWasBusy) {
            const fStr = await AsyncStorage.getItem(DRAIN_FAILS_KEY);
            const fails = (fStr ? (parseInt(fStr) || 0) : 0) + 1;
            await AsyncStorage.setItem(DRAIN_FAILS_KEY, String(fails));
            if (fails >= DRAIN_FAILS_TO_OFFLINE) {
              await AsyncStorage.setItem(OFFLINE_UNTIL_KEY, String(Date.now() + OFFLINE_COOLDOWN_MS));
              await addLog('📴', `Drain stalled ${fails}× — backing off network for ${Math.round(OFFLINE_COOLDOWN_MS / 1000)}s${tag}`);
            }
          }
        } catch { /* silent */ }

        _backlogRemains = qCount > 0;
      }
    } catch { /* silent — drain failure must never block the live send */ }

    // [#FINISH-PARK-BACKLOG] The drain above can END the session: a finish answer
    // closes it and parks the rest (finishBackgroundStop). Nothing below belongs
    // to a session that is over. Without this return the rest of the path still
    // sent nothing, but only by accident: _doFullStop clears the last position,
    // so this fix was taken for a session's first one and only recorded. Since
    // 2026-11-08 every finish found during a drain ends here, so make it explicit.
    if (!(await AsyncStorage.getItem(TRACKING_PARAMS_KEY))) return;

    let finishApproach = await AsyncStorage.getItem(FINISH_APPROACH_KEY);

    // 🏁 OFFLINE finish-approach fallback — runs ONLY while offline.
    // Online, the server's ALONG-ROUTE distance_to_finish is authoritative and
    // activates 5s at the right point, so this local path is gated on
    // _backlogRemains (queue not empty => sends are failing). Without that gate
    // it fired early online: on bends 1.2km of route reads as <1km crow-flies.
    //
    // Distance = last server value (reseeded on every successful send) minus
    // ground covered since — i.e. dead reckoning along the real path, which
    // tracks route distance far better than straight-line. Cross-checked
    // against straight-line so GPS drift can't trigger it from far away.
    // 'Poll faster' only — NEVER 'finished' (server stays the finish authority).
    if (finishApproach !== '1' && _backlogRemains) {
      try {
        const remStr = await AsyncStorage.getItem(REMAINING_KEY);
        if (remStr) {
          const st = JSON.parse(remStr);
          const moved = distanceMetres(st.lat, st.lon, raw.latitude, raw.longitude);
          // Noise floor: this block runs BEFORE the accuracy/movement filters,
          // so raw GPS jitter while stationary would be counted as progress and
          // erode `remaining` over a long offline stop. Ignore sub-5m deltas and
          // cap implausible jumps (bad fix / signal re-acquire).
          const DR_MIN_MOVE_M = 5;
          const DR_MAX_MOVE_M = 500;
          const counts = (moved >= DR_MIN_MOVE_M && moved <= DR_MAX_MOVE_M);
          const remaining = counts ? Number(st.m) - moved : Number(st.m);

          // Re-anchor ONLY when a decrement actually happened — otherwise small
          // real movements would be repeatedly discarded against a moving anchor
          // instead of accumulating across fixes.
          if (counts) {
            await AsyncStorage.setItem(REMAINING_KEY, JSON.stringify({
              m: remaining, lat: raw.latitude, lon: raw.longitude,
            }));
          }

          if (remaining <= LOCAL_FINISH_APPROACH_M) {
            // Loop-course guard: require >= 3 CAPTURED fixes (sent + queued).
            // Sent-count alone freezes offline — queued fixes keep it advancing.
            const _scStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
            const _sc = _scStr ? (parseInt(_scStr) || 0) : 0;
            const { QUEUE_COUNT_KEY } = require('./locationQueueService');
            const _qcStr = await AsyncStorage.getItem(QUEUE_COUNT_KEY);
            const _qc = _qcStr ? (parseInt(_qcStr) || 0) : 0;

            // Sanity cap: route-remaining <=1km implies straight-line <=1km, so
            // this never blocks a true positive — it only rejects DR drift.
            let straightOk = true;
            const fcStr = await AsyncStorage.getItem(FINISH_COORDS_KEY);
            if (fcStr) {
              const fc = JSON.parse(fcStr);
              straightOk = distanceMetres(raw.latitude, raw.longitude, fc.lat, fc.lon) <= LOCAL_FINISH_APPROACH_M;
            }

            if ((_sc + _qc) >= 3 && straightOk) {
              await AsyncStorage.setItem(FINISH_APPROACH_KEY, '1');
              await AsyncStorage.setItem(NEAR_FINISH_KEY, '1');
              finishApproach = '1'; // so effectiveInterval + movementFloor use it THIS fix
              try {
                await BackgroundGeolocation.setConfig({
                  geolocation: {
                    locationUpdateInterval:        FINISH_APPROACH_INTERVAL * 1000,
                    fastestLocationUpdateInterval: FINISH_APPROACH_INTERVAL * 1000,
                    distanceFilter:                0,
                  },
                });
                await safeChangePace(true);
              } catch { /* silent */ }
              await addLog('🏁', `Finish approach (offline) — ${(remaining / 1000).toFixed(2)}km remaining (dead-reckoned)${tag}`);
            }
          }
        }
      } catch { /* silent */ }
    }

    // ✅ ORDER GUARD. The server snaps distance forward against the LATEST stored
    // device_timestamp and rejects anything older. So a newer live fix must NEVER
    // be stored while older fixes are still queued — that would advance the stored
    // timestamp past the backlog, and the server would stale-drop every remaining
    // queued fix (and the lone out-of-order fix mis-snaps off the large time gap:
    // the 13:18→13:40 / +12km false-finish bug). If the queue isn't empty yet, push
    // THIS fix to the tail and return — it flushes in order behind the older fixes
    // on a later fire / the 10s queue processor. Nothing is lost; timestamps stay
    // ascending. Only when the queue is empty do we send the live fix below.
    if (_backlogRemains) {
      try {
        const { locationQueueService } = require('./locationQueueService');

        // The backlog-order guard exists so that when a backlog is DRAINING
        // (network is back, we're flushing queued fixes), a freshly-arrived live
        // fix is queued BEHIND the backlog to keep timestamps ascending, instead
        // of racing ahead and mis-snapping. In that draining case we bypass the
        // queue throttle (throttle=false) because ordering, not spacing, matters.
        //
        // BUT when we're OFFLINE, the "backlog" is just the offline queue growing
        // — it isn't draining at all. If we bypass the throttle here too, EVERY
        // onLocation fire (every ~5-10s while moving) gets queued unthrottled, so
        // the offline queue balloons at the fire rate instead of the interval.
        // So: only bypass the throttle when we actually have network (real drain).
        // Offline → route through the normal THROTTLED insert so the queue grows
        // at the interval rate, exactly like a first-fix offline queue would.
        // allowProbe:false — a probe window is not a drain (see hasNetwork).
        const online = await locationQueueService.hasNetwork({ allowProbe: false });
        // ✅ [#DRAIN-PROVEN] (2026-12-28, Bastogne 100 km) "Online" is NetInfo's
        // opinion. With a link but no working data every send failed, the 60 s
        // cooldown was on, and NetInfo still said online: p11368 queued about a fix
        // a second instead of one per interval, filled the 1500 slots and lost
        // 111 min of its track (24 phones grew like this). So the throttle is
        // skipped only when stored fixes really went out in this pass.
        const draining = online && _drainProven;

        // ✅ Movement gate for the guard path.
        //
        // This block returns before BOTH the time throttle (LAST_SENT_KEY) and
        // the movement gate further down, so until now a fix queued here was
        // never movement-checked at all — one failed POST was enough to start
        // queueing every SDK fire (~5s), unthrottled and unfiltered, for as
        // long as the backlog lasted. A phone sitting still then posts a full
        // track of its own GPS noise. (The old comment below claimed the fix
        // "has already cleared the send throttle above"; it had not — that
        // throttle is read further down, after this early return.)
        //
        // The flat MOVEMENT_THRESHOLD cannot be reused here: it is calibrated
        // for one 30s interval and this path fires every ~5s. requiredMoveMetres
        // scales the same invariant to the real gap, so genuine motion still
        // passes at any cadence while noise does not. In the finish zone the
        // main gate's 1m floor applies unchanged — every metre near the line
        // still counts.
        const anchorStr = await AsyncStorage.getItem(LAST_POSITION_KEY);
        if (anchorStr) {
          const anchor = JSON.parse(anchorStr);
          const lastSentRaw = await AsyncStorage.getItem(LAST_SENT_KEY);
          const lastSentMs = lastSentRaw ? parseInt(lastSentRaw) : 0;
          // A missing, corrupt or future timestamp must not fabricate a huge gap
          // and with it a large requirement — fall back to the floor.
          const elapsedMs = (!lastSentMs || isNaN(lastSentMs) || lastSentMs > now)
            ? 0
            : now - lastSentMs;
          const movedM = distanceMetres(anchor.lat, anchor.lon, raw.latitude, raw.longitude);
          const needM = finishApproach === '1'
            ? FINISH_APPROACH_MIN_MOVE_METRES
            : Math.max(requiredMoveMetres(Number(categoryId), elapsedMs), accuracyFloorMetres(raw.accuracy, anchor.acc));

          if (movedM < needM) {
            await addLog('🚶', `Skipped — backlog fix moved only ${movedM.toFixed(1)}m (need ${needM.toFixed(1)}m)${tag}`);
            return;
          }
        }

        // Enrichment for a guard-queued fix. The main enrichment block sits after
        // the movement gate further down, which this early return never reaches —
        // so 2,401 of the 29,883 weekend rows (8%) stored battery_level AND
        // elevation_gain NULL, all of them queued through here. Same reads, same
        // order as lines ~1053-1073; a fix routed through this guard is a real
        // fix that WILL be sent, so it deserves the same fields.
        // Own try/catch, like the battery read below. Everything here runs inside
        // the enclosing `try { } catch { /* silent */ }` that ends in `return`, so
        // an AsyncStorage hiccup thrown from enrichment would skip addToQueue and
        // silently DROP the fix. Enrichment must never cost us the position.
        let guardElevationGain: number | undefined;
        try {
          if (raw.altitude !== null && raw.altitude !== undefined) {
            const lastAltStr = await AsyncStorage.getItem(LAST_ALTITUDE_KEY);
            if (lastAltStr) {
              const lastAlt = parseFloat(lastAltStr);
              if (!isNaN(lastAlt) && raw.altitude > lastAlt) {
                guardElevationGain = parseFloat((raw.altitude - lastAlt).toFixed(1));
              }
            }
          }
        } catch { /* silent */ }

        let guardBatteryLevel: number | undefined;
        let guardBatteryCharging: boolean | undefined;
        try {
          const level = await Battery.getBatteryLevelAsync();
          const state = await Battery.getBatteryStateAsync();
          guardBatteryLevel = Math.round(level * 100);
          guardBatteryCharging = state === Battery.BatteryState.CHARGING ||
                                 state === Battery.BatteryState.FULL;
        } catch { /* silent */ }

        const stored = await locationQueueService.addToQueue({
          latitude:         raw.latitude,
          longitude:        raw.longitude,
          altitude:         raw.altitude ?? undefined,
          accuracy:         raw.accuracy ?? undefined,
          altitudeAccuracy: raw.altitudeAccuracy ?? undefined,
          timestamp:        new Date(raw.timestamp).toISOString(),
          speed:            raw.speed ?? undefined,
          heading:          raw.heading ?? undefined,
          isMock:           raw.mocked || false,
          // Carried so a queued fix is not stored with is_moving NULL. 2,401 of the
          // 29,883 weekend rows (8%) had is_moving AND battery_level NULL together —
          // all queued through this guard, because the enrichment that derives them
          // runs further down, after this early return. Same derivation as line ~1008.
          isMoving:         raw.speed !== null && raw.speed !== undefined
                              ? raw.speed > 0.5
                              : undefined,
          elevationGain:    guardElevationGain,
          batteryLevel:     guardBatteryLevel,
          batteryCharging:  guardBatteryCharging,
          participantId,
          eventId,
          queuedAt:         new Date().toISOString(),
          retryCount:       0,
        }, /* throttle = */ !draining);

        // Bypass the queue throttle ONLY while online (a real drain): throttling
        // a drained fix again just discarded it — "Queue-throttled — fix dropped"
        // appeared in 94 of 141 logs on 2026-09-05/06 and is a main reason tracks
        // came back thinned.
        //
        // CORRECTION: this used to justify itself with "the fix has already
        // cleared the send throttle above". It had not — LAST_SENT_KEY is not
        // read until well after this block returns. Nothing gated this path at
        // all, which is why the movement check above was added; spacing is left
        // to that check rather than to the queue's own throttle.
        // While OFFLINE the backlog is not draining, and bypassing the throttle
        // would queue every onLocation fire (~5-10s) instead of one per interval,
        // filling the 500-fix cap several times faster and shifting out real
        // positions. That is what the note above warns about. Spacing is already
        // enforced upstream; the queue's job here is ordering, not rate limiting.
        // Only when it really was stored — a throttle drop logged its own line.
        if (stored) {
          // Advance the anchor: this fix IS being kept, it just travels via the
          // queue. Without this every subsequent backlog fix would compare
          // against the same stale position and pass regardless of movement.
          // Only once stored [#DRAIN-PROVEN]: a fix the queue throttle drops must
          // not move it, or the metres up to that fix are never recorded when
          // the runner then stands still. Same for the altitude baseline (without
          // it the next non-guarded fix took its gain from a stale altitude).
          await AsyncStorage.setItem(LAST_POSITION_KEY, JSON.stringify({
            lat: raw.latitude,
            lon: raw.longitude,
            acc: raw.accuracy ?? null,
          }));
          if (raw.altitude !== null && raw.altitude !== undefined) {
            await AsyncStorage.setItem(LAST_ALTITUDE_KEY, String(raw.altitude));
          }
        }
        if (stored) await addLog('📥', `Backlog present — current fix queued behind it${tag}`);
        if (stored && fixTs > 0) await _rememberFixTs(fixTs);   // [#SAME-FIX-ONCE]
      } catch { /* silent */ }
      return;
    }

    const categoryIdNum = Number(categoryId);
    const minMovementMetres = MOVEMENT_THRESHOLD[categoryIdNum] ?? DEFAULT_MOVEMENT_METRES;

    
    const effectiveInterval = finishApproach === '1'
      ? FINISH_APPROACH_INTERVAL
      : (intervalSeconds ?? 30);
    // Tolerance scales with the interval instead of a flat 5s. Transistor's
    // background fire cadence is irregular — the OS stretches the requested rate,
    // so for a 60s target a fix often lands at ~50s. Under the old 55s gate that
    // fix was skipped and the send slipped to the next one ~100s out (the 1min/2min
    // mix). Accepting a fix from ~75% of the interval onward lets the ~50s fix
    // through and holds the cadence near the target.
    const minGapMs = Math.round(effectiveInterval * 0.75) * 1000;
    const lastSentStr = await AsyncStorage.getItem(LAST_SENT_KEY);
    const lastSentAt = lastSentStr ? parseInt(lastSentStr) : 0;

    // Guard against clock jumps (Samsung) or corrupted timestamp.
    if (isNaN(lastSentAt) || lastSentAt > now) {
      await AsyncStorage.setItem(LAST_SENT_KEY, '0');
      await addLog('⏰', `Clock jump detected — LAST_SENT reset${tag}`);
    } else if (now - lastSentAt < minGapMs) {
      const elapsed = ((now - lastSentAt) / 1000).toFixed(1);
      await addLog('⏭️', `Throttled — only ${elapsed}s since last send (min ${(minGapMs/1000).toFixed(0)}s)${tag}`);
      return;
    }

    const currentAltitude = raw.altitude;
    const speed = raw.speed;
    const isMoving = speed !== null ? speed > 0.5 : undefined;

    // ✅ Movement check — skip if participant hasn't moved enough since last send.
    //
    // FIX 5: When LAST_POSITION_KEY is missing (very first fire of the session),
    // we used to bypass this check entirely and send immediately. That caused an
    // unwanted send at session start while the user was still stationary (the
    // id:1002 issue from the home-to-office log). Now we store the position and
    // skip the send — the next fire compares against this stored position and
    // sends only if the participant has actually moved.
    //
    // FIX 3: During finish approach the movement threshold was bypassed entirely
    // to ensure every metre near the line is recorded. But Transistor's
    // fastestLocationUpdateInterval (5s) can fire sometimes faster than 5s, and
    // when the participant is in a queue at the line the same coords get sent
    // twice within 2s. We now require >=1m even in the finish zone — small
    // enough that real motion always passes, large enough to suppress
    // byte-identical re-fires.
    const lastPosStr = await AsyncStorage.getItem(LAST_POSITION_KEY);
    if (!lastPosStr) {
      // First fire of the session — just record the position, don't send.
      await AsyncStorage.setItem(LAST_POSITION_KEY, JSON.stringify({
        lat: raw.latitude,
        lon: raw.longitude,
        acc: raw.accuracy ?? null,
      }));
      await addLog('📌', `First position recorded — waiting for movement${tag}`);
      return;
    }
    const lastPos = JSON.parse(lastPosStr);
    const moved = distanceMetres(lastPos.lat, lastPos.lon, raw.latitude, raw.longitude);
    // The category threshold, or the two fixes' accuracy when that is larger
    // (accuracyFloorMetres — GPS drift while standing still is not a move).
    const movementFloor = (finishApproach === '1')
      ? FINISH_APPROACH_MIN_MOVE_METRES
      : Math.max(minMovementMetres, accuracyFloorMetres(raw.accuracy, lastPos.acc));
    if (moved < movementFloor) {
      const label = (finishApproach === '1')
        ? `Skipped — identical position in finish approach (${moved.toFixed(1)}m)`
        : `Skipped — moved only ${moved.toFixed(1)}m (need ${Math.round(movementFloor * 10) / 10}m)`;
      await addLog('🚶', `${label}${tag}`);
      return;
    }

    // ✅ Enrichment AFTER the movement gate — elevation + battery reads only run
    // for a fix we're actually going to send, not on every suppressed fire.
    let elevationGain: number | undefined;
    let prevAltStr: string | null = null;
    if (currentAltitude !== null) {
      prevAltStr = await AsyncStorage.getItem(LAST_ALTITUDE_KEY);
      if (prevAltStr) {
        const lastAlt = parseFloat(prevAltStr);
        if (!isNaN(lastAlt) && currentAltitude > lastAlt) {
          elevationGain = parseFloat((currentAltitude - lastAlt).toFixed(1));
        }
      }
      await AsyncStorage.setItem(LAST_ALTITUDE_KEY, String(currentAltitude));
    }

    let batteryLevel: number | undefined;
    let batteryCharging: boolean | undefined;
    try {
      const level = await Battery.getBatteryLevelAsync();
      const state = await Battery.getBatteryStateAsync();
      batteryLevel = Math.round(level * 100);
      batteryCharging = state === Battery.BatteryState.CHARGING ||
                        state === Battery.BatteryState.FULL;
    } catch { /* silent */ }

    const location: LocationData = {
      latitude: raw.latitude,
      longitude: raw.longitude,
      altitude: currentAltitude ?? undefined,
      accuracy: raw.accuracy ?? undefined,
      altitudeAccuracy: raw.altitudeAccuracy ?? undefined,
      timestamp: new Date(raw.timestamp).toISOString(),
      speed: speed ?? undefined,
      heading: raw.heading ?? undefined,
      isMock: raw.mocked || false,
      elevationGain,
      batteryLevel,
      batteryCharging,
      isMoving,
    };

    // ✅ Commit throttle + position BEFORE the network call. Future fires that
    // arrive before our network round-trip completes will see this timestamp
    // and throttle themselves correctly.
    if (lastSentAt > 0 && now - lastSentAt >= PREVIOUS_DAY_QUIET_MS) {
      // A queued fix inside the gap was activity too (getSessionActivity).
      const lastQueuedAt = parseInt((await AsyncStorage.getItem(LAST_QUEUED_KEY)) || '0', 10) || 0;
      if (!(lastQueuedAt > lastSentAt && now - lastQueuedAt < PREVIOUS_DAY_QUIET_MS)) {
        await AsyncStorage.setItem(QUIET_GAP_END_KEY, String(now));
      }
    }
    await AsyncStorage.setItem(LAST_SENT_KEY, String(now));
    const committedPos = JSON.stringify({
      lat: location.latitude,
      lon: location.longitude,
      acc: raw.accuracy ?? null,
    });
    await AsyncStorage.setItem(LAST_POSITION_KEY, committedPos);
    // [#SAME-FIX-ONCE] sent now, or queued by sendLocation if the post fails.
    if (fixTs > 0) await _rememberFixTs(fixTs);

    // ✅ FIX 4: Send-gap diagnostic, now with false-positive suppression.
    //
    // Old behaviour: warned "POSSIBLE FREEZE" whenever gapSec > expected+10s,
    // which lit up red whenever the participant stopped at a traffic light
    // long enough for the movement filter to suppress 2-3 fires (e.g. the
    // 85s and 45s "freezes" in the office-to-home log were actually false
    // positives — Transistor was firing every 5s, the movement filter was
    // doing its job).
    //
    // New behaviour: only mark as freeze if no engine fires happened between
    // the last send and now. If prevFireAt is well after lastSentAt, Transistor
    // was firing during the gap → this is a "long pause" not a freeze.
    const lastSentValid = (lastSentAt > 0 && !isNaN(lastSentAt) && lastSentAt <= now);
    if (lastSentValid) {
      const gapSec = (now - lastSentAt) / 1000;
      const expectedSec = effectiveInterval;
      // 5s tolerance for clock jitter
      const engineWasFiring = prevFireAt > lastSentAt + 5000;
      const isFreeze = gapSec > (expectedSec + 10) && !engineWasFiring;
      const longPause = gapSec > (expectedSec + 10) && engineWasFiring;
      // 2026-10-20 re-check: every gap over 4 min on 10-17/18 (98 of them) was a
      // queue/offline period or an OS kill, yet all were labelled "movement
      // filter" — LAST_SENT_KEY advances only on live sends. Say what happened.
      let lastQueuedAt = 0;
      try { lastQueuedAt = parseInt((await AsyncStorage.getItem(LAST_QUEUED_KEY)) ?? '0', 10) || 0; } catch { /* silent */ }
      const restartedInGap = _jsContextStartedAt > lastSentAt;
      const queuedInGap = lastQueuedAt > lastSentAt;
      const icon = isFreeze ? '⏱️🔴' : '⏱️';
      const suffix = gapSec <= (expectedSec + 10) ? ''
        : restartedInGap ? ' — app was restarted during the gap (killed by the OS?)'
        : queuedInGap ? ' — no network: fixes were queued, delivered from the queue'
        : isFreeze ? ' — POSSIBLE FREEZE/THROTTLE'
        : (longPause ? ' — long pause (engine alive, movement filter)' : '');
      await addLog(icon, `Send gap ${gapSec.toFixed(1)}s (expected ~${expectedSec}s)${suffix}${tag}`);
    }

    await addLog('📍', `Sending — lat:${location.latitude.toFixed(5)} lon:${location.longitude.toFixed(5)} spd:${location.speed?.toFixed(1) ?? '?'}m/s (${location.speed != null ? (location.speed * 3.6).toFixed(1) : '?'}km/h) bat:${location.batteryLevel ?? '?'}% ele:${location.altitude?.toFixed(0) ?? '?'}m${tag}`);

    // Import here to avoid circular deps at module level.
    const { locationService } = require('./locationService');

    // ✅ Queue-on-fail is always allowed here; the OFFLINE-QUEUE throttle now
    // lives in locationQueueService.addToQueue (single chokepoint), so a failed
    // send hands the fix to addToQueue, which drops it if we already queued one
    // this interval. That keeps the offline backlog at the interval rate without
    // this path needing its own throttle — and the order-guard re-queue above is
    // covered by the same chokepoint.
    let result: any = { success: false };
    try {
      result = await locationService.sendLocation(participantId, eventId, location, true);
    } catch (sendErr: any) {
      await addLog('📦', `Send failed — queued (subject to queue throttle). Error: ${sendErr?.message ?? 'unknown'}${tag}`);
      return;
    }

    if (!result.success) {
      await addLog('🔴', `API rejected — ${result.message ?? 'unknown'}${tag}`);
      // ✅ [#DRAIN-PROVEN] Neither sent nor queued: this fix exists nowhere, so the
      // anchor and altitude go back, or a runner who now stands still has no fix here.
      if (/^Location not queued/.test(result.message ?? '') && lastPosStr
          && (await AsyncStorage.getItem(LAST_POSITION_KEY)) === committedPos) {
        await AsyncStorage.setItem(LAST_POSITION_KEY, lastPosStr);
        if (prevAltStr !== null) await AsyncStorage.setItem(LAST_ALTITUDE_KEY, prevAltStr);
      }
      return;
    }

    await addLog('✅', `Sent OK — id:${result.locationId ?? '?'} dist_to_finish:${result.distance_to_finish_km ?? '?'}km${tag}`);
    // A delivered fix ends the drain-failure streak (2026-10-20 re-check). It was
    // cleared only by a drain pass that flushed something, so after one outage the
    // streak stayed at N and the first dry pass of the NEXT blip opened the 60 s
    // cooldown at once: 420 of 525 "Drain stalled" lines on 10-17/18 had N >= 3.
    try { await AsyncStorage.removeItem(DRAIN_FAILS_KEY); } catch { /* silent */ }
    const countStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
    const count = countStr ? parseInt(countStr) : 0;
    const sentCount = count + 1;
    await AsyncStorage.setItem(BACKGROUND_SENT_COUNT_KEY, String(sentCount));

    // Cache finish coords once (server-provided) for the OFFLINE approach fallback.
    if (result.finish_lat != null && result.finish_lon != null) {
      try {
        if (!(await AsyncStorage.getItem(FINISH_COORDS_KEY))) {
          await AsyncStorage.setItem(FINISH_COORDS_KEY, JSON.stringify({ lat: Number(result.finish_lat), lon: Number(result.finish_lon) }));
        }
      } catch { /* silent */ }
    }

    // ✅ Reseed remaining-to-finish from server truth on EVERY successful send.
    // This is what the offline path dead-reckons from, and it wipes any drift
    // accumulated during a previous outage.
    if (result.distance_to_finish_km != null) {
      try {
        await AsyncStorage.setItem(REMAINING_KEY, JSON.stringify({
          m: Number(result.distance_to_finish_km) * 1000,
          lat: raw.latitude,
          lon: raw.longitude,
        }));
      } catch { /* silent */ }
    }

    // ✅ Finish-line approach: activate 5s interval when ≤ 1km to finish.
    // Loop-course guard: skip finish approach for first 3 sends (~90s).
    const distToFinish = (sentCount < 3)
      ? null
      : (result.distance_to_finish_km ?? result.distance_to_next_cp ?? null);
    if (distToFinish !== null && distToFinish <= FINISH_APPROACH_THRESHOLD) {
      const wasActive = finishApproach === '1';
      await AsyncStorage.setItem(FINISH_APPROACH_KEY, '1');
      await AsyncStorage.setItem(NEAR_FINISH_KEY, '1');
      if (!wasActive) {
        try {
          await BackgroundGeolocation.setConfig({
            geolocation: {
              locationUpdateInterval:        FINISH_APPROACH_INTERVAL * 1000,  // 5000
              fastestLocationUpdateInterval: FINISH_APPROACH_INTERVAL * 1000,  // 5000
              distanceFilter:                0,
            },
          });
          await safeChangePace(true);
        } catch { /* silent — config change must never break the send */ }
        await addLog('🏁', `Finish approach activated — ${distToFinish.toFixed(2)}km to finish, sending every 5s${tag}`);
      }
    } else if (distToFinish !== null && distToFinish > FINISH_APPROACH_THRESHOLD) {
      if (finishApproach === '1') {
        try {
          await BackgroundGeolocation.setConfig({
            geolocation: {
              locationUpdateInterval:        fixIntervalMs(intervalSeconds),
              fastestLocationUpdateInterval: 5000,
              distanceFilter:                BASE_DISTANCE_FILTER_M,
            },
          });
          await safeChangePace(true);
        } catch { /* silent */ }
        await addLog('🔄', `Finish approach reset — now ${distToFinish.toFixed(2)}km from finish${tag}`);
      }
      await AsyncStorage.removeItem(FINISH_APPROACH_KEY);
      // Clear the near-finish flag too, so it means "near the finish now".
      // The fast-cyclist case it was introduced for (1.5km → 0.02km in one 30s
      // interval) is unaffected: the ≤1km branch above sets it before the
      // auto-stop check reads it within this same handler. See the declaration
      // for why that check cannot currently veto a stop either way.
      await AsyncStorage.removeItem(NEAR_FINISH_KEY);
    }

    // ✅ Auto-stop detection — RR vs distance authority split.
    const serverFinished = result.finished === 1 || result.finished === '1';
    const finishSource = result.finish_source ?? 'distance';
    const finishedRaw = result.distance_to_finish_km ?? null;
    const nearFinish = await AsyncStorage.getItem(NEAR_FINISH_KEY);

    const shouldStop = (finishSource === 'rr')
      ? serverFinished
      : (
          serverFinished &&
          finishedRaw !== null &&
          finishedRaw <= FINISH_LINE_THRESHOLD_KM &&
          sentCount >= 3 &&
          nearFinish === '1'
        );

    if (shouldStop) {
      // ✅ Safety notifications off FIRST. This path never runs _doFullStop (the
      // only other disarm), and a runner who finishes with the phone in a pocket
      // never reaches HomeScreen's stop: without it the watchdog fired "Livio
      // stopped tracking" 15 min after a healthy race. First, so a throw below
      // or the OS suspending the app once the engine stops cannot skip it.
      // Never throws.
      await trackingSafetyService.disarm();
      await AsyncStorage.setItem(RACE_FINISHED_KEY, '1');
      // Again, now that the flag is set: this fix's own onAlive runs without
      // await (void, above) and its schedule can land after the first disarm
      // but before the flag, when sessionOver() still said "running". From here
      // on onAlive sees the finish and does nothing. Same as _doFullStop.
      await trackingSafetyService.disarm();
      // Stash the IDs so the log can still be uploaded after we clear the session
      // below. Clearing TRACKING_PARAMS_KEY makes isTracking() correctly return
      // false for a finished race, so restore() won't resurrect it on relaunch.
      try {
        await AsyncStorage.setItem(PENDING_FINISH_KEY, JSON.stringify({ participantId, eventId }));
        await AsyncStorage.removeItem(TRACKING_PARAMS_KEY);
        // The session's clock goes with it, as in _doFullStop (developer report
        // 2026-10-30): a runner who finishes with Livio closed never reaches that
        // teardown, and the next race's Start showed this race's elapsed time.
        await AsyncStorage.removeItem(SESSION_START_KEY);
      } catch { /* silent — upload paths fall back to any surviving params */ }
      await addLog(
        '🏆',
        finishSource === 'rr'
          ? `Finish confirmed by RaceResult (finished=1) — stopping GPS${tag}`
          : `Finish line crossed — ${finishedRaw?.toFixed(3)}km to finish, stopping GPS${tag}`
      );

      // Tear down both engines. With Option B only Transistor is running, but
      // we still call Location.stopLocationUpdatesAsync defensively in case an
      // old app install left a registered task.
      try { await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK); } catch { /* silent */ }
      try {
        await BackgroundGeolocation.stop();
        _removeTransistorListeners();
      } catch { /* silent */ }
      await addLog('🛑', `GPS engines stopped — finish line reached${tag}`);

      // ✅ Upload the tracking log NOW, in this same background wake, instead of
      // waiting for the app to be foregrounded. Done last so the log includes the
      // 🏆 / 🛑 finish entries above. LOG_UPLOADED_KEY prevents a double upload
      // when HomeScreen.stopGPSTracking later runs on foreground.
      await _uploadTrackingLogOnFinish(participantId, eventId, sentCount);
      await clearUploadedTrackingLog();
    }

  } catch (err: any) {
    await addLog('❌', `processLocationForSend crashed: ${err?.message ?? 'unknown error'}${tag}`);
  }
};

// ✅ DEFENSIVE: TaskManager.defineTask is still called at module load even
// though we no longer register the task. If a user upgrades from an older
// version of the app that DID register the task, the OS will continue to
// invoke it at the old cadence until we explicitly stop it. Without this
// defineTask call here, expo-task-manager would throw "Task not defined"
// errors and the OS would keep retrying. The task body itself is now a no-op
// because TRANSISTOR_ACTIVE_KEY is set whenever Transistor is running.
TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }: any) => {
  if (error) return;
  if (!data?.locations?.length) return;

  // If Transistor is the active sender (normal case in this version), no-op.
  try {
    const transistorActive = await AsyncStorage.getItem(TRANSISTOR_ACTIVE_KEY);
    if (transistorActive === '1') return;
  } catch { /* silent */ }

  // Fallback path — only reached if Transistor failed to start.
  try {
    const paramsJson = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!paramsJson) return;
    const { categoryId, intervalSeconds, manualStart } = JSON.parse(paramsJson);
    await addLog('🔔', `Task fired (fallback) — cat:${categoryId} interval:${intervalSeconds}s manualStart:${manualStart ?? 0}`);
  } catch { /* silent */ }

  const raw = data.locations[data.locations.length - 1];
  if (!raw?.coords || typeof raw.coords.latitude !== 'number') return;
  await processLocationForSend({
    latitude:         raw.coords.latitude,
    longitude:        raw.coords.longitude,
    altitude:         raw.coords.altitude ?? null,
    accuracy:         raw.coords.accuracy ?? null,
    altitudeAccuracy: raw.coords.altitudeAccuracy ?? null,
    speed:            raw.coords.speed ?? null,
    heading:          raw.coords.heading ?? null,
    timestamp:        raw.timestamp,
    mocked:           raw.mocked || false,
  }, 'task');
});

// Module-level reference to the AppState subscription so we can clean it up if
// startWatchingPosition is called twice without stop in between. (With the
// expo-location foreground watch removed this listener no longer restarts a
// watch — it remains only for lightweight lifecycle logging and is torn down
// cleanly on stop.)
let _fgAppStateSubscription: ReturnType<typeof AppState.addEventListener> | null = null;

// Module-level UI callback. Transistor's onLocation handler always invokes
// _uiCallback (rather than a captured closure), so HomeScreen can swap in a
// new callback on remount via attachUi without restarting tracking. When
// _uiCallback is null, location fires simply aren't mirrored to the UI.
let _uiCallback: ((position: GPSPosition) => void) | null = null;
let _uiIntervalMs: number = 5000;

// ✅ Foreground UI updates are now driven directly by Transistor's onLocation
// handler (see startWatchingPosition) instead of a second expo-location
// watchPositionAsync. Running two CLLocationManager streams into JS at once
// doubled the native→JS callback pressure that destabilised Hermes under the
// New Architecture. These remain as no-ops so the existing call-sites
// (attachUi, the AppState listener, _doFullStop, startWatchingPosition) don't
// need to change.
const _startFgWatch = async (): Promise<void> => {
  // No-op — Transistor onLocation drives the UI now.
};

const _stopFgWatch = async (): Promise<void> => {
  // No-op — nothing to stop; Transistor owns the location stream.
};

// ✅ Internal: register a lightweight AppState listener. Removes any previous
// listener first so callers can re-register safely (idempotent). With the
// second location engine gone this no longer manages a watch — it just keeps
// the lifecycle log honest.
const _registerFgAppStateListener = (): void => {
  if (_fgAppStateSubscription) {
    _fgAppStateSubscription.remove();
    _fgAppStateSubscription = null;
  }
  _fgAppStateSubscription = AppState.addEventListener('change', (nextState) => {
    if (nextState === 'active') {
      addLog('📱', 'App foregrounded — UI driven by Transistor onLocation');
    } else if (nextState === 'background') {
      addLog('🌙', 'App backgrounded — Transistor continues in background');
    }
  });
};

// ════════════════════════════════════════════════════════════════════════
// ✅ TRANSISTOR LISTENER REGISTRATION — single source of truth.
//
// The native engine (start/stop) and these JS listeners have SEPARATE
// lifecycles. A running engine with NO listeners attached still samples GPS but
// never calls into JS — processLocationForSend never runs, nothing is sent, and
// getState().enabled still reads true, so it looks healthy while being
// functionally deaf. Registering only inside startWatchingPosition left two
// paths exposed to exactly that:
//   1. Watchdog restart after a full stop (stop() also calls removeListeners()).
//   2. Cold relaunch onto an active session — a fresh JS context where
//      startWatchingPosition never ran, so zero listeners, while the native
//      service survived (stopOnTerminate:false) and getState().enabled === true.
//
// This helper registers all three listeners in one place so EVERY path that
// brings the engine up can (re)attach them. removeListeners() first makes it
// idempotent: calling it again detaches the old handlers and attaches fresh
// ones instead of double-firing.
// ════════════════════════════════════════════════════════════════════════
// Handles of the listeners _registerTransistorListeners attached in THIS JS
// context. Removed one by one in _removeTransistorListeners.
let _transistorSubs: Array<{ remove: () => void }> = [];

// SDK 5.1.1's removeListeners() is broken: it walks its subscription list with
// forEach while each remove() splices that same list, so only every other
// listener is removed. Each re-attach therefore left about half the old
// listeners alive — logs on 10-17/18 had every heartbeat 2-6x and a single fix
// logged up to 52x (p4848, 25 re-attaches), each copy running the keepalive
// pull, liveness ping and changePace again. Remove our own handles instead; the
// SDK call stays as a sweep for anything else.
const _removeTransistorListeners = (): void => {
  for (const sub of _transistorSubs) {
    try { sub.remove(); } catch { /* silent */ }
  }
  _transistorSubs = [];
  try { BackgroundGeolocation.removeListeners(); } catch { /* silent */ }
};

const _trackTransistorSub = (sub: any): void => {
  if (sub && typeof sub.remove === 'function') _transistorSubs.push(sub);
};

// [#HB-DIAG] (2026-11-08, GTLC Winter) What the heartbeat ping tells the server
// besides "alive": the queue, leftovers, battery, engine state, a finish waiting
// for teardown, the network as the app sees it, and where the beat ran. p6755's
// phone held the end of its race for hours and nothing on the server showed it.
// Every read is bounded / caught — the ping must go out even if one read fails
// (a hung battery read once lost the start ping).
const HB_DIAG_READ_MS = 2000;
const _boundedRead = <T,>(p: Promise<T>): Promise<T | undefined> =>
  Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), HB_DIAG_READ_MS))]);

const _heartbeatDiag = async (src: 'fg' | 'bg' | 'headless'): Promise<import('./locationService').HeartbeatDiag> => {
  const diag: import('./locationService').HeartbeatDiag = { src };
  try {
    const { QUEUE_COUNT_KEY, locationQueueService: lq } = require('./locationQueueService');
    const q = parseInt((await AsyncStorage.getItem(QUEUE_COUNT_KEY)) || '0', 10);
    if (!isNaN(q)) diag.queue = q;
    const orphans = await _boundedRead<any[]>(lq.getOrphans());
    if (Array.isArray(orphans)) diag.orphans = orphans.length;
    const online = await _boundedRead<boolean>(lq.hasNetwork({ allowProbe: false }));
    if (typeof online === 'boolean') diag.online = online;
  } catch { /* silent */ }
  try { diag.finishPending = (await AsyncStorage.getItem(RACE_FINISHED_KEY)) === '1'; } catch { /* silent */ }
  const st = await _boundedRead<any>(BackgroundGeolocation.getState());
  if (typeof st?.isMoving === 'boolean') diag.moving = st.isMoving;
  const b = await _boundedRead(_readBatteryState());
  if (b && typeof b.level === 'number') diag.battery = b.level;
  return diag;
};

// [#HB-DRAIN] (2026-11-08, GTLC Winter p6755) The heartbeat drained the backlog
// only THROUGH a fresh fix (getCurrentPosition → onLocation → the send path's
// drain). Indoors, after the race, that fix times out — and a runner standing
// still sends no onLocation at all — so a phone that was back online kept its
// backlog until Livio was opened. Drain directly from the beat, bounded like the
// onLocation drain (DRAIN_TIME_BUDGET_MS there), and not while the send path's
// offline cooldown is on (it opened that cooldown because drains were failing).
const HB_DRAIN_BUDGET_MS = 12000;
const _drainBacklogOnHeartbeat = async (where: string, budgetMs: number = HB_DRAIN_BUDGET_MS): Promise<void> => {
  try {
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) return;
    const { participantId, eventId } = JSON.parse(raw);
    if (!participantId || !eventId) return;
    const { QUEUE_COUNT_KEY } = require('./locationQueueService');
    const queued = parseInt((await AsyncStorage.getItem(QUEUE_COUNT_KEY)) || '0', 10) || 0;
    if (queued === 0) return;
    const cooldownUntil = parseInt((await AsyncStorage.getItem(OFFLINE_UNTIL_KEY)) || '0', 10) || 0;
    if (cooldownUntil > Date.now()) return;
    const { locationService } = require('./locationService');
    const sent = await locationService.drainForStop(String(participantId), String(eventId), budgetMs);
    if (sent > 0) {
      const left = parseInt((await AsyncStorage.getItem(QUEUE_COUNT_KEY)) || '0', 10) || 0;
      await addLog('📤', `${where} — drained ${sent} queued fix(es) without a new fix (${left} still queued)`);
    }
  } catch { /* never let the beat throw */ }
};

// [#HB-PULSE] (2026-11-08, GTLC Winter day 2) The engine heartbeat fires only
// while the engine is STATIONARY (device logs 10-01 → 11-08: 2,207 pre-race-idle
// + 378 stationary beats on 10-04 against 62 moving). Since 2026-10-20 the
// engine is kept MOVING through the race (re-asserted on every stationary
// transition, and from 60 min before the gun), so it hardly ever went
// stationary again: 2 of 246 device logs had a beat on 10-24, 4 of 228 on
// 11-07, and the server's heartbeat log got nothing at all on 11-08. With the
// beat went everything that only ran from it: the liveness ping + [#HB-DIAG],
// the interim log of a session that never got a fix through, the retry of a
// lost start ping. Tracking itself was unaffected (each re-assert yields a fix
// at once — 447 of 447 — and fixes drive the drain).
//
// So the fix path does the beat's bookkeeping too: every fix that passes the
// gun gate in processLocationForSend calls this, and it acts at most once a
// minute (storage stamp, so the listener and a headless context share it).
// The heartbeat keeps doing all of it as well; the ping is idempotent.
export const PULSE_EVERY_MS = 60 * 1000;
const LAST_PULSE_KEY = '@PFSLive:lastPulseAt';
let _pulseInFlight = false;
const _enginePulse = async (via: 'fix' | 'push', srcOverride?: 'headless'): Promise<void> => {
  if (_pulseInFlight) return;
  _pulseInFlight = true;
  try {
    const now = Date.now();
    const last = parseInt((await AsyncStorage.getItem(LAST_PULSE_KEY)) || '0', 10) || 0;
    // A stamp in the future (clock moved back) does not block for ever.
    if (via === 'fix' && last <= now && now - last < PULSE_EVERY_MS) return;
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) return;
    const { participantId, eventId } = JSON.parse(raw);
    if (!participantId || !eventId) return;
    await AsyncStorage.setItem(LAST_PULSE_KEY, String(now));
    try { void require('./trackingStartService').flushPendingStartPing(); } catch { /* silent */ }
    const src = srcOverride ?? (AppState.currentState === 'active' ? 'fg' : 'bg');
    const diag = await _heartbeatDiag(src);
    const { locationService } = require('./locationService');
    await locationService.sendHeartbeatPing(String(participantId), String(eventId), { ...diag, via });
    // A session that has fixes but none got through yet (no data on the phone):
    // its diagnostic log, as the heartbeat used to ship it. Rules unchanged.
    await maybeUploadInterimLog();
  } catch { /* bookkeeping must never affect a send */ }
  finally { _pulseInFlight = false; }
};

// [#TRACK-WAKE] (2026-11-08, GTLC Winter day 2) A phone the server hears nothing
// from is woken by a silent push from the watch cron (no title, iOS
// content-available, Android data-only). Seen on day 2: p7136 / p7071 / p7276
// (iPhones) pressed Start, then not one fix or log in 2.5 h of racing; p7337
// (Samsung) silent for 40 min, p6468 (Huawei) for 98 min, neither holding a
// backlog — Livio was not running. A tapped "not tracking" alert was the only
// way back. A background push can bring Livio up without a tap when the OS ended
// it (never after a force-quit on iOS, never on a force-stopped Android app, and
// the OS may hold or drop it — this improves the odds, it guarantees nothing).
// What it does, cheapest proof of life first (an iOS wake has ~30 s):
//   1. re-attach to the engine (iOS: the same rehydrate as a cold boot, which
//      restarts an engine found off; Android: listeners only — no ready() while
//      off screen, [#ANDROID-HEADLESS-READY]) and keep it MOVING;
//   2. the liveness ping (via:push);
//   3. one fresh fix through the normal send path;
//   4. the backlog;
//   5. the device log (at most once per WAKE_LOG_EVERY_MS), so the review sees
//      why the phone went quiet.
// Never after a Stop or a finish (no session / finish flag): nothing to wake,
// except a Stop log that is still waiting [#STOP-DELIVERED].
export const TRACK_WAKE_TASK = 'livio-track-wake';
const WAKE_LOG_EVERY_MS = 30 * 60 * 1000;
const WAKE_LOG_AT_KEY = '@PFSLive:wakeLogAt';
const WAKE_FIX_TIMEOUT_S = 10;
const WAKE_DRAIN_BUDGET_MS = 8000;

// The task payload differs per platform / app state: Android data-only →
// data.dataString (JSON) or flat data keys; iOS → data.body or the parsed aps
// payload; a response object → notification.request.content.data.
export const isTrackWakePayload = (payload: any): boolean => {
  const isWake = (o: any) => !!o && typeof o === 'object' && o.type === 'track_wake';
  try {
    if (!payload || typeof payload !== 'object') return false;
    const d = payload.data ?? payload;
    if (isWake(d)) return true;
    if (typeof d?.dataString === 'string') { try { if (isWake(JSON.parse(d.dataString))) return true; } catch { /* not JSON */ } }
    if (isWake(d?.body)) return true;
    if (typeof d?.body === 'string') { try { if (isWake(JSON.parse(d.body))) return true; } catch { /* not JSON */ } }
    if (isWake(d?.data)) return true;
    if (isWake(payload?.notification?.request?.content?.data)) return true;
  } catch { /* fall through */ }
  return false;
};

// ✅ [#STOP-DELIVERED] (2026-12-28, Bastogne) A wake push for a session that has
// ended means the server does not know about the Stop or finish: its log never got
// through, and until now it was retried only when Livio was opened. Send it from
// the wake. Same lock and rules as HomeScreen's drain-pending-finish: never beside
// a Stop, a Start or a live session.
const _uploadPendingStop = async (): Promise<void> => {
  if (!(await AsyncStorage.getItem(PENDING_FINISH_KEY)) || trackingLifecycle.isStarting()) return;
  const release = trackingLifecycle.beginStop(undefined, 'logRetry');
  if (!release) return;
  try {
    const pendingStr = await AsyncStorage.getItem(PENDING_FINISH_KEY);
    if (!pendingStr || (await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) !== null) return;
    const p = JSON.parse(pendingStr);
    if (!p?.participantId || !p?.eventId) return;
    if (!isLogUploadTaken(await AsyncStorage.getItem(LOG_UPLOADED_KEY))) {
      await addLog('📲', 'The server had not heard of the Stop: log sent again after its wake push');
    }
    const n = async (k: string) => parseInt((await AsyncStorage.getItem(k)) || '0', 10) || 0;
    const sent = typeof p.sent === 'number' ? p.sent : Math.max(await n(BACKGROUND_SENT_COUNT_KEY), await n(FINAL_SENT_COUNT_KEY));
    await _uploadTrackingLogOnFinish(String(p.participantId), String(p.eventId), sent);
    if ((await AsyncStorage.getItem(LOG_UPLOADED_KEY)) === '1' && (await AsyncStorage.getItem(PENDING_FINISH_KEY)) === pendingStr) {
      await AsyncStorage.removeItem(PENDING_FINISH_KEY);
    }
  } finally { release(); }
};

export const wakeFromPush = async (): Promise<void> => {
  try {
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) { await _uploadPendingStop(); return; }
    if ((await AsyncStorage.getItem(RACE_FINISHED_KEY)) === '1') return;
    if (await _stopIfStale('Wake push')) return;
    await addLog('📲', `Wake push from the server (app ${AppState.currentState})`);

    if (Platform.OS === 'ios' || AppState.currentState === 'active') {
      await _rehydrateTrackingOnBoot();
    } else {
      _registerTransistorListeners();
    }
    if (!(await AsyncStorage.getItem(TRACKING_PARAMS_KEY))) return;   // the rehydrate stopped it
    try { if (await _shouldStayMoving()) await safeChangePace(true); } catch { /* silent */ }

    await _enginePulse('push', Platform.OS === 'android' && AppState.currentState !== 'active' ? 'headless' : undefined);

    try {
      const loc = await BackgroundGeolocation.getCurrentPosition({
        samples: 1, timeout: WAKE_FIX_TIMEOUT_S, desiredAccuracy: 20, persist: false,
      });
      const c = loc?.coords;
      if (c && typeof c.latitude === 'number' && isFinite(c.latitude)
            && typeof c.longitude === 'number' && isFinite(c.longitude)) {
        const ts = typeof loc.timestamp === 'string' ? new Date(loc.timestamp).getTime() : (loc.timestamp as unknown as number);
        await processLocationForSend({
          latitude: c.latitude, longitude: c.longitude,
          altitude: c.altitude ?? null, accuracy: c.accuracy ?? null,
          altitudeAccuracy: (c as any).altitude_accuracy ?? null,
          speed: c.speed ?? null, heading: c.heading ?? null,
          timestamp: (typeof ts === 'number' && !isNaN(ts)) ? ts : Date.now(),
          mocked: false,
        }, 'task');
      }
    } catch { /* no fix in time — the ping above already said "alive" */ }

    await _drainBacklogOnHeartbeat('Wake push', WAKE_DRAIN_BUDGET_MS);

    const p = JSON.parse((await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) || 'null');
    if (!p?.participantId || !p?.eventId) return;   // finished by that fix / drain
    const lastLog = parseInt((await AsyncStorage.getItem(WAKE_LOG_AT_KEY)) || '0', 10) || 0;
    if (lastLog <= Date.now() && Date.now() - lastLog < WAKE_LOG_EVERY_MS) return;
    await AsyncStorage.setItem(WAKE_LOG_AT_KEY, String(Date.now()));
    await _flushLogsNow();
    const { locationService } = require('./locationService');
    const { locationQueueService } = require('./locationQueueService');
    const sent = parseInt((await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY)) || '0', 10) || 0;
    const ok = await locationService.saveTrackingLog(
      String(p.participantId), String(p.eventId),
      await _readFullLog(), sent, await locationQueueService.getQueueSize(), 'wake',
    );
    if (!ok) await AsyncStorage.removeItem(WAKE_LOG_AT_KEY);   // the next wake may try again
  } catch { /* a wake must never throw into the task runner */ }
};

// Registered from index.ts at module scope (expo-task-manager runs the bundle
// headless for it). JS only: the build already has remote-notification in
// UIBackgroundModes and expo-notifications / expo-task-manager. Every other
// notification passes through untouched.
export const registerTrackWakeTask = (): void => {
  try {
    const TaskManager = require('expo-task-manager');
    const Notifications = require('expo-notifications');
    if (!TaskManager.isTaskDefined?.(TRACK_WAKE_TASK)) {
      TaskManager.defineTask(TRACK_WAKE_TASK, async ({ data, error }: { data: any; error: any }) => {
        if (error) return;
        if (isTrackWakePayload(data)) await wakeFromPush();
      });
    }
    void Notifications.registerTaskAsync(TRACK_WAKE_TASK).catch(() => { /* silent */ });
  } catch { /* no task support: the alert push still works */ }
};

const _registerTransistorListeners = (): void => {
  _removeTransistorListeners();

  // Location services switched off, or permission revoked, MID-RACE. This was
  // previously undetectable — the app kept showing "GPS Active" indefinitely.
  // Unambiguous and instant, unlike inferring it from missing fixes.
  _trackTransistorSub(BackgroundGeolocation.onProviderChange((provider) => {
    try {
      const usable = !!provider?.enabled && (!!provider?.gps || !!provider?.network);
      if (!usable) {
        void AsyncStorage.setItem(GPS_HEALTH_KEY, 'provider_off');
        addLog('🛑', `Location services unavailable (enabled:${provider?.enabled} gps:${provider?.gps} status:${provider?.status})`);
      } else {
        // This listener owns 'provider_off', so it is the one that retires it.
        void (async () => {
          try {
            if ((await AsyncStorage.getItem(GPS_HEALTH_KEY)) === 'provider_off') {
              await AsyncStorage.removeItem(GPS_HEALTH_KEY);
              await addLog('💚', 'Location services available again');
            }
          } catch { /* silent */ }
        })();
        void _clearGpsFault();
      }
    } catch { /* silent — a listener must never throw into native */ }
  }));

  _trackTransistorSub(BackgroundGeolocation.onLocation((bgLoc) => {
    try {
      // ✅ GUARD: a location event can arrive without a valid coords object
      // (sample/heartbeat events or a malformed payload). Reading
      // bgLoc.coords.latitude on undefined threw a TypeError — and under the New
      // Architecture (RN 0.81+) an uncaught JS error inside a native callback is
      // FATAL (it was silently swallowed on the old architecture). Bail out
      // safely instead of crashing. Check BOTH lat and lon as finite numbers: a
      // payload with a valid latitude but undefined/NaN longitude previously
      // passed a latitude-only check and crashed iOS downstream.
      if (!bgLoc?.coords
          || typeof bgLoc.coords.latitude !== 'number'  || !isFinite(bgLoc.coords.latitude)
          || typeof bgLoc.coords.longitude !== 'number' || !isFinite(bgLoc.coords.longitude)) {
        addLog('⚠️', 'onLocation fired without valid coords — skipped');
        void _bumpGpsFault('no_fix');
        return;
      }

      const ts = typeof bgLoc.timestamp === 'string'
        ? new Date(bgLoc.timestamp).getTime()
        : (bgLoc.timestamp as unknown as number);

      // A valid fix proves GPS is alive — clear any standing fault streak/warning.
      void _clearGpsFault();

      // ✅ Drive the HomeScreen live display straight from Transistor.
      if (_uiCallback) {
        _uiCallback({
          latitude:         bgLoc.coords.latitude,
          longitude:        bgLoc.coords.longitude,
          altitude:         bgLoc.coords.altitude ?? null,
          accuracy:         bgLoc.coords.accuracy ?? null,
          altitudeAccuracy: (bgLoc.coords as any).altitude_accuracy ?? null,
          speed:            bgLoc.coords.speed ?? null,
          heading:          bgLoc.coords.heading ?? null,
          timestamp:        isNaN(ts) ? Date.now() : ts,
          mocked:           false,
        });
      }

      addLog('🛰️', `Transistor loc — lat:${bgLoc.coords.latitude.toFixed(5)} spd:${bgLoc.coords.speed?.toFixed(1) ?? '?'}m/s moving:${bgLoc.is_moving}`);

      // Fire-and-forget — onLocation must return quickly. processLocationForSend
      // has its own try/catch so errors are contained.
      processLocationForSend({
        latitude:         bgLoc.coords.latitude,
        longitude:        bgLoc.coords.longitude,
        altitude:         bgLoc.coords.altitude ?? null,
        accuracy:         bgLoc.coords.accuracy ?? null,
        altitudeAccuracy: (bgLoc.coords as any).altitude_accuracy ?? null,
        speed:            bgLoc.coords.speed ?? null,
        heading:          bgLoc.coords.heading ?? null,
        timestamp:        isNaN(ts) ? Date.now() : ts,
        mocked:           false,
      }, 'transistor');
    } catch (cbErr: any) {
      // Never let an error escape a native callback — that would be a fatal
      // uncaught exception under the New Architecture.
      addLog('❌', `onLocation handler error: ${cbErr?.message ?? 'unknown'}`);
    }
  }));

  _trackTransistorSub(BackgroundGeolocation.onMotionChange((event) => {
    addLog(event.isMoving ? '🏃' : '🧍', `Motion: ${event.isMoving ? 'moving' : 'stationary'}`);
    // An idle (stationary) engine is what the OS kills: 5 of 19 iPhones before
    // the gun at event 19, 8 Android sessions in Sept/Oct. The heartbeat
    // re-asserts MOVING, but iOS throttles heartbeats with the screen off. React
    // to the transition itself while the race is on or the gun is close
    // (2026-10-20). Never after the finish, never long before the gun.
    if (!event.isMoving) {
      void (async () => {
        try {
          if (await _shouldStayMoving()) {
            await safeChangePace(true);
            await addLog('🏃', 'Went stationary while the race is on / gun is close — re-asserted moving');
          }
        } catch { /* silent — a listener must never throw into native */ }
      })();
    }
  }));

  // ✅ HEARTBEAT — defense-in-depth wake path while stationary.
  //
  // disableStopDetection:true is supposed to keep the SDK moving, but on Android
  // it can still drop to stationary when the device is genuinely motionless for
  // a while (OS-level location batching). With activity.disableMotionActivityUpdates
  // now FALSE the motion sensor is the primary thing that re-wakes the engine when
  // movement resumes — the heartbeat is the backup for when the sensor is slow or
  // the device is asleep, so a stopped runner is never left silent indefinitely.
  //
  // heartbeatInterval:60 + preventSuspend:true fire this every 60s even while
  // stationary/asleep (battery unrestricted). We pull a fresh fix;
  // getCurrentPosition fires onLocation, so it flows through the same
  // onLocation → processLocationForSend pipeline (throttle + movement filter
  // still apply, so a genuinely-stopped runner produces NO send — only real
  // movement gets through).
  _trackTransistorSub(BackgroundGeolocation.onHeartbeat(async () => {
    try {
      // ✅ Zombie guard (2026-10-19): a session more than 24h past its gun stops
      // here, not only on cold boot — a process that never restarts kept p2525
      // (race of 10-03) sending ~500 fixes a day for 16 days.
      if (await _stopIfStale('Heartbeat')) return;

      // A start ping the in-line retries could not deliver (JS timers are
      // suspended in a pocket) goes out from this background wake.
      try { void require('./trackingStartService').flushPendingStartPing(); } catch { /* silent */ }

      // ✅ Server-side liveness ping — fire on EVERY beat, BEFORE any early
      // return, so the server confirms the heartbeat is alive even when the beat
      // produces no coordinate (stationary, or moving-with-no-extra-fix). Reads
      // session ids from params; no-op if the session was already cleared.
      try {
        const hbParams = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
        if (hbParams) {
          const { participantId: hbPid, eventId: hbEid, manualStart: hbManual, raceStartTime: hbRaceStart } = JSON.parse(hbParams);
          if (hbPid && hbEid) {
            const raceStartedOk = hbManual === 1 ||
              (hbRaceStart && Date.now() >= new Date(hbRaceStart).getTime());
            if (raceStartedOk) {
              const { locationService } = require('./locationService');
              void _heartbeatDiag(AppState.currentState === 'active' ? 'fg' : 'bg')
                .then((diag) => locationService.sendHeartbeatPing(String(hbPid), String(hbEid), { ...diag, via: 'hb' }))
                .catch(() => { /* silent */ });
            }
          }
        }
      } catch { /* silent */ }

      // Bounded: a battery read that never answers held the whole beat — the
      // interim log, the backlog drain and the keepalive below never ran [#HB-DRAIN].
      await _boundedRead(_logPowerSaverChange());

      // ── PRE-RACE LOW-POWER: before the gun, don't re-wake the dense stream and
      // don't pull a keepalive fix. No fix is sent pre-race anyway, so this just
      // lets the engine idle (coarse distanceFilter + motion sensor still re-wake
      // it if the person actually starts moving). Saves the battery that early
      // arming would otherwise burn. Resumes full behaviour the moment the race
      // starts. The liveness ping above already self-gates on raceStartedOk.
      if (await isRaceNotStarted()) {
        // ✅ …except in the last PRE_GUN_WAKE_MS before the gun (2026-10-19,
        // event 19 review). An idle (stationary) engine let iOS terminate the app
        // before the gun; it only came back when the runner left the stationary
        // geofence — 2 to 6 min / up to 1.2 km into the race on 5 of 19 iPhones
        // (p4823: last beat 09:40:30, next sign of life 10:08 at km 1.24). Keeping
        // the engine MOVING for the final hour (PRE_GUN_WAKE_MS) keeps the
        // location stream — and with it the app — alive through the gun. Still
        // nothing is sent until the gun (PRESTART_SKIP in the send path is unchanged).
        const untilGun = await msUntilGun();
        if (untilGun !== null && untilGun <= PRE_GUN_WAKE_MS) {
          await safeChangePace(true);
          await addLog('⏰', `Heartbeat — gun in ${Math.max(0, Math.round(untilGun / 60000))}min, engine kept moving`);
          return;
        }
        await addLog('🔋', 'Heartbeat — pre-race low-power (engine idle until start)');
        return;
      }

      // Race is on: the engine is alive even when standing still (start crowd,
      // aid station) — keep the safety notifications from firing.
      await trackingSafetyService.onAlive();

      // Race is on: if this session still has not sent anything, ship the log.
      await maybeUploadInterimLog();

      // A backlog goes out from the beat itself, fix or no fix [#HB-DRAIN].
      await _drainBacklogOnHeartbeat('Heartbeat');
      // The drain may have closed the session (a finish answer [#FINISH-PARK-BACKLOG]).
      if (!(await AsyncStorage.getItem(TRACKING_PARAMS_KEY))) return;

      const hbState = await BackgroundGeolocation.getState();

      // ✅ Re-assert MOVING on every beat (unless finished) so the dense
      // onLocation stream resumes instead of the ride running on the 60s
      // heartbeat. Skipped after finish so we don't resurrect a torn-down
      // session. This is the unconditional re-wake — the speed/finish-gated
      // changePace below stays as-is for its logging, but this guarantees the
      // nudge happens even when getCurrentPosition can't get a fix.
      try {
        const hbFinished = await AsyncStorage.getItem(RACE_FINISHED_KEY);
        if (hbFinished !== '1') {
          await safeChangePace(true);
        }
      } catch { /* silent */ }

      // ✅ Log EVERY beat so the panel confirms the heartbeat is alive — even
      // while moving, when onLocation is already doing the work and a heartbeat
      // fix would just be a redundant network call.
      if (hbState.isMoving) {
        await addLog('💓', 'Heartbeat — moving, onLocation active (no extra fix)');
        return;
      }

      await addLog('💓', 'Heartbeat — stationary, pulling keepalive fix');
      const hbLoc = await BackgroundGeolocation.getCurrentPosition({
        samples:         2,
        timeout:         30,
        desiredAccuracy: 10,
        persist:         false,   // we send via our own pipeline, not the SDK DB
      });

      // ✅ Re-wake the MOVING stream if the "stationary" rider is actually moving.
      // Even with disableMotionActivityUpdates:false the SDK can briefly sit in
      // STATIONARY (OS batching / a slow classifier read), so every fix would come
      // from this 60s heartbeat — which the OS stretches to ~100s (the 1min/2min
      // cadence). changePace(true) flips it to MOVING so the dense onLocation
      // stream takes over and the send throttle holds ~60s. Speed guard so a
      // genuinely stopped rider stays stationary (no false wake / battery burn).
      
      // In the finish zone we want the dense 5s stream regardless of speed — a
      // sub-7km/h finisher walking across the line would otherwise stay on the
      // 60s heartbeat and lose plotting precision exactly where it matters most.
      const hbFinishApproach = await AsyncStorage.getItem(FINISH_APPROACH_KEY);
      const hbSpeed = hbLoc?.coords?.speed ?? 0;
      if (hbSpeed > 2 || hbFinishApproach === '1') {
        await safeChangePace(true);
        await addLog('🏃', hbFinishApproach === '1'
          ? `Heartbeat — finish approach active, re-waking 5s stream`
          : `Heartbeat — moving (${hbSpeed.toFixed(1)}m/s), re-waking onLocation stream`);
      }
    } catch (hbErr: any) {
      // Heartbeat must never throw — a beat with no fix is fine; retry next beat.
      addLog('💓', `Heartbeat fix failed: ${hbErr?.message ?? 'unknown'}`);
      void _bumpGpsFault('no_fix');
    }
  }));
};

// ✅ Internal: full teardown — stops Transistor, the AppState listener, and
// clears all session-scoped AsyncStorage keys. Called by stopWatching() below
// and indirectly by the remove() handle returned from startWatchingPosition.
// Idempotent — safe to call multiple times.
const _doFullStop = async (): Promise<void> => {
  // Session over: no "not tracking" / watchdog notification may follow it.
  await trackingSafetyService.disarm();
  if (_fgAppStateSubscription) {
    _fgAppStateSubscription.remove();
    _fgAppStateSubscription = null;
  }
  await _stopFgWatch();
  _uiCallback = null;

  // Defensive: stop expo-location task if older app version registered one.
  try { await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK); } catch { /* silent */ }
  try {
    await BackgroundGeolocation.stop();
    _removeTransistorListeners();
  } catch { /* silent */ }
  // Clean up all session-scoped keys.
  await AsyncStorage.removeItem(TRACKING_PARAMS_KEY);
  // Again, now that the params are gone: a fix or heartbeat that was already in
  // flight between the first disarm and here (5 s fixes at the line) could
  // re-arm the watchdog, and a Stop never sets raceFinished. From here on
  // onAlive sees no session and does nothing. Never throws.
  await trackingSafetyService.disarm();
  await AsyncStorage.removeItem(LAST_SENT_KEY);
  await AsyncStorage.removeItem(QUIET_GAP_END_KEY);
  await AsyncStorage.removeItem(LAST_POSITION_KEY);
  await AsyncStorage.removeItem(RECENT_FIX_TS_KEY);
  await AsyncStorage.removeItem(LAST_ALTITUDE_KEY);
  // ✅ The clock belongs to the session (developer report 2026-10-30): kept, the
  // next Start showed the LAST race's elapsed time for the 2-3 s until the new
  // start was stamped. Every reader also needs TRACKING_PARAMS_KEY, removed above,
  // and a resume after an OS kill never comes through here.
  await AsyncStorage.removeItem(SESSION_START_KEY);
  // Preserve the final total before clearing — the stop toast (and any late
  // reader) runs AFTER this teardown on the background-finish path, and would
  // otherwise read null and fall back to stale React state (showed 10, not 12).
  try {
    const _final = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
    const _prevFinal = await AsyncStorage.getItem(FINAL_SENT_COUNT_KEY);
    const cur  = _final !== null ? (parseInt(_final) || 0) : -1;
    const prev = _prevFinal !== null ? (parseInt(_prevFinal) || 0) : -1;
    // Never lower an existing keeper — a 2nd teardown sees a fresh/low counter
    // and would clobber the real finish total (12 → 10).
    if (cur > prev) await AsyncStorage.setItem(FINAL_SENT_COUNT_KEY, String(cur));
  } catch { /* silent */ }
  await AsyncStorage.removeItem(BACKGROUND_SENT_COUNT_KEY);
  await AsyncStorage.removeItem(FINISH_APPROACH_KEY);
  await AsyncStorage.removeItem(NEAR_FINISH_KEY);
  await AsyncStorage.removeItem(LAST_LOC_FIRE_KEY);
  await AsyncStorage.removeItem(TRANSISTOR_ACTIVE_KEY);
  await AsyncStorage.removeItem(FINISH_COORDS_KEY);
  await AsyncStorage.removeItem(REMAINING_KEY);
  await AsyncStorage.removeItem(LAST_QUEUED_KEY);
  await AsyncStorage.removeItem(DRAIN_FAILS_KEY);
  await AsyncStorage.removeItem(OFFLINE_UNTIL_KEY);
  await AsyncStorage.removeItem(TEST_PHASE_KEY);
  // Session-scoped on purpose: a runner who dismissed the GPS warning in one
  // race must still be warned in the next.
  await AsyncStorage.removeItem(GPS_HEALTH_KEY);
  await AsyncStorage.removeItem(GPS_FAULT_STREAK_KEY);
  // An undelivered start ping belongs to this session only — never send it late.
  await AsyncStorage.removeItem(PENDING_START_PING_KEY_LOCAL);

  if (API_CONFIG.DEBUG) console.log('✅ Tracking stopped');
  await addLog('🛑', 'Tracking stopped');
  await _flushLogsNow();
};

// ✅ PUBLIC: full stop — equivalent to calling .remove() on the handle returned
// from startWatchingPosition, but doesn't require holding the handle. Useful
// when the screen that started tracking has been unmounted and remounted
// (losing the JS handle), and the user now taps Stop. Idempotent.
export const stopWatching = (): Promise<void> => _doFullStop();

// ✅ A session nobody stopped, found more than 24 h after its gun: closed, and its
// log deleted (cyber audit 08.03). That log was never uploaded, the next Start
// dropped it. Not sent now either: the server takes a new log row for a Stop, so
// a late one could end the next race day. A log still waiting for its own upload
// (PENDING_FINISH_KEY) stays.
// Told to HomeScreen once (its 1 s tick): it stayed on "Tracking active" over the
// closed session, and its Stop then uploaded a log under the race home shows now.
let _staleClosed = false;
export const takeStaleClose = (): boolean => {
  const v = _staleClosed;
  _staleClosed = false;
  return v;
};

export const stopStaleSession = async (): Promise<void> => {
  await _doFullStop();
  _staleClosed = true;
  try {
    if (trackingLifecycle.isStarting() || (await AsyncStorage.getItem(PENDING_FINISH_KEY)) !== null) return;
    if ((await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) !== null || trackingLifecycle.isStarting() || _sealingSeg !== null) return;
    await _deleteTrackingLog();
  } catch { /* an app open more than 24 h later deletes it (_isAbandonedLog) */ }
};

// ✅ PUBLIC: background finish-and-stop. Called from locationService.processQueue
// when a finish is detected WHILE DRAINING the offline backlog — i.e. the runner
// crossed the line with no signal and the queue flushed in a background wake.
// Unlike stopWatching(), this UPLOADS the tracking log first (so the whole ride,
// including the 🏆 finish marker, reaches the server without waiting for the user
// to foreground the app), THEN tears the engine down. Order matters: the log must
// be assembled and sent before _doFullStop() flushes-and-clears session state.
//
// Reuses _uploadTrackingLogOnFinish (which sets LOG_UPLOADED_KEY on success so the
// later foreground stop in HomeScreen.stopGPSTracking skips a duplicate upload) and
// _doFullStop (idempotent — safe even if the foreground poll also fires later).
export const finishBackgroundStop = async (
  participantId?: string,
  eventId?: string,
): Promise<void> => {
  try { await addLog('🏆', 'Finish detected during background queue drain — stopping'); } catch {}

  // 1) Kill engine + notification NOW — must not wait on the network.
  try { await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK); } catch {}
  try { await BackgroundGeolocation.stop(); _removeTransistorListeners(); } catch {}
  // ✅ Like the live finish: before the upload (12 s + 6 s), or an app killed in it
  // leaves "Livio stopped tracking" scheduled for a runner who has finished.
  try { await trackingSafetyService.disarm(); } catch {}

  // 2) Upload (can be slow; notification is already gone).
  let sentCount = 0;
  try { const c = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY); sentCount = c ? (parseInt(c) || 0) : 0; } catch {}
  // ✅ Pending record FIRST (2026-11-26 second audit), like the live finish and
  // a manual Stop: a failed upload here (no network at the finish, Livio killed)
  // was never retried after a relaunch, and HomeScreen's Stop fell back to
  // home's ids. HomeScreen's drain-pending-finish uploads it later.
  if (participantId && eventId) {
    try {
      await AsyncStorage.setItem(PENDING_FINISH_KEY, JSON.stringify({ participantId, eventId, sent: sentCount }));
    } catch { /* silent — the upload below still runs */ }
  }
  try { await _uploadTrackingLogOnFinish(participantId ?? '', eventId ?? '', sentCount); } catch {}

  // 2b) Analytics: this path ends sessions INDEPENDENTLY of
  // HomeScreen.stopGPSTracking — a finish crossed while backgrounded never
  // reaches that function. Without this call, every background finish would
  // record a tracking_started with no tracking_completed, i.e. exactly the
  // population we most want to measure would look like a failure.
  // Must run BEFORE _doFullStop() while session keys still exist.
  // logTrackingCompleted is self-guarding: it consumes the start timestamp,
  // so a later stopGPSTracking on the same session is a silent no-op.
  // require() (not a top-level import) matches the existing pattern below
  // and avoids a circular import.
  try {
    const { analyticsService } = require('./analyticsService');
    const { locationQueueService } = require('./locationQueueService');
    let _bgRaceName: string | undefined;
    try {
      const _tp = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
      if (_tp) _bgRaceName = JSON.parse(_tp)?.raceName;
    } catch { /* silent — analytics must never break the finish */ }
    await analyticsService.logTrackingCompleted({
      endReason: 'finish_crossed',
      pointsSent: sentCount,
      // + this session's parked leftovers [#FINISH-PARK-BACKLOG]: still unsent.
      queuedRemaining: (await locationQueueService.getQueueSize())
        + (await locationQueueService.getOrphans()).filter((f: any) =>
            String(f.participantId) === String(participantId ?? '') && String(f.eventId) === String(eventId ?? '')).length,
      eventId: eventId ?? undefined,
      // The race name now travels in the session params, so the BACKGROUND finish
      // is attributed the same way the foreground one is. It used to send the id
      // alone — and this is the path a runner who pockets the phone actually
      // takes, so the completions you most want were the ones without a name.
      raceName: _bgRaceName,
    });
  } catch { /* silent */ }

  // 3) Clear session keys + flush (safe now). stop() called again is idempotent.
  await _doFullStop();
  // …existing queue-clear block…
  
  // Clear the queue ONLY when it's already empty (the normal case: the drain
  // completed, or processQueue parked what was left [#FINISH-PARK-BACKLOG]).
  // NEVER wipe a non-empty backlog here — those fixes are the runner's real,
  // PRE-finish race data still waiting to upload after an outage, and deleting
  // them lost a full 4.5h track. A non-empty queue here is parked by drainOrphans
  // below (no session is live any more).
  try {
    const { locationQueueService } = require('./locationQueueService');
    const remaining = await locationQueueService.getQueueSize();
    if (remaining === 0) {
      await locationQueueService.clearQueue();   // also resets the throttle keys
    } else if (API_CONFIG.DEBUG) {
      console.log(`⚠️ finishBackgroundStop: ${remaining} fixes still queued — NOT clearing`);
    }
  } catch { /* silent */ }

  // 4) [#FINISH-PARK-BACKLOG] Upload the leftovers now, in this same wake: the
  // session is over, so drainOrphans may run (its rule: never beside a live
  // session). Bounded like the onLocation drain when in the background; the
  // foreground gets drainOrphans' own 45 s. Whatever is left goes on the next
  // app open (HomeScreen runs drainOrphans on every foreground when idle).
  try {
    const { locationService } = require('./locationService');
    const sent = await locationService.drainOrphans(AppState.currentState === 'active' ? 45000 : 12000);
    if (sent > 0) {
      const { locationQueueService } = require('./locationQueueService');
      const left = (await locationQueueService.getOrphans()).length;
      await addLog('📤', `After the finish: ${sent} leftover fix(es) uploaded, ${left} still to go`);
      await _flushLogsNow();
    }
  } catch { /* silent */ }
  await clearUploadedTrackingLog();
};

// ✅ PUBLIC: full tracking log (all sealed segments + current) and a direct
// flush, for HomeScreen's foreground stop. It must read via getFullTrackingLog()
// instead of AsyncStorage.getItem(TRACKING_LOG_KEY) — the key now holds only the
// current segment, so a raw read would miss the archived ones.
export const getFullTrackingLog = async (): Promise<TrackingLogEntry[]> => _readFullLog();
export const flushTrackingLog   = async (): Promise<void> => _flushLogsNow();

// ✅ INTERIM LOG UPLOAD — "started but nothing ever sent".
//
// The device log reaches the server only on Stop or finish. Sep-Oct 2026 had 23
// sessions whose start ping arrived and then not ONE location request followed;
// none of them ever pressed Stop, so there was no log and no way to tell a denied
// permission from a dead engine from a stuck gate. Runners at Barrage who did this
// all finished their race. So: once, if the session has been live for 5 minutes
// past max(gun, session start) and has still sent nothing, upload the log as it
// stands, prefixed with the permission state. Does NOT touch LOG_UPLOADED_KEY, so
// the normal Stop/finish upload still happens. Called from the heartbeat
// (background) and HomeScreen's queue timer (foreground); idempotent per session.
const INTERIM_LOG_KEY = '@PFSLive:interimLogUploaded';
// trackingStartService's PENDING_START_PING_KEY, re-declared to avoid an import
// cycle (that module imports this one).
const PENDING_START_PING_KEY_LOCAL = '@PFSLive:pendingStartPing';

// Stops the live session when isStaleSession says it is over (gun > 24h ago, or
// — with no gun — Start pressed > 24h ago). Returns true when it stopped.
const _stopIfStale = async (where: string): Promise<boolean> => {
  try {
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) return false;
    const startedAt = parseInt((await AsyncStorage.getItem(SESSION_START_KEY)) || '0', 10) || 0;
    if (!isStaleSession(JSON.parse(raw), Date.now(), startedAt)) return false;
    await addLog('🧹', `${where} — session older than 24h, stopped`);
    await stopStaleSession();
    return true;
  } catch {
    return false;   // never let the guard itself break tracking
  }
};
const INTERIM_LOG_AFTER_MS = 5 * 60 * 1000;

// Single-flight within a JS context (2026-10-19): the storage claim below is a
// read-then-write, so callers arriving together (heartbeat, motionchange wake,
// HomeScreen's timer) all read "not claimed" before any wrote it — p4536 uploaded
// the interim log 7 times in one second.
let _interimInFlight = false;

// ✅ Retry spacing for a FAILED interim upload (2026-10-23, Grizzly100 pre-race).
// A phone that never gets a live send through (data roaming off on the NL border)
// keeps sent=0, so every heartbeat (60 s) and HomeScreen's 10 s timer re-claimed,
// added a 🩺 line, re-assembled the whole log (up to ~2 MB) and POSTed into no
// network — ~1000 times over an 18 h race. Now: at most one attempt per
// INTERIM_LOG_RETRY_MS after a failure, and none while hasNetwork() says no.
// hasNetwork() WITH its probe, not allowProbe:false: NetInfo can stick at
// "unreachable" in background on a working network (p2595, 10-04), and a silent
// session (sent=0) never earns the post-send trust — without the probe its
// diagnostic log would never go out, which is the case it exists for. In-memory on
// purpose: a fresh context (relaunch) may try once straight away.
const INTERIM_LOG_RETRY_MS = 5 * 60 * 1000;
let _interimLastFailAt = 0;

export const maybeUploadInterimLog = async (): Promise<void> => {
  if (_interimInFlight) return;
  _interimInFlight = true;
  try {
    await _maybeUploadInterimLogInner();
  } finally {
    _interimInFlight = false;
  }
};

const _maybeUploadInterimLogInner = async (): Promise<void> => {
  try {
    if ((await AsyncStorage.getItem(INTERIM_LOG_KEY)) === '1') return;
    const raw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (!p?.participantId || !p?.eventId) return;
    if ((await AsyncStorage.getItem(RACE_FINISHED_KEY)) === '1') return;

    const sessionStart = parseInt((await AsyncStorage.getItem(SESSION_START_KEY)) || '0', 10) || 0;
    if (!sessionStart) return;
    const gun = p.manualStart === 1 ? 0 : (p.raceStartTime ? new Date(p.raceStartTime).getTime() : NaN);
    if (isNaN(gun)) return;                     // unknown start time — can't judge "late"
    const anchor = Math.max(gun, sessionStart);
    if (Date.now() - anchor < INTERIM_LOG_AFTER_MS) return;

    const sent = parseInt((await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY)) || '0', 10) || 0;
    if (sent > 0) {
      await AsyncStorage.setItem(INTERIM_LOG_KEY, '1');   // healthy session — never check again
      return;
    }

    const { locationService } = require('./locationService');
    const { locationQueueService } = require('./locationQueueService');
    if (_interimLastFailAt && Date.now() - _interimLastFailAt < INTERIM_LOG_RETRY_MS) return;
    if (!(await locationQueueService.hasNetwork())) return;

    // Claim first so the heartbeat and the foreground timer cannot both upload.
    await AsyncStorage.setItem(INTERIM_LOG_KEY, '1');
    const perm = await gpsService.getPermissionState();
    let provider = 'unknown';
    try {
      const ps: any = await BackgroundGeolocation.getProviderState();
      provider = `enabled:${!!ps?.enabled} gps:${!!ps?.gps} network:${!!ps?.network} status:${ps?.status}`;
    } catch { /* silent */ }
    await addLog('🩺', `No fix sent ${Math.round((Date.now() - anchor) / 60000)}min after start — perm:${perm.level} ${provider} transistorActive:${await AsyncStorage.getItem(TRANSISTOR_ACTIVE_KEY)}`);
    await _flushLogsNow();

    const ok = await locationService.saveTrackingLog(
      String(p.participantId), String(p.eventId),
      await _readFullLog(), 0, await locationQueueService.getQueueSize(), 'interim',
    );
    if (!ok) {
      _interimLastFailAt = Date.now();
      await AsyncStorage.removeItem(INTERIM_LOG_KEY);   // retry on a later call
    }
  } catch { /* diagnostics must never affect tracking */ }
};

// ✅ PUBLIC: check whether a tracking session is currently active.
// Returns true if TRACKING_PARAMS_KEY exists in AsyncStorage. Used by
// HomeScreen on mount to detect tracking-in-progress after screen unmount.
export const isTracking = async (): Promise<boolean> => {
  try {
    const params = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    return params !== null;
  } catch {
    return false;
  }
};

// ✅ PUBLIC: read the current tracking params (if any). Returns null when no
// session is active. HomeScreen uses this to restore UI state (race start
// time, interval, etc.) when remounting onto an in-progress session.
export const getTrackingParams = async (): Promise<{
  participantId: string;
  eventId: string;
  intervalSeconds: number;
  categoryId?: number;
  raceStartTime?: string | null;
  manualStart?: number;
  raceName?: string;
} | null> => {
  try {
    const json = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    return json ? JSON.parse(json) : null;
  } catch {
    return null;
  }
};

// ✅ PUBLIC: attach a UI callback so live lat/lon updates from Transistor's
// onLocation are mirrored to the screen. HomeScreen calls this on mount when
// restoring an in-progress session. Because onLocation reads the module-level
// _uiCallback, this just swaps in the new callback — no GPS restart.
//
// NOTE: within a single app process (navigate away → back), Transistor's
// onLocation listener registered by startWatchingPosition is still alive, so
// the display resumes immediately. On a COLD relaunch onto an already-active
// session, onLocation isn't re-registered yet (that path also affects
// background sends and is handled separately), so the live display may not
// tick until tracking is re-initialised.
/**
 * Read-only session stats for the tracking-active screen
 * (02_Home-Tracking-Active.png): how long this session has run, how far the
 * device has travelled, and how long ago the last position was accepted.
 *
 * Display only — nothing here feeds the send path, and every part degrades to
 * null rather than throwing, so a missing odometer cannot affect tracking.
 */
// ✅ PUBLIC: the live session's send activity for isPreviousDaySession (see
// QUIET_GAP_END_KEY). 0 = none / unreadable. Never throws.
// A fix QUEUED counts as activity too (2026-11-26 re-audit): behind a backlog,
// or offline, a live fix goes into the queue and never touches LAST_SENT — an
// offline runner on an overnight course looked "quiet" for hours.
export const getSessionActivity = async (): Promise<{ lastSentAt: number; quietGapEndedAt: number }> => {
  const num = async (k: string) => {
    try { const n = parseInt((await AsyncStorage.getItem(k)) || '0', 10); return isFinite(n) && n > 0 ? n : 0; } catch { return 0; }
  };
  return {
    lastSentAt: Math.max(await num(LAST_SENT_KEY), await num(LAST_QUEUED_KEY)),
    quietGapEndedAt: await num(QUIET_GAP_END_KEY),
  };
};

export const getSessionStats = async (): Promise<{
  startedAt: number | null;
  distanceKm: number | null;
  lastSentAt: number | null;
}> => {
  let startedAt: number | null = null;
  let distanceKm: number | null = null;
  let lastSentAt: number | null = null;

  try {
    const raw = await AsyncStorage.getItem(SESSION_START_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n > 0) startedAt = n;
  } catch { /* display only */ }

  if (startedAt === null) {
    // No session stamped yet (a Start still on its way): 00:00:00 and 0 km, not
    // whatever the odometer kept from the last race.
    distanceKm = 0;
  } else {
    try {
      // Transistor's own accumulator — no distance maths of ours on the GPS path.
      const metres = await BackgroundGeolocation.getOdometer();
      if (Number.isFinite(metres) && metres >= 0) distanceKm = metres / 1000;
    } catch { /* display only */ }
  }

  try {
    const raw = await AsyncStorage.getItem(LAST_SENT_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n > 0) lastSentAt = n;
  } catch { /* display only */ }

  return { startedAt, distanceKm, lastSentAt };
};

export const attachUi = async (
  callback: (position: GPSPosition) => void,
  intervalSeconds: number = 30,
): Promise<void> => {
  _uiCallback = callback;
  _uiIntervalMs = Math.min(intervalSeconds * 1000, 5000);
  await _startFgWatch();
  _registerFgAppStateListener();
};

// ✅ PUBLIC: detach the UI callback and AppState listener. Does NOT stop
// Transistor — background tracking continues. HomeScreen calls this on unmount
// so location fires aren't mirrored into a defunct component's callback while
// the user is on another screen.
export const detachUi = async (): Promise<void> => {
  if (_fgAppStateSubscription) {
    _fgAppStateSubscription.remove();
    _fgAppStateSubscription = null;
  }
  await _stopFgWatch();
  _uiCallback = null;
};

// ✅ Watchdog: called when app returns to foreground to ensure Transistor is
// still alive. Aggressive OEMs (Xiaomi, Samsung, OnePlus) may kill the
// foreground service even with battery-optimisation exempt.
//
// FIX 2 contributes here: the AppState handler in HomeScreen now checks
// RACE_FINISHED_KEY BEFORE calling this function, so we don't accidentally
// resurrect Transistor after auto-stop has already torn it down.
export const ensureBackgroundTaskAlive = async (
  participantId: string,
  eventId: string,
  intervalSeconds: number,
  categoryId: number | undefined,
  raceStartTime: string | null,
  manualStart: number | undefined,
  notificationTitle: string,
  notificationBody: string,
  // Analytics only. Stored in the session params so the BACKGROUND finish path
  // can attach a race name — gpsService otherwise only ever holds ids.
  raceName?: string,
): Promise<boolean> => {
  try {
    // 🚫 Never resurrect a finished/stopped session. _doFullStop clears
    // TRACKING_PARAMS_KEY, so its absence means tracking is over — restarting
    // here would re-create the foreground-service notification.
    const _params = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!_params) return false;
    
    // ✅ Always (re)attach the JS listeners FIRST. The native engine and these
    // listeners have separate lifecycles: on a cold relaunch the engine can be
    // alive (enabled===true) while THIS JS context has none attached, so it
    // samples GPS but never calls processLocationForSend. Re-registering is
    // idempotent (removeListeners first), so it's safe on a healthy session too.
    _registerTransistorListeners();

    const bgState = await BackgroundGeolocation.getState();
    if (bgState.enabled) {
      // ✅ Engine alive — but it may have dropped to STATIONARY mid-ride (nothing
      // wakes it back with motion-activity updates disabled). Re-assert MOVING on
      // this foreground check so the onLocation stream resumes instead of leaning
      // on the 60s heartbeat. Skipped after finish so we don't resurrect tracking.
      const wdFinished = await AsyncStorage.getItem(RACE_FINISHED_KEY);
      if (wdFinished !== '1' && !bgState.isMoving) {
        await safeChangePace(true);
        await addLog('🏃', 'Watchdog — engine was stationary, re-asserted moving');
      }
      await addLog('💚', 'Watchdog check — transistor alive (listeners re-attached)');
      return true;
    }

    if (API_CONFIG.DEBUG) console.log('⚠️ Transistor was stopped — restarting...');

    // Re-store params in case they were cleared.
    // ✅ The STORED session wins over the caller's values (2026-10-18 audit, M2).
    // The caller passes what HomeScreen currently shows, and home can have moved
    // on to another race (today's participant id) while an old session is still
    // live — re-storing those would silently re-point the running session at a
    // different participant/race mid-way. The arguments are only a fallback for
    // a field the stored params do not have.
    let _wdRaceName: string | undefined;
    let _prevParams: any = null;
    try {
      const _prev = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
      if (_prev) _prevParams = JSON.parse(_prev);
      _wdRaceName = _prevParams?.raceName;
    } catch { /* silent — a missing name must not break the watchdog */ }
    await AsyncStorage.setItem(TRACKING_PARAMS_KEY, JSON.stringify({
      participantId: _prevParams?.participantId ?? participantId,
      eventId: _prevParams?.eventId ?? eventId,
      intervalSeconds: _prevParams?.intervalSeconds ?? intervalSeconds,
      categoryId: _prevParams?.categoryId ?? categoryId,
      raceStartTime: (_prevParams && _prevParams.raceStartTime !== undefined) ? _prevParams.raceStartTime : raceStartTime,
      manualStart: _prevParams?.manualStart ?? manualStart,
      // Preserve the race name the session started with. The watchdog does not
      // receive it, and re-storing without it would silently strip the only copy
      // the background finish path has.
      raceName: _wdRaceName,
    }));

    await BackgroundGeolocation.start();
    // changePace triggers the SDK's ChangePaceTask. If BACKGROUND permission is
    // missing, that task tries to show the rationale dialog from a background
    // thread → Dialog/Handler off the main thread → RuntimeException crash. Only
    // force pace when background is granted; foreground-only sessions still track
    // (the engine begins sampling on its own), just without this forced kick.
    await safeChangePace(true);
    await AsyncStorage.setItem(TRANSISTOR_ACTIVE_KEY, '1');
    await addLog('♻️', 'Watchdog: transistor was dead — restarted successfully');
    return true;
  } catch (err: any) {
    if (API_CONFIG.DEBUG) console.error('❌ Failed to restart transistor:', err?.message);
    return false;
  }
};

export const gpsService = {
  /** Read-only session stats for the tracking-active screen. See getSessionStats. */
  getSessionStats,

  /**
   * DEAD CODE — do not call. Kept only because removing an exported method is a
   * wider change than this warrants.
   *
   * It returns TRUE on foreground alone, which is the exact behaviour the start
   * gate now exists to forbid: "While using the app" records nothing once the
   * phone is in a pocket. Wiring this back into any start path would silently
   * re-open the 2026-08-23 failure. Use requestPermissionsDetailed(), which
   * reports foreground, background and canAskAgain separately.
   */
  async requestPermissions(): Promise<boolean> {
    try {
      const { status: foregroundStatus } = await Location.requestForegroundPermissionsAsync();
      if (foregroundStatus !== 'granted') {
        if (API_CONFIG.DEBUG) console.error('❌ Foreground location permission denied');
        return false;
      }

      // Background permission is REQUESTED but NOT required to start — foreground
      // tracking still works while the app is open. We only need to know the
      // status so we can avoid forcing pace (changePace) when background is
      // missing, which is what makes the SDK try to show its rationale dialog
      // from a background thread and crash. Foreground granted = OK to track.
      const { status: backgroundStatus } = await Location.requestBackgroundPermissionsAsync();
      if (API_CONFIG.DEBUG) {
        console.log(backgroundStatus === 'granted'
          ? '✅ Background location permission granted'
          : '⚠️ Background location permission denied (foreground tracking still available)');
      }
      return true;   // foreground is enough to start; background is a bonus
    } catch (error) {
      if (API_CONFIG.DEBUG) console.error('❌ Error requesting location permissions:', error);
      return false;
    }
  },

  /**
   * Full location-permission state. THIS is what the Start button must consult.
   *
   * requestPermissions()/hasPermissions() below deliberately look at FOREGROUND
   * only, and requestPermissions() discards the background result entirely
   * ("foreground is enough to start; background is a bonus"). That assumption is
   * what broke the 2026-08-23 race: a runner who granted "While Using the App"
   * — the default outcome of tapping through the install prompt — passed every
   * check, saw a green "GPS Active" banner, and recorded nothing the moment the
   * phone went into a pocket, because the OS suspends location delivery and
   * safeChangePace() silently no-ops without background permission.
   *
   * Seven sessions failed this way, one of them for nine hours. Background
   * permission is NOT a bonus for a race tracker — it is the requirement.
   *
   * Mirrors analyticsService.syncPermissionProperties()'s tri-state so the two
   * agree: background granted = 'always', foreground only = 'when_in_use'.
   */
  async getPermissionState(): Promise<{
    foreground: boolean;
    background: boolean;
    level: 'always' | 'when_in_use' | 'denied';
    canAskAgain: boolean;
  }> {
    try {
      const fg = await Location.getForegroundPermissionsAsync();
      if (fg.status !== 'granted') {
        return {
          foreground: false, background: false, level: 'denied',
          canAskAgain: fg.canAskAgain !== false,
        };
      }
      const bg = await Location.getBackgroundPermissionsAsync();
      const background = bg.status === 'granted';
      // Reported WITHOUT requesting, so the popup can be honest about where its
      // button is about to land. Once a runner picks "While using the app" on
      // the OS page, Android flips this to false permanently: the request stops
      // showing anything and App info becomes the only reachable screen.
      return {
        foreground: true, background, level: background ? 'always' : 'when_in_use',
        canAskAgain: bg.canAskAgain !== false,
      };
    } catch {
      // Fail CLOSED. An unreadable permission state must not be treated as
      // granted — that is exactly how the silent failure got through before.
      return { foreground: false, background: false, level: 'denied', canAskAgain: false };
    }
  },

  /**
   * Request both permissions and report what was actually granted, instead of
   * requesting background and throwing the answer away.
   */
  async requestPermissionsDetailed(): Promise<{
    foreground: boolean;
    background: boolean;
    level: 'always' | 'when_in_use' | 'denied';
    canAskAgain: boolean;
  }> {
    try {
      const fg = await Location.requestForegroundPermissionsAsync();
      if (fg.status !== 'granted') {
        return {
          foreground: false, background: false, level: 'denied',
          canAskAgain: fg.canAskAgain !== false,
        };
      }
      // On Android 11+ background location CANNOT be granted from a dialog, so
      // this call makes the OS itself route the runner to the app's Location
      // permission page ("Allow all the time"). That routing is what the old
      // start-tracking flow relied on — it was never a settings intent.
      const bg = await Location.requestBackgroundPermissionsAsync();
      // Re-read rather than trust the request result: on Android the background
      // grant can land asynchronously via the settings screen.
      const state = await this.getPermissionState();
      // canAskAgain false = permanently denied, so the OS will silently no-op on
      // any further request and a settings trip is the ONLY remaining route.
      return { ...state, canAskAgain: bg.canAskAgain !== false };
    } catch {
      return { foreground: false, background: false, level: 'denied', canAskAgain: false };
    }
  },

  /**
   * Device-level location services state, which is NOT the same thing as a
   * permission. A runner can have granted "Always" and still have the phone's
   * master Location switch off — every permission check passes, the engine
   * starts, and the session records nothing. That is the 2026-08-23 race-day
   * failure. Uses the same `usable` test as the onProviderChange listener so
   * the start gate and the mid-race banner cannot disagree.
   */
  async isLocationServiceEnabled(): Promise<boolean> {
    try {
      const p: any = await BackgroundGeolocation.getProviderState();
      return !!p?.enabled && (!!p?.gps || !!p?.network);
    } catch {
      return true;   // unknown -> never block the runner on a failed probe
    }
  },

  /**
   * True when location is granted but only APPROXIMATE (2026-10-18 audit, M6):
   * iOS 14+ "Precise: Off" (reduced accuracy) or Android 12+ "Approximate"
   * (coarse). Both pass the foreground/background gate above, yet fixes are
   * fuzzed by kilometres — the live dot jumps around and distance-based finish
   * detection cannot work. HomeScreen WARNS on this, never blocks: on race day a
   * fuzzy track is better than none, and the runner may not find the switch.
   * iOS reads Transistor's accuracyAuthorization (expo-location does not expose
   * it); Android reads expo-location's android.accuracy. Unknown → false.
   */
  /**
   * iOS: ask for background running time for the rest of a Start (event 19
   * review follow-up, 2026-10-20). iOS gives a backgrounded app only a few
   * seconds before suspending it, and the start still has a home refetch (up to
   * the 15s API timeout on a crowded start line), ~25 storage writes and
   * ready() ahead of BackgroundGeolocation.start(). A phone pocketed right after
   * Start could be suspended in between: nothing tracked, nothing sent, the start
   * frozen until Livio is opened again. Once start() has run the engine keeps the
   * app alive itself, so the task only has to cover the start.
   * Returns the task id to hand to endStartWindow, or null (Android, or the call
   * failed — the start must never depend on it). Android has its own rule (the
   * foreground wait in startWatchingPosition) and gets nothing here.
   */
  async beginStartWindow(): Promise<number | null> {
    if (Platform.OS !== 'ios') return null;
    try {
      return await BackgroundGeolocation.startBackgroundTask();
    } catch {
      return null;
    }
  },

  /** Ends the task from beginStartWindow. Safe with null; never throws. */
  async endStartWindow(taskId: number | null): Promise<void> {
    if (taskId === null) return;
    try {
      await BackgroundGeolocation.stopBackgroundTask(taskId);
    } catch { /* silent — iOS ends an expired task by itself */ }
  },

  /**
   * Android: true while Livio is still subject to battery optimisation, i.e.
   * Android may put it to sleep in the background (Samsung "Sleeping apps").
   * HomeScreen asks again at every Start while this is true — the first-install
   * prompt was asked once, ever. False on iOS and when unknown.
   */
  async isBatteryOptimized(): Promise<boolean> {
    if (Platform.OS !== 'android') return false;
    try {
      return await Battery.isBatteryOptimizationEnabledAsync();
    } catch {
      return false;
    }
  },

  async isApproximateLocation(): Promise<boolean> {
    try {
      if (Platform.OS === 'android') {
        const fg: any = await Location.getForegroundPermissionsAsync();
        return fg?.status === 'granted' && fg?.android?.accuracy === 'coarse';
      }
      const p: any = await BackgroundGeolocation.getProviderState();
      const _r = (BackgroundGeolocation as any).ACCURACY_AUTHORIZATION_REDUCED;
      const REDUCED = typeof _r === 'number' ? _r : 1;   // SDK constant; 1 per its docs
      return p?.accuracyAuthorization === REDUCED;
    } catch {
      return false;   // unknown -> never warn (or block) on a failed probe
    }
  },

  async hasPermissions(): Promise<boolean> {
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      return status === 'granted';
    } catch (error) {
      if (API_CONFIG.DEBUG) console.error('❌ Error checking location permissions:', error);
      return false;
    }
  },

  async getCurrentPosition(): Promise<GPSPosition> {
    try {
      const location = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      return {
        latitude: location.coords.latitude,
        longitude: location.coords.longitude,
        altitude: location.coords.altitude,
        accuracy: location.coords.accuracy,
        altitudeAccuracy: location.coords.altitudeAccuracy,
        speed: location.coords.speed,
        heading: location.coords.heading,
        timestamp: location.timestamp,
        mocked: location.mocked,
      };
    } catch (error) {
      if (API_CONFIG.DEBUG) console.error('❌ Error getting GPS position:', error);
      throw error;
    }
  },

  convertToLocationData(gpsPosition: GPSPosition): LocationData {
    return {
      latitude: gpsPosition.latitude,
      longitude: gpsPosition.longitude,
      altitude: gpsPosition.altitude || undefined,
      accuracy: gpsPosition.accuracy || undefined,
      altitudeAccuracy: gpsPosition.altitudeAccuracy || undefined,
      timestamp: new Date(gpsPosition.timestamp).toISOString(),
      speed: gpsPosition.speed || undefined,
      heading: gpsPosition.heading || undefined,
      speedAccuracy: undefined,
      isMock: gpsPosition.mocked || false,
    };
  },

  async startWatchingPosition(
    callback: (position: GPSPosition) => void,
    errorCallback?: (error: Error) => void,
    intervalSeconds: number = 30,
    participantId?: string,
    eventId?: string,
    notificationTitle?: string,
    notificationBody?: string,
    categoryId?: number,
    raceStartTime?: string | null,
    manualStart?: number,
    // Analytics only. Stored in the session params so the BACKGROUND finish path
    // can attach a race name — gpsService otherwise only ever holds ids.
    raceName?: string,
  ): Promise<{ remove: () => void }> {
    try {
      // ✅ Guard: an ANDROID foreground service cannot start while the app is
      // backgrounded (Android 12+). Wait up to 3s for the app to come back.
      //
      // Android only (2026-10-19, event 19 review): iOS has no such restriction —
      // with "Always" permission Transistor starts fine from the background. On iOS
      // this wait turned "Start, then phone straight into the pocket" into a thrown
      // start AFTER the start ping had gone out: three iPhones (p4537, p4807,
      // p4826) had a server start row, the app open and polling home, and not one
      // fix or log for the whole race.
      const appCurrentState = AppState.currentState;
      if (Platform.OS === 'android' && appCurrentState !== 'active') {
        if (API_CONFIG.DEBUG) console.log(`⚠️ App state is '${appCurrentState}' — waiting for foreground...`);
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            subscription.remove();
            // Tagged so HomeScreen can re-arm the start for the next foreground
            // instead of showing a generic error to a phone that is in a pocket.
            reject(Object.assign(new Error('App did not return to foreground in time'), { code: START_BACKGROUNDED_CODE }));
          }, 3000);
          const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') {
              clearTimeout(timeout);
              subscription.remove();
              resolve();
            }
          });
        });
      }

      // ✅ Clean up any leftover state from a previous session.
      if (_fgAppStateSubscription) {
        _fgAppStateSubscription.remove();
        _fgAppStateSubscription = null;
      }

      // Defensive: stop any leftover expo-location task from an older app
      // version that may still have one registered. Always silent on failure
      // because the normal case is that no task is registered.
      try {
        await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
        if (API_CONFIG.DEBUG) console.log('♻️ Stopped leftover expo-location task from previous session/install');
      } catch { /* not running */ }

      // ✅ An earlier session's log still waiting for upload (PENDING_FINISH, e.g.
      // Saturday's Stop / finish had no network) used to be DROPPED here with the
      // log reset below (2026-11-26 second audit, Soupe Sunday). Snapshot it now;
      // it is sent best-effort AFTER the engine started (never delays the start —
      // Android must start the engine while Livio is on screen) and never touches
      // logUploaded, which from here on belongs to the new session.
      let _earlierLog: { participantId: string; eventId: string; sent: number; queued: number; logs: TrackingLogEntry[] } | null = null;
      try {
        const _pendRaw = await AsyncStorage.getItem(PENDING_FINISH_KEY);
        if (_pendRaw && !isLogUploadTaken(await AsyncStorage.getItem(LOG_UPLOADED_KEY))) {
          const _pend = JSON.parse(_pendRaw);
          if (_pend?.participantId && _pend?.eventId) {
            const _logs = await _readFullLog();
            if (_logs.length > 0) {
              const _n = async (k: string) => parseInt((await AsyncStorage.getItem(k)) || '0', 10) || 0;
              _earlierLog = {
                participantId: String(_pend.participantId), eventId: String(_pend.eventId),
                sent: typeof _pend.sent === 'number' ? _pend.sent : Math.max(await _n(BACKGROUND_SENT_COUNT_KEY), await _n(FINAL_SENT_COUNT_KEY)),
                queued: typeof _pend.queued === 'number' ? _pend.queued : 0,
                logs: _logs,
              };
            }
          }
        }
      } catch { /* best effort — never cost the start */ }

      // Snapshot whether a session was already active BEFORE we overwrite params.
      // A fresh start (no prior session) means any queued fixes are stale
      // post-finish stragglers — safe to clear. A relaunch onto an existing
      // session may have a real mid-race offline backlog — must NOT be wiped.
      const _priorParamsRaw = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
      const _hadPriorSession = _priorParamsRaw !== null;

      // Is this a RESUME of the SAME race (app relaunched mid-event) rather than a
      // new race? If so we must NOT reset the log segments below — resetting on
      // every start wiped the accumulated segments of long events, so only the
      // first ~500 entries ever survived to the finish upload.
      let _isSameRaceResume = false;
      let _priorRaceName: string | undefined;
      try {
        if (_priorParamsRaw) {
          const _pp = JSON.parse(_priorParamsRaw);
          _isSameRaceResume =
            String(_pp?.participantId) === String(participantId) &&
            String(_pp?.eventId) === String(eventId);
          _priorRaceName = _pp?.raceName;
        }
      } catch { /* treat as new race */ }

      // ✅ Store tracking params for the engine handlers.
      await AsyncStorage.setItem(TRACKING_PARAMS_KEY, JSON.stringify({
        participantId,
        eventId,
        intervalSeconds,
        categoryId,
        raceStartTime,
        manualStart,
        // Carried so the BACKGROUND finish can attach a race name. That path is
        // the normal one for a runner who finishes with the phone pocketed, and
        // it sent race_id alone — so the completions you most want were the ones
        // without a name. Headless handlers cannot see React state, so this has
        // to travel through AsyncStorage like the rest of the session.
        raceName: raceName ?? _priorRaceName,
      }));

      // ✅ Clear session-scoped state — but preserve the LOG on a same-race resume
      // (mid-event relaunch after an OS kill). Resetting the log on every start
      // wiped accumulated segments of long events, leaving only the first ~500
      // entries. A genuinely new race still gets a fresh log.
      if (!_isSameRaceResume) {
        // A new race starts the clock and the odometer from zero. On a resume
        // both are left alone so the elapsed time and distance survive an OS kill.
        // ✅ Odometer FIRST (developer report 2026-10-30): Home polls getSessionStats
        // while this runs, and a new start time beside the last race's odometer
        // showed that race's distance on the new clock.
        try {
          await BackgroundGeolocation.setOdometer(0);
        } catch {
          // Odometer is display-only; never let it break the start path.
        }
        await AsyncStorage.setItem(SESSION_START_KEY, String(Date.now()));
        await AsyncStorage.removeItem(TRACKING_LOG_KEY);
        await _resetLogBuffer();
        // New session → arm the one-shot interim log upload (maybeUploadInterimLog).
        // Its 5-minute clock reads SESSION_START_KEY, set above.
        await AsyncStorage.removeItem(INTERIM_LOG_KEY);
      }
      await AsyncStorage.removeItem(LAST_POSITION_KEY);
      await AsyncStorage.removeItem(RECENT_FIX_TS_KEY);   // [#SAME-FIX-ONCE] new session
      await AsyncStorage.removeItem(LAST_ALTITUDE_KEY);
      await AsyncStorage.removeItem(BACKGROUND_SENT_COUNT_KEY);
      await AsyncStorage.removeItem(FINAL_SENT_COUNT_KEY);
      await AsyncStorage.removeItem(FINISH_APPROACH_KEY);
      await AsyncStorage.removeItem(RACE_FINISHED_KEY);
      await AsyncStorage.removeItem(NEAR_FINISH_KEY);
      await AsyncStorage.removeItem(LAST_LOC_FIRE_KEY);
      await AsyncStorage.removeItem(LOG_UPLOADED_KEY);
      _staleClosed = false;
      // ✅ A previous session's log upload still waiting (Stop / finish while
      // offline or killed) belongs to the log reset above (or, on a same-race
      // resume, to a log that now keeps growing). Kept, HomeScreen's retry
      // uploaded THIS session's log under it mid-race and set logUploaded=1, so
      // this session's own finish / Stop log was then skipped (2026-11-26 audit).
      await AsyncStorage.removeItem(PENDING_FINISH_KEY);
      // A finish detected on the live path never runs _doFullStop, so last
      // race's warning banner / drain-failure / offline-cooldown state could
      // otherwise greet the runner at the start of this one.
      await AsyncStorage.removeItem(GPS_HEALTH_KEY);
      await AsyncStorage.removeItem(GPS_FAULT_STREAK_KEY);
      await AsyncStorage.removeItem(DRAIN_FAILS_KEY);
      await AsyncStorage.removeItem(OFFLINE_UNTIL_KEY);
      await AsyncStorage.removeItem(LAST_QUEUED_KEY);
      await AsyncStorage.removeItem(FINISH_COORDS_KEY);
      await AsyncStorage.removeItem(REMAINING_KEY);
      await AsyncStorage.removeItem(TEST_PHASE_KEY);
      // ✅ Never wipe queued fixes on start. This used to clearQueue() on every
      // fresh start, assuming anything left was a post-finish straggler. It was
      // not: after a manual Stop the leftovers are the runner's real, unsent race
      // — 540 fixes from 4 runners were deleted this way in Sep-Oct 2026.
      // Now: fixes for THIS participant+event stay queued and drain first, in
      // order (same as a mid-race relaunch backlog, which must drain into this
      // race); fixes for any other session are parked as orphans and uploaded by
      // locationService.drainOrphans() once no session is live.
      try {
        const { locationQueueService } = require('./locationQueueService');
        await locationQueueService.parkOtherSessions(String(participantId), String(eventId));
      } catch { /* silent */ }
      // ✅ Critical: clear stale flag so this session's task path acts as
      // fallback until Transistor.start() succeeds.
      await AsyncStorage.removeItem(TRANSISTOR_ACTIVE_KEY);

      // ✅ Always reset LAST_SENT_KEY to '0'. FIX 5 ensures the first fire
      // stores position without sending, so we no longer need the
      // "raceAlreadyStarted ? '0' : now" conditional — the race-start gate
      // inside processLocationForSend handles pre-race blocking.
      await AsyncStorage.setItem(LAST_SENT_KEY, '0');
      await AsyncStorage.removeItem(QUIET_GAP_END_KEY);   // new session: no gap yet

      // ✅ TRANSISTOR — sole GPS engine for both background sends AND the
      // foreground UI display. Native foreground service + WakeLock keeps the
      // SDK alive on Samsung One UI without the expo-location task or
      // background-fetch keepalive that earlier versions needed. Non-fatal
      // try/catch — if Transistor fails, the no-op task above still acts as a
      // safety net for older app installs.
      try {
        // Defensive: clear any listeners left over from a previous start.
        _removeTransistorListeners();

        await BackgroundGeolocation.ready({
          geolocation: {
            desiredAccuracy:              BackgroundGeolocation.DesiredAccuracy.High,
            locationAuthorizationRequest: 'Always',
            distanceFilter:               BASE_DISTANCE_FILTER_M,
            locationUpdateInterval:       fixIntervalMs(intervalSeconds),
            fastestLocationUpdateInterval: 5000,
            disableStopDetection:         true,
            stopTimeout:                  5,
            pausesLocationUpdatesAutomatically: false,
            showsBackgroundLocationIndicator:   true,
            activityType:                 BackgroundGeolocation.ActivityType.Fitness,
            allowIdenticalLocations:      true,
          },
          activity: {
            activityRecognitionInterval:  20000,
            disableMotionActivityUpdates: false,
          },
          app: {
            // stopOnTerminate:false is what keeps the SDK armed after the OS kills
            // the app — on iOS it is the reason we get relaunched at all. Do NOT flip.
            stopOnTerminate:   false,
            // Pairs with it as the SDK's standard survive-termination-and-reboot
            // combination. Only takes effect if the SDK was ENABLED at shutdown, and
            // _doFullStop() calls stop(), so a finished race cannot resurrect itself.
            startOnBoot:       true,
            // [Android] RUNTIME flag for the headless JS context. The
            // enableHeadless:true in app.config.js is the Expo config-plugin option
            // and only wires the native manifest — this is the separate runtime one.
            //
            // Transistor's docs say it is "only needed for custom headless JS logic"
            // because they assume http.url is configured and the native service
            // uploads by itself. We send from JS (processLocationForSend), so for
            // this architecture it IS required: without it the foreground service
            // kept running after a swipe-away but no JS context was ever started —
            // 206s of total silence on the Samsung test with the notification still
            // showing, and registerHeadlessTask never fired.
            enableHeadless:    true,
            heartbeatInterval: 60,
            preventSuspend:    true,
            notification: {
              title: notificationTitle ?? 'Live Tracking Active',
              text:  notificationBody  ?? 'Your location is being tracked.',
              // palette.navy, inlined so the headless graph stays free of the
              // stylesheet module. Keep in step with the token.
              color: '#0F2447', // design-audit-ignore
            },
            // ✅ rationale goes here, in the app (AppConfig) domain
            backgroundPermissionRationale: {
              title:          i18n.t('home:tracking.bgPermission.title'),
              message:        i18n.t('home:tracking.bgPermission.message'),
              positiveAction: i18n.t('home:tracking.bgPermission.positiveAction'),
              negativeAction: i18n.t('home:tracking.bgPermission.negativeAction'),
            },
          },
          logger: {
            // Warning (not Off) in production: this is a NATIVE SQLite log that
            // survives app termination and relaunch. When the 08-Aug session died
            // at 08:55 and stayed dead for 3h13m, the JS panel log stopped with it
            // and there was no record of what the native side did. Retrieve with
            // BackgroundGeolocation.getLog() / .emailLog() after an incident.
            logLevel: API_CONFIG.DEBUG
              ? BackgroundGeolocation.LogLevel.Verbose
              : BackgroundGeolocation.LogLevel.Warning,
            debug: false,
          },
          reset: true,
        });

        // ✅ Register onLocation / onMotionChange / onHeartbeat via the shared
        // helper so the watchdog + cold-relaunch paths can re-attach them too.
        // (ready() above already cleared listeners; the helper does too — safe.)
        _registerTransistorListeners();

        await BackgroundGeolocation.start();

        // ✅ Force MOVING state immediately after start so the onLocation stream
        // begins right away instead of waiting for the activity classifier's first
        // read to lift the SDK out of its initial STATIONARY state. Defense-in-depth
        // alongside disableMotionActivityUpdates:false, which now handles ongoing
        // motion detection during the ride.
        // GATED on background permission: changePace triggers ChangePaceTask,
        // which crashes if it tries to show the rationale dialog from a background
        // thread when background permission is missing. Foreground-only sessions
        // still track; the engine lifts out of STATIONARY on its own classifier read.
        await safeChangePace(true);

        // Mark Transistor as the active sender.
        await AsyncStorage.setItem(TRANSISTOR_ACTIVE_KEY, '1');

        await addLog('🛰️', 'Transistor started — native WakeLock active');
        await logBatteryState('start');
        // The earlier session's log (see _earlierLog): fire and forget.
        if (_earlierLog) {
          const _e = _earlierLog;
          try {
            const { locationService: _ls } = require('./locationService');
            // ✅ Same runner and race (Stop, then Start again): 'interim', or the server
            // takes this late log as a Stop of the session just started and sends no
            // more wake pushes. Another race: its Stop, short when the full one fails.
            void Promise.resolve(_e.participantId === String(participantId) && _e.eventId === String(eventId)
              ? _ls.saveTrackingLog(_e.participantId, _e.eventId, _e.logs, _e.sent, _e.queued, 'interim')
              : _ls.saveStopLog(_e.participantId, _e.eventId, _e.logs, _e.sent, _e.queued)).catch(() => { /* best effort */ });
          } catch { /* best effort */ }
        }
        if (API_CONFIG.DEBUG) console.log('✅ Transistor started');
      } catch (transistorErr: any) {
        // FATAL since 2026-10-20 (re-check). Transistor is the only engine, so a
        // failed ready()/start() means nothing will be recorded — yet this was
        // swallowed: the handle was returned, HomeScreen showed "GPS Activated"
        // and sent the start ping, i.e. the p4537 symptom (server start row, no
        // fix) on a path the foreground wait does not cover (an Android phone
        // pocketed during the setup writes above, so start() runs backgrounded).
        _removeTransistorListeners();
        try { await AsyncStorage.removeItem(TRANSISTOR_ACTIVE_KEY); } catch { /* silent */ }
        // Undo this call's session params: no half-started session for restore()
        // or the background handlers to pick up. A prior session's params go back.
        try {
          if (_priorParamsRaw !== null) await AsyncStorage.setItem(TRACKING_PARAMS_KEY, _priorParamsRaw);
          else await AsyncStorage.removeItem(TRACKING_PARAMS_KEY);
        } catch { /* silent */ }
        await addLog('⚠️', `Transistor start failed: ${transistorErr?.message ?? 'unknown'}`);
        if (API_CONFIG.DEBUG) console.warn('⚠️ Transistor failed to start:', transistorErr?.message);
        // Backgrounded Android → the same re-arm as the foreground wait.
        const backgrounded = Platform.OS === 'android' && AppState.currentState !== 'active';
        throw Object.assign(new Error(i18n.t('home:errors.trackingFailed')), {
          code: backgrounded ? START_BACKGROUNDED_CODE : ENGINE_START_FAILED_CODE,
        });
      }

      // ✅ Wire up the UI callback. Transistor's onLocation handler above reads
      // _uiCallback on every fix to drive the HomeScreen live display — no
      // separate expo-location watch. _registerFgAppStateListener is kept for
      // lightweight lifecycle logging and idempotent teardown.
      _uiCallback = callback;
      _uiIntervalMs = Math.min(intervalSeconds * 1000, 5000);
      await _startFgWatch();
      _registerFgAppStateListener();

      // ✅ Safety net for a phone that kills Livio after Start (2026-10-24: five
      // silent starts, all with every permission right). Scheduled only now that
      // the engine really runs; see trackingSafetyService.
      await trackingSafetyService.arm({ raceStartTime, manualStart: manualStart === 1 });

      return {
        remove: async () => {
          // ✅ Delegate to the module-level _doFullStop so the handle returned
          // here and the standalone stopWatching() export do exactly the
          // same thing. Idempotent.
          await _doFullStop();
        },
      };
    } catch (error) {
      if (API_CONFIG.DEBUG) console.error('❌ Error watching GPS position:', error);
      if (errorCallback) errorCallback(error as Error);
      throw error;
    }
  },
};

// ════════════════════════════════════════════════════════════════════════
// ✅ HEADLESS TASK — closes the cold-relaunch / background-jetsam listener gap.
//
// THE GAP: the native engine and the JS listeners have separate lifecycles.
// When the OS kills the app mid-race and the native location service relaunches
// it IN THE BACKGROUND (stopOnTerminate:false), a FRESH JS context comes up in
// which startWatchingPosition never ran — so zero listeners are attached, while
// getState().enabled === true. The engine samples GPS but never calls into JS:
// functionally deaf, looks healthy. The watchdog (ensureBackgroundTaskAlive)
// fixes this, but it's FOREGROUND-GATED — it only runs when the app returns to
// foreground. A pocketed phone that's killed and relaunched in the background,
// never foregrounded, would sit in listeners-detached limbo = a silent freeze
// of the exact bib-129 shape, reached through a different door.
//
// THE FIX: registerHeadlessTask runs in that fresh background context on every
// SDK event (location / heartbeat / motionchange / etc). We re-attach the
// listeners there. _registerTransistorListeners is idempotent (removeListeners
// first), so this is safe even when listeners already exist.
//
// PLATFORM NOTE: fully effective on ANDROID (the OS relaunches the process
// headlessly and runs this task). On iOS, headless relaunch-after-termination
// is constrained to significant-location-change / region-monitoring triggers
// (a separate, backlogged piece) — but registering this is harmless on iOS and
// readies the handler half for when that trigger is added.
//
// MUST be module-level (registered as the bundle loads) and MUST NOT touch any
// React tree, navigation, or hooks — there is no mounted app in this context.
// Everything it calls (the listeners, processLocationForSend, AsyncStorage,
// the lazy require of locationService) is already React-free.
// ════════════════════════════════════════════════════════════════════════
export const headlessTask = async (event: { name: string; params: any }): Promise<void> => {
  try {
    // Only bother for an actually-active session — if params are gone the race
    // is over / never started and there's nothing to re-attach for.
    const params = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!params) { await _stopEngineWithoutSession(); return; }

    // Re-attach listeners into THIS fresh context so any FUTURE engine events
    // route through onLocation → processLocationForSend again.
    _registerTransistorListeners();
    await addLog('🧟', `Headless wake (${event.name}) — listeners re-attached in background context`);

    // ✅ CRITICAL: the location that WOKE this headless task is carried in
    // event.params RIGHT NOW. Re-attaching listeners only catches FUTURE events —
    // it does NOT replay the fix that triggered this wake. So on a swipe-away /
    // terminated app, every headless 'location' wake delivered a real coordinate
    // in event.params that we were DROPPING (the listener was always being set up
    // one fix too late). Result: the OS woke us ~every 10s with a fix and we sent
    // none of them — silent tracking loss for the whole backgrounded ride.
    //
    // 'location' / 'motionchange' events: event.params carries the coords (either
    // params.coords directly, or params.location.coords) — send THAT fix.
    // 'heartbeat' events: event.params does NOT carry a usable coords object (the
    // plugin's own headless examples call getCurrentPosition() for heartbeat), so
    // we fetch a fresh fix here — this covers a STATIONARY participant whose app
    // is terminated in the background (the "standing at the gun, app killed" gap).
    // processLocationForSend's throttle/movement/pre-race gating + mutex de-dupe
    // all of this against the listener path.
    if (event.name === 'location' || event.name === 'motionchange') {
      const loc = event.params?.location ?? event.params;
      const coords = loc?.coords;
      // Guard BOTH lat and lon as finite numbers. A malformed payload with a
      // valid latitude but undefined/NaN longitude would otherwise pass a
      // latitude-only check and hand an undefined lon downstream — the exact
      // undefined-coords shape that has crashed iOS before. Under the New
      // Architecture an undefined reaching a native bridge call is fatal.
      if (coords
          && typeof coords.latitude === 'number' && isFinite(coords.latitude)
          && typeof coords.longitude === 'number' && isFinite(coords.longitude)) {
        const ts = typeof loc.timestamp === 'string'
          ? new Date(loc.timestamp).getTime()
          : (loc.timestamp as unknown as number);
        await addLog('📨', `Headless fix — lat:${coords.latitude.toFixed(5)} spd:${coords.speed?.toFixed(1) ?? '?'}m/s (sending from background)`);
        await processLocationForSend({
          latitude:         coords.latitude,
          longitude:        coords.longitude,
          altitude:         coords.altitude ?? null,
          accuracy:         coords.accuracy ?? null,
          altitudeAccuracy: (coords as any).altitude_accuracy ?? null,
          speed:            coords.speed ?? null,
          heading:          coords.heading ?? null,
          timestamp:        (typeof ts === 'number' && !isNaN(ts)) ? ts : Date.now(),
          mocked:           false,
        }, 'task');
      } else {
        await addLog('⚠️', 'Headless wake — location payload missing valid lat/lon, skipped');
      }
    } else if (event.name === 'heartbeat') {
      // The engine is alive even without a fix (aid station indoors, under
      // cover): counts as a sign of life after the gun, as the foreground
      // heartbeat does. Without it a killed-Livio runner standing still got the
      // 15-min watchdog (2026-10-28 review). onAlive ignores a finished/stopped
      // session; never throws.
      if (!(await isRaceNotStarted())) {
        await trackingSafetyService.onAlive();
        // [#HB-DIAG] The liveness ping went out from the listener heartbeat only, so
        // a phone running headless (Livio's UI killed, Android) never pinged. On
        // 2026-11-07 only 3 of ~226 phones pinged at all; whether headless beats
        // explain the rest is not known — this ping is how the next event will
        // tell. Same ping, marked src:headless.
        try {
          const hp = JSON.parse(params);
          if (hp?.participantId && hp?.eventId) {
            const { locationService } = require('./locationService');
            await locationService.sendHeartbeatPing(String(hp.participantId), String(hp.eventId), { ...(await _heartbeatDiag('headless')), via: 'hb' });
          }
        } catch { /* silent */ }
        // A backlog goes out from the beat itself, fix or no fix [#HB-DRAIN].
        await _drainBacklogOnHeartbeat('Headless heartbeat');
        if (!(await AsyncStorage.getItem(TRACKING_PARAMS_KEY))) return;   // finished by that drain
      }
      // Heartbeat carries no coords in event.params — fetch one. Same options as
      // the foreground heartbeat. Wrapped so a fetch failure (no fix in a dead
      // zone) can't throw out of the headless task. getCurrentPosition does NOT
      // persist to the SDK DB (we send via our own pipeline).
      try {
        const hbLoc = await BackgroundGeolocation.getCurrentPosition({
          samples:         2,
          timeout:         30,
          desiredAccuracy: 10,
          persist:         false,
        });
        const c = hbLoc?.coords;
        if (c
            && typeof c.latitude === 'number' && isFinite(c.latitude)
            && typeof c.longitude === 'number' && isFinite(c.longitude)) {
          const hts = typeof hbLoc.timestamp === 'string'
            ? new Date(hbLoc.timestamp).getTime()
            : (hbLoc.timestamp as unknown as number);
          await addLog('📨', `Headless heartbeat fix — lat:${c.latitude.toFixed(5)} (sending from background)`);
          await processLocationForSend({
            latitude:         c.latitude,
            longitude:        c.longitude,
            altitude:         c.altitude ?? null,
            accuracy:         c.accuracy ?? null,
            altitudeAccuracy: (c as any).altitude_accuracy ?? null,
            speed:            c.speed ?? null,
            heading:          c.heading ?? null,
            timestamp:        (typeof hts === 'number' && !isNaN(hts)) ? hts : Date.now(),
            mocked:           false,
          }, 'task');
        }
      } catch {
        // No fix available (dead zone / timeout) — nothing to send this beat.
      }
    }
    // The 'terminate' event carries no fix — it just signals imminent teardown;
    // re-attaching above is all that's needed for it.
  } catch {
    // Headless task must never throw — an unhandled throw here can crash the
    // background relaunch.
  }
};

// try {
//   BackgroundGeolocation.registerHeadlessTask(_headlessTask);
// } catch {
//   // Older SDK / platform without headless support — silent, the watchdog still
//   // covers the foreground-return path.
// }

/* ════════════════════════════════════════════════════════════════════════
 *  COLD-BOOT REHYDRATE  —  iOS relaunch-after-termination
 *
 *  BackgroundGeolocation.ready() is called in exactly ONE place: inside
 *  startWatchingPosition (~line 1751). Nothing calls it at app boot.
 *
 *  iOS silently relaunches the app in the background roughly every 200m of
 *  movement once it has terminated us (that is what stopOnTerminate:false buys).
 *  But the SDK requires ready() on EVERY app launch before it routes events into
 *  JS — so each of those relaunches brought up a fresh JS context in which
 *  startWatchingPosition never ran, no listeners were attached, and
 *  getState().enabled still read true. The engine sampled GPS and called nobody:
 *  the "functionally deaf, looks healthy" state described at the
 *  _registerTransistorListeners banner, reached through the one door neither the
 *  watchdog (foreground-gated) nor registerHeadlessTask (Android-only) covers.
 *
 *  Module-level on purpose: it must run on a background launch where React never
 *  mounts. App.tsx already imports this file for its side effects.
 *
 *  Deliberately additive — no existing logic is touched, and nothing happens at
 *  all unless a live session is present in storage.
 * ════════════════════════════════════════════════════════════════════════ */
// [#ANDROID-HEADLESS-READY] One-shot: run the rehydrate (and so ready()) the
// first time the app becomes active after a background cold boot.
let _readyDeferredSub: { remove: () => void } | null = null;
const _deferReadyUntilActive = (): void => {
  if (_readyDeferredSub) return;
  _readyDeferredSub = AppState.addEventListener('change', (next) => {
    if (next !== 'active') return;
    try { _readyDeferredSub?.remove(); } catch { /* silent */ }
    _readyDeferredSub = null;
    void _rehydrateTrackingOnBoot();
  });
};

// ✅ [#ORPHAN-ENGINE] (cyber audit 2026-12-24) No session, yet the engine runs:
// the finish path clears the params BEFORE it stops the engine, so an OS kill in
// between (or a refused stop()) left the GPS on — stopOnTerminate:false,
// startOnBoot:true — until the next Start + Stop. Nothing was sent, but location
// must not stay on after tracking ended. A Start writes the params before it
// starts the engine: they are read again right before the stop. Never throws.
const _stopEngineWithoutSession = async (): Promise<void> => {
  try {
    if (trackingLifecycle.isStarting()) return;
    if (!(await BackgroundGeolocation.getState()).enabled) return;
    if (trackingLifecycle.isStarting() || (await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) !== null) return;
    await BackgroundGeolocation.stop();
    await addLog('🛑', 'Engine was on without a session — stopped');
  } catch { /* silent: tried again on the next launch / wake */ }
};

const _rehydrateTrackingOnBoot = async (): Promise<void> => {
  try {
    // _doFullStop() removes TRACKING_PARAMS_KEY, so its presence is a reliable
    // "session still live" signal.
    const paramsJson = await AsyncStorage.getItem(TRACKING_PARAMS_KEY);
    if (!paramsJson) { await _stopEngineWithoutSession(); return; }

    // ✅ A session whose gun is more than a day old was never stopped (DNF,
    // finish missed, force-quit). Resuming it would send today's fixes into that
    // old race and hide today's Start. Stop it; its unsent fixes are parked by
    // drainOrphans() and still uploaded under the old race.
    try {
      const bootStartedAt = parseInt((await AsyncStorage.getItem(SESSION_START_KEY)) || '0', 10) || 0;
      if (isStaleSession(JSON.parse(paramsJson), Date.now(), bootStartedAt)) {
        await addLog('🧹', 'Cold boot — session older than 24h found, stopped instead of resumed');
        await stopStaleSession();
        return;
      }
    } catch { /* unparsable params: fall through to the old behaviour */ }

    const finished = await AsyncStorage.getItem(RACE_FINISHED_KEY);
    if (finished === '1') {
      // Race over. With startOnBoot:true the engine can come up running after a
      // reboot that interrupted a stop — shut it down rather than just bailing.
      // Also clear the safety notifications: a kill between the finish flag and
      // the disarm (drain path) left the watchdog armed. Never throws.
      await trackingSafetyService.disarm();
      try {
        const st = await BackgroundGeolocation.getState();
        if (st.enabled) {
          await BackgroundGeolocation.stop();
          await addLog('🛑', 'Cold boot — race already finished, engine stopped');
        }
      } catch { /* silent */ }
      return;
    }

    // ✅ [#ANDROID-HEADLESS-READY] (2026-10-25, Grizzly100 post-race) On Android,
    // never call ready() while Livio is not on screen. A process the OS restarted
    // in the background (headless: the engine kept tracking after Livio was
    // killed) evaluates this module and used to call ready() right here. The SDK
    // (tslocationmanager EventManager) IGNORES ready() while headless
    // ("ready:ignored(headless)"), yet the RN module marks itself ready and never
    // forwards another ready() in this process. When the runner then opened
    // Livio, the SDK left headless mode (headlessEpoch++) and queued EVERY event
    // until a ready() that never came: location, heartbeat, provider — nothing
    // reached JS while getState() said enabled. Race day: 4 of 12 Android opens
    // after a headless phase went deaf for 2.5-4 h (bibs 151, 353, 2, 459);
    // reopening did not help (HomeScreen's ready() was the ignored repeat), only
    // the process ending or a fresh JS context did. Headless delivery itself
    // never needed ready() (HeadlessTask is invoked natively), so the call waits
    // for the app to become active — HomeScreen's restore runs this again then,
    // and the one-shot AppState listener below covers any other screen. iOS is
    // unchanged: its background relaunch has no headless task and needs ready().
    if (Platform.OS === 'android' && AppState.currentState !== 'active') {
      _registerTransistorListeners();
      _deferReadyUntilActive();
      // An engine found OFF is restarted on the open too (the rehydrate below
      // runs then): Android refuses a foreground-service start from the
      // background anyway (START_BACKGROUNDED_CODE in startWatchingPosition).
      let off = false;
      try { off = !(await BackgroundGeolocation.getState()).enabled; } catch { /* silent */ }
      await addLog('🌙', `Cold boot in the background — ready() deferred until Livio is opened${off ? ' (engine off: restart deferred too)' : ''}`);
      return;
    }
    // On screen now: this run does what the deferred listener was waiting for.
    if (_readyDeferredSub) {
      try { _readyDeferredSub.remove(); } catch { /* silent */ }
      _readyDeferredSub = null;
    }

    // reset:false — do NOT re-apply the config. The native side still holds this
    // session's settings, including any in-race adjustment (the finish-approach
    // distanceFilter:0). A reset here would silently undo them.
    await BackgroundGeolocation.ready({ reset: false });

    // Idempotent (removeListeners first) — safe even if listeners already exist.
    _registerTransistorListeners();

    const state = await BackgroundGeolocation.getState();
    if (!state.enabled) {
      await BackgroundGeolocation.start();
      await addLog('🔁', 'Cold boot — live session found, engine restarted + listeners attached');
    } else {
      await addLog('🔁', 'Cold boot — engine alive, listeners re-attached');
    }
  } catch (e) {
    try {
      await addLog('⚠️', `Cold-boot rehydrate failed: ${String((e as any)?.message ?? e).slice(0, 80)}`);
      await _bumpGpsFault('no_fix');
    } catch { /* silent */ }
  }
};

// ✅ Exported so the REOPEN path can run it too. The module-level call below
// only fires on module evaluation, which does NOT happen on a warm reopen after
// a swipe-away — the process (and this module) survive, so nothing re-runs it.
// That left BackgroundGeolocation.ready() uncalled in the resumed context, and
// ready() is required on EVERY launch before the SDK routes events into JS:
// the engine kept recording to its own DB (getCount 154 → 163 across a silent
// window, enabled:true moving:true) while no onLocation ever fired. Attaching
// listeners cannot substitute for it. HomeScreen's restore awaits this before
// attachUi. Safe to call repeatedly — ready({reset:false}) preserves the native
// config, including any in-race finish-approach distanceFilter.
export const rehydrateTracking = _rehydrateTrackingOnBoot;

// Fire and forget — must not block bundle evaluation.
_rehydrateTrackingOnBoot();